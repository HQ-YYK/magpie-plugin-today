// Today AI · 请求接管（OpenAI Chat Completions ↔ Today canonical，双端参数化）

import { randomUUID } from "node:crypto"
import { CHAT_TIMEOUT_MS, PROMPT_MAX_BYTES, resolveSite, SITES } from "./sites.mjs"
import {
  ensureRegisteredDevice,
  fetchCapabilities,
  isAuthFailure,
  selectModelOption,
  TodayApiError,
  uploadedFileOf,
  uploadFile,
} from "./http.mjs"
import {
  attachmentsOf,
  bodyForPrompt,
  byteLength,
  chunkFrame,
  completionFrame,
  estimateTokens,
  extensionOf,
  promptFromMessages,
  SSE_DONE,
  truncate,
} from "./pure.mjs"
import { isFresh, loadAccountCatalog, optionEntryForModel, rememberOptions } from "./catalog.mjs"
import { conversationOf } from "./sessions.mjs"
import { DONE, ERROR, streamReply, TEXT, TOOL } from "./stream.mjs"
import {
  ensureConnectorDevice,
  forgetPendingRun,
  lastToolMessage,
  rememberPendingRun,
  resetDeviceToolsState,
  takePendingRun,
  toToolCatalog,
} from "./device-tools.mjs"

export const CODES = Object.freeze({
  signInRequired: "sign_in_required",
  sessionExpired: "session_expired",
  auditBlocked: "audit_blocked",
  invalidRequest: "invalid_request",
  modelNotFound: "model_not_found",
  concurrencyConflict: "concurrency_conflict",
  rateLimited: "rate_limited",
  upstreamUnavailable: "upstream_unavailable",
  upstreamTimeout: "upstream_timeout",
  upstreamError: "upstream_error",
  internalError: "internal_error",
  notImplemented: "not_implemented",
})

export function classifyError(error, fallback = CODES.upstreamError) {
  const message = String(error?.message ?? error ?? "")
  if (error?.name === "TimeoutError" || error?.timeout === true) {
    return { status: 504, code: CODES.upstreamTimeout }
  }
  if (/超时|timed out|timeout|没有收到回复|无事件|已关闭|流被截断/i.test(message)) {
    return { status: 504, code: CODES.upstreamTimeout }
  }
  if (error?.status === 401 || error?.status === 403) {
    return { status: 401, code: CODES.sessionExpired }
  }
  if (error?.status === 429) return { status: 429, code: CODES.rateLimited }
  if (error?.status === 409) return { status: 409, code: CODES.concurrencyConflict }
  if (error?.status === 400) return { status: 400, code: CODES.invalidRequest }
  if (error?.status === 404) return { status: 404, code: CODES.modelNotFound }
  if (error?.status >= 500) return { status: 503, code: CODES.upstreamUnavailable }
  if (/1 ?MiB|too large|payload too large|超过.*上限/i.test(message)) {
    return { status: 400, code: CODES.invalidRequest }
  }
  return { status: 502, code: fallback }
}

/**
 * 账号当前激活档位：`${site.id}\n${accountKey}` → 当前 optionId。
 *
 * 注意：必须按账号记录「当前选中」而不是按 (账号, optionId) 做永久集合，
 * 否则 A → B → A 切回 A 时会误判为已切换而不发 PUT，导致一直卡在 B。
 */
const currentModeByAccount = new Map()
const modeLocks = new Map()

/** `${site.apiBase}\n${token}` → 主会话 id */
const conversationCache = new Map()

export function resetChatState() {
  currentModeByAccount.clear()
  modeLocks.clear()
  conversationCache.clear()
  resetDeviceToolsState()
}

function serializeByAccount(scope, fn) {
  const prev = modeLocks.get(scope) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  modeLocks.set(scope, run)
  return run.finally(() => {
    if (modeLocks.get(scope) === run) modeLocks.delete(scope)
  })
}

async function resolveConversation({ site, token, deviceId, mainConversationId }) {
  if (mainConversationId) return mainConversationId
  const key = `${site.apiBase}\n${token}`
  const hit = conversationCache.get(key)
  if (hit) return hit
  try {
    const cap = await fetchCapabilities({ site, token, deviceId })
    if (cap?.mainConversationId) {
      conversationCache.set(key, cap.mainConversationId)
      return cap.mainConversationId
    }
  } catch {
    // 忽略
  }
  return ""
}

function json(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function openAiError(status, message, { code = CODES.upstreamError, type = "upstream_error", headers = {} } = {}) {
  return json(status, { error: { message, type, code, status } }, headers)
}

function sseErrorFrame(error, fallbackCode) {
  const message = String(error?.message ?? error)
  const { status, code } = classifyError(error, fallbackCode)
  return `data: ${JSON.stringify({ error: { message, type: "upstream_error", code, status } })}\n\n`
}

export async function chatFetch({
  site = SITES.cn,
  overrides,
  input,
  init,
  token,
  deviceId,
  accountKey = "",
  mainConversationId = "",
  isolation = "task",
  attachments = true,
  reasoning = true,
  tools = true,
  toolSyncDelayMs = 1_200,
  log = () => {},
}) {
  const s = resolveSite(site, overrides)
  const request = input instanceof Request ? new Request(input, init) : null
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (request?.url ?? "")

  if (!/\/chat\/completions(\?|$)/.test(url)) {
    return openAiError(501, `${s.name} 插件只实现 /chat/completions，收到 ${url}`, {
      code: CODES.notImplemented,
    })
  }

  let bodyText = ""
  const rawBody = request ? request.body : init?.body
  if (rawBody != null) bodyText = typeof rawBody === "string" ? rawBody : await new Response(rawBody).text()

  let payload = {}
  try {
    payload = bodyText ? JSON.parse(bodyText) : {}
  } catch {
    return openAiError(400, "请求体不是合法 JSON", { code: CODES.invalidRequest })
  }

  const messages = Array.isArray(payload.messages) ? payload.messages : []
  if (messages.length === 0) return openAiError(400, "messages 为空", { code: CODES.invalidRequest })

  const requestedModel = String(payload.model ?? "")
  const model = requestedModel || s.fallbackModelId || "today"
  const wantStream = payload.stream === true
  const includeUsage =
    payload?.stream_options?.include_usage === true || payload?.stream_options?.include_usage === undefined

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("timeout")), CHAT_TIMEOUT_MS)
  timer.unref?.()
  const callerSignal = request?.signal ?? init?.signal ?? null
  const signal = callerSignal ? anySignal([callerSignal, controller.signal], controller) : controller.signal

  const acct = accountKey || deviceId
  const reqHeaders = request ? request.headers : new Headers(init?.headers ?? {})
  const headerSession = String(reqHeaders.get("x-today-session") ?? "").slice(0, 128)
  const toolEntries = tools ? toToolCatalog(payload.tools) : []
  const sessionKey =
    headerSession || (toolEntries.length > 0 ? `acct-${String(acct || "today").slice(0, 32)}` : "")
  const created = Math.floor(Date.now() / 1000)
  const id = `chatcmpl-${randomUUID().replaceAll("-", "").slice(0, 24)}`

  // 续跑：agent 回传 role:"tool" 工具结果，发回 invocation.result 后同一条 run 继续输出
  if (tools) {
    const toolMessage = lastToolMessage(messages)
    const pendingRun = toolMessage
      ? takePendingRun({
          siteId: s.id,
          sessionKey,
          toolCallId: String(toolMessage.tool_call_id ?? ""),
        })
      : null
    if (pendingRun && toolMessage) {
      clearTimeout(timer)
      const content =
        typeof toolMessage.content === "string" ? toolMessage.content : JSON.stringify(toolMessage.content ?? null)
      try {
        pendingRun.respond(content)
        log(`${s.name} 工具结果已回传，继续同一条 run`, "debug")
      } catch (error) {
        pendingRun.cleanup?.()
        return upstreamError(error, s.name)
      }
      const resumeCtx = {
        iterator: pendingRun.iterator,
        first: null,
        resuming: true,
        site: s,
        sessionKey,
        id,
        model,
        created,
        prompt: "",
        reasoning,
        includeUsage,
        timer: pendingRun.timer,
        controller: pendingRun.controller,
        signal: callerSignal
          ? anySignal([callerSignal, pendingRun.controller.signal], pendingRun.controller)
          : pendingRun.controller.signal,
        log,
      }
      if (!wantStream) return respondWhole(resumeCtx)
      return streamResponse(resumeCtx)
    }
  }

  const isFirstTurn = isolation === "main" || !sessionKey || !conversationOf(acct, sessionKey, s.id)

  const prompt = truncate(
    promptFromMessages(messages, { maxBytes: PROMPT_MAX_BYTES, includeSystem: isFirstTurn }),
    PROMPT_MAX_BYTES,
  )
  const images = attachments ? attachmentsOf(lastUserContent(messages)) : []
  if (!prompt.trim() && images.length === 0) {
    clearTimeout(timer)
    return openAiError(400, "没有可发送的用户文本", { code: CODES.invalidRequest })
  }

  let fileParts = []
  if (images.length > 0) {
    try {
      fileParts = await buildAttachmentParts({ site: s, token, deviceId, images, signal })
    } catch (error) {
      log(`附件上传失败，只发文本：${error?.message ?? error}`, "warning")
    }
  }

  const body = bodyForPrompt(prompt)
  for (const part of fileParts) body.parts.push(part)
  if (byteLength(body) > 1024 * 1024 - 4096) {
    clearTimeout(timer)
    return openAiError(400, "上下文超出长度限制：消息超过 Today 单条 1 MiB 上限", {
      code: CODES.invalidRequest,
    })
  }

  const scope = `${s.id}\n${acct}`

  if (toolEntries.length > 0) {
    try {
      deviceId = await ensureConnectorDevice({ site: s, token, accountKey: acct, signal, log })
    } catch (error) {
      log(`${s.name} connector 设备不可用，回退普通对话：${error?.message ?? error}`, "warning")
      try {
        deviceId = await ensureRegisteredDevice({ site: s, token, deviceId, signal })
      } catch {
        // 保留原 deviceId
      }
    }
  } else {
    try {
      deviceId = await ensureRegisteredDevice({ site: s, token, deviceId, signal })
    } catch {
      // 注册失败保留原 deviceId，轮询兜底
    }
  }

  const conversationId = await resolveConversation({ site: s, token, deviceId, mainConversationId })

  const clientMessageId = randomUUID()

  const iterator = streamReply({
    site: s,
    token,
    deviceId,
    clientMessageId,
    body,
    prompt,
    mainConversationId: conversationId,
    isolation,
    sessionKey,
    accountKey: acct,
    toolCatalog: toolEntries,
    toolSyncDelayMs,
    signal,
    serializeSend: (fn) => serializeByAccount(scope, fn),
    beforeSend: () => ensureModeUnlocked({ site: s, token, deviceId, model, accountKey: acct, scope, signal, log }),
    log,
  })

  if (!wantStream) {
    return respondWhole({
      iterator,
      site: s,
      sessionKey,
      id,
      model,
      created,
      prompt,
      reasoning,
      timer,
      controller,
      signal,
    })
  }

  let first
  try {
    first = await iterator.next()
  } catch (error) {
    clearTimeout(timer)
    return upstreamError(error, s.name)
  }
  if (first?.done) {
    clearTimeout(timer)
    return upstreamError(new Error(`${s.name} 没有返回任何内容`), s.name)
  }
  if (first.value?.type === ERROR) {
    clearTimeout(timer)
    return upstreamError(first.value.error, s.name)
  }

  return streamResponse({
    iterator,
    first,
    resuming: false,
    site: s,
    sessionKey,
    id,
    model,
    created,
    prompt,
    reasoning,
    includeUsage,
    timer,
    controller,
    signal,
    log,
  })
}

function suspendRun({ site, sessionKey, iterator, pendingTool, timer, controller }) {
  const run = {
    iterator,
    respond: pendingTool.respond,
    fail: pendingTool.fail,
    toolCallId: pendingTool.toolCallId,
    timer,
    controller,
    abort() {
      clearTimeout(timer)
      controller.abort(new Error("pending run closed"))
      iterator.return?.()
    },
    cleanup() {
      forgetPendingRun(run)
      clearTimeout(timer)
      iterator.return?.()
    },
  }
  rememberPendingRun({ siteId: site.id, sessionKey, run })
  controller.signal.addEventListener(
    "abort",
    () => {
      forgetPendingRun(run)
      clearTimeout(timer)
      iterator.return?.()
    },
    { once: true },
  )
  return run
}

function toolCallPayload(pendingTool, includeIndex = false) {
  return {
    ...(includeIndex ? { index: 0 } : {}),
    id: pendingTool.toolCallId,
    type: "function",
    function: {
      name: pendingTool.name,
      arguments: JSON.stringify(pendingTool.arguments ?? {}),
    },
  }
}

async function respondWhole({ iterator, site, sessionKey, id, model, created, prompt, reasoning, timer, controller, signal }) {
  let pendingTool = null
  try {
    let text = ""
    let thinkingText = ""
    while (true) {
      if (signal?.aborted) break
      const step = await iterator.next()
      if (step.done) break
      const event = step.value
      if (event?.type === TEXT) {
        if (event.kind === "thinking") {
          if (reasoning) thinkingText += event.text
        } else {
          text += event.text
        }
      } else if (event?.type === TOOL) {
        pendingTool = event
        break
      } else if (event?.type === DONE) {
        break
      } else if (event?.type === ERROR) {
        return upstreamError(event.error, site.name)
      }
    }
    const usage = {
      prompt_tokens: estimateTokens(prompt),
      completion_tokens: estimateTokens(text) + estimateTokens(thinkingText),
      total_tokens: estimateTokens(prompt) + estimateTokens(text) + estimateTokens(thinkingText),
    }
    if (pendingTool) {
      suspendRun({ site, sessionKey, iterator, pendingTool, timer, controller })
      return json(
        200,
        completionFrame({
          id,
          model,
          created,
          text,
          reasoning: thinkingText,
          toolCalls: [toolCallPayload(pendingTool, false)],
          finishReason: "tool_calls",
          usage,
        }),
      )
    }
    return json(200, completionFrame({ id, model, created, text, reasoning: thinkingText, usage }))
  } catch (error) {
    return upstreamError(error, site.name)
  } finally {
    if (!pendingTool) {
      clearTimeout(timer)
      iterator.return?.()
    }
  }
}

function streamResponse({
  iterator,
  first,
  resuming = false,
  site,
  sessionKey = "",
  id,
  model,
  created,
  prompt,
  reasoning = true,
  includeUsage = true,
  timer,
  controller,
  signal,
  log = () => {},
}) {
  const encoder = new TextEncoder()
  let suspended = false
  const stream = new ReadableStream({
    async start(streamController) {
      const push = (chunk) => {
        try {
          streamController.enqueue(encoder.encode(chunk))
          return true
        } catch {
          return false
        }
      }
      if (!resuming) push(chunkFrame({ id, model, created, delta: { role: "assistant", content: "" } }))
      let text = ""
      let thinkingText = ""
      let finished = false
      let pendingTool = null
      const handle = (event) => {
        if (event?.type === "notice") {
          log(`服务端提示：${event.message}`, "debug")
          return true
        }
        if (event?.type === TEXT) {
          if (event.kind === "thinking") {
            if (!reasoning) return true
            thinkingText += event.text
            return push(chunkFrame({ id, model, created, delta: { reasoning_content: event.text } }))
          }
          text += event.text
          return push(chunkFrame({ id, model, created, delta: { content: event.text } }))
        }
        if (event?.type === TOOL) {
          pendingTool = event
          return false
        }
        if (event?.type === DONE) {
          finished = true
          return false
        }
        if (event?.type === ERROR) {
          push(sseErrorFrame(event.error))
          return false
        }
        return true
      }
      try {
        if (!first || handle(first.value)) {
          // 必须用 iterator.next() 而非 for-await + break：
          // break 会触发 iterator.return()，在收到 TOOL 挂起时误关 WebSocket。
          while (true) {
            if (signal.aborted) break
            const step = await iterator.next()
            if (step.done) break
            if (!handle(step.value)) break
          }
        }
      } catch (error) {
        push(sseErrorFrame(error))
      } finally {
        if (pendingTool) {
          suspended = true
          suspendRun({ site, sessionKey, iterator, pendingTool, timer, controller })
          push(
            chunkFrame({
              id,
              model,
              created,
              delta: { tool_calls: [toolCallPayload(pendingTool, true)] },
            }),
          )
          if (includeUsage) {
            push(
              chunkFrame({
                id,
                model,
                created,
                delta: {},
                usage: {
                  prompt_tokens: estimateTokens(prompt),
                  completion_tokens: estimateTokens(text) + estimateTokens(thinkingText),
                  total_tokens: estimateTokens(prompt) + estimateTokens(text) + estimateTokens(thinkingText),
                },
              }),
            )
          }
          push(chunkFrame({ id, model, created, delta: {}, finishReason: "tool_calls" }))
          push(SSE_DONE)
        } else {
          clearTimeout(timer)
          if (finished) {
            if (includeUsage) {
              push(
                chunkFrame({
                  id,
                  model,
                  created,
                  delta: {},
                  usage: {
                    prompt_tokens: estimateTokens(prompt),
                    completion_tokens: estimateTokens(text) + estimateTokens(thinkingText),
                    total_tokens: estimateTokens(prompt) + estimateTokens(text) + estimateTokens(thinkingText),
                  },
                }),
              )
            }
            push(chunkFrame({ id, model, created, delta: {}, finishReason: "stop" }))
            push(SSE_DONE)
          }
          iterator.return?.()
        }
        try {
          streamController.close()
        } catch {
          // ignore
        }
      }
    },
    cancel() {
      if (suspended) return
      clearTimeout(timer)
      controller.abort(new Error("client closed"))
      iterator.return?.()
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-today-model": model,
      "x-today-site": site.key,
    },
  })
}

function lastUserContent(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return messages[i]?.content
  }
  return undefined
}

async function buildAttachmentParts({ site, token, deviceId, images, signal }) {
  const parts = []
  for (const image of images) {
    if (image?.kind !== "data") continue
    const mimeType = String(image.mimeType ?? "").trim().toLowerCase()
    if (!mimeType.startsWith("image/")) continue
    const data = Buffer.from(String(image.base64 ?? ""), "base64")
    if (!data || data.length === 0) continue
    if (data.length > 20 * 1024 * 1024) throw new TodayApiError("附件超过 20 MB", { phase: "upload" })
    const file = await uploadFile({
      site,
      token,
      deviceId,
      data,
      filename: `image.${extensionOf(mimeType)}`,
      mimeType,
      signal,
    })
    parts.push({
      id: file.id,
      type: file.type === "image" ? "image" : "file",
      uploadedFile: uploadedFileOf(file),
    })
  }
  return parts
}

/**
 * 在账号级互斥锁内执行切档，确保「PUT 切档 → POST /v1/messages」原子完成，
 * 避免同一账号并发请求两个不同模型时串模。
 * 若显式指定的模型切档被服务端拒绝（401/403/400/404/422），直接报错中止发送，
 * 不静默用错误模型回答。
 */
async function ensureModeUnlocked({ site, token, deviceId, model, accountKey, scope, signal, log }) {
  if (!isFresh(accountKey, site.id)) {
    try {
      const parsed = await loadAccountCatalog({ site, token, deviceId, signal })
      if (parsed) {
        rememberOptions(accountKey, parsed, site.id)
        if (parsed.selected && !currentModeByAccount.has(scope)) {
          currentModeByAccount.set(scope, parsed.selected)
        }
      }
    } catch (error) {
      if (Number(error?.status) === 401) throw error
      // 拉不到目录时不阻断通用兜底档位
    }
  }
  const entry = optionEntryForModel(model, accountKey, site.id)
  const optionId = entry?.optionId ?? null
  if (!optionId) {
    log(`模型 ${model} 不在这个账号的档位表里，按账号当前档位跑`, "debug")
    return
  }
  if (currentModeByAccount.get(scope) === optionId) return
  try {
    await selectModelOption({
      site,
      token,
      deviceId,
      optionId,
      providerId: entry?.providerId || "",
      source: entry?.source || "model-services",
      signal,
    })
    currentModeByAccount.set(scope, optionId)
    log(`已把 ${site.name} 档位切到 ${optionId}`, "debug")
  } catch (error) {
    const status = Number(error?.status) || 0
    if (status === 403) {
      // 切档 403 通常是套餐权限不足，不是登录失效，不应误标 expired
      const err = new TodayApiError(`切换模型 ${model} 被拒绝：${error?.message ?? "当前套餐无权使用该模型"}`, {
        status: 403,
        code: error?.code || CODES.invalidRequest,
        phase: "model-select",
      })
      err.keepSession = true
      throw err
    }
    throw error
  }
}

function authExpired(error, siteName) {
  return openAiError(401, String(error?.message ?? `${siteName} 登录已失效`), {
    code: CODES.sessionExpired,
    headers: { "x-magpie-sign-in": "expired" },
  })
}

function upstreamError(error, siteName) {
  const extraHeaders = error?.retryAfter ? { "retry-after": String(error.retryAfter) } : {}
  if (error?.bareAuth && Number(error?.status) === 401) {
    return json(
      401,
      {
        error: {
          message: String(error?.message ?? `${siteName} 临时返回 401（保留当前登录态）`),
          type: "upstream_error",
          code: CODES.upstreamError,
          status: 401,
        },
      },
      { ...extraHeaders, "x-magpie-sign-in": "kept" },
    )
  }
  if (error?.keepSession && Number(error?.status) === 403) {
    return json(
      403,
      {
        error: {
          message: String(error?.message ?? "当前账号无权使用所选模型"),
          type: "upstream_error",
          code: CODES.invalidRequest,
          status: 403,
        },
      },
      extraHeaders,
    )
  }
  if (isAuthFailure(error)) return authExpired(error, siteName)
  const message = String(error?.message ?? error)
  const { status, code } = classifyError(error)
  return json(status, { error: { message, type: "upstream_error", code, status } }, extraHeaders)
}

function anySignal(signals, controller) {
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason)
      return controller.signal
    }
    s.addEventListener?.("abort", () => controller.abort(s.reason), { once: true })
  }
  return controller.signal
}
