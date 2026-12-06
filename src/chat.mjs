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
import { DONE, ERROR, streamReply, TEXT } from "./stream.mjs"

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
const modeInaccessible = new Set()
const modeLocks = new Map()

/** `${site.apiBase}\n${token}` → 主会话 id */
const conversationCache = new Map()

export function resetChatState() {
  currentModeByAccount.clear()
  modeInaccessible.clear()
  modeLocks.clear()
  conversationCache.clear()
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
  const signal = request?.signal ? anySignal([request.signal, controller.signal], controller) : controller.signal

  const prompt = truncate(promptFromMessages(messages, { maxBytes: PROMPT_MAX_BYTES }), PROMPT_MAX_BYTES)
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

  const acct = accountKey || deviceId
  try {
    await ensureMode({ site: s, token, deviceId, model, accountKey: acct, log })
  } catch (error) {
    log(`切档没成功（继续用账号当前档位，不影响对话）：${error?.message ?? error}`, "debug")
  }

  try {
    deviceId = await ensureRegisteredDevice({ site: s, token, deviceId })
  } catch {
    // 注册失败保留原 deviceId，轮询兜底
  }

  const conversationId = await resolveConversation({ site: s, token, deviceId, mainConversationId })

  const clientMessageId = randomUUID()
  const created = Math.floor(Date.now() / 1000)
  const id = `chatcmpl-${randomUUID().replaceAll("-", "").slice(0, 24)}`

  const sessionKey = String(request?.headers?.get("x-today-session") ?? "").slice(0, 128)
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
    signal,
    log,
  })

  if (!wantStream) {
    try {
      let text = ""
      for await (const event of iterator) {
        if (event.type === TEXT && !event.kind) text += event.text
        if (event.type === ERROR) return upstreamError(event.error, s.name)
      }
      const usage = {
        prompt_tokens: estimateTokens(prompt),
        completion_tokens: estimateTokens(text),
        total_tokens: estimateTokens(prompt) + estimateTokens(text),
      }
      return json(200, completionFrame({ id, model, created, text, usage }))
    } finally {
      clearTimeout(timer)
    }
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

  const encoder = new TextEncoder()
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
      push(chunkFrame({ id, model, created, delta: { role: "assistant", content: "" } }))
      let text = ""
      let finished = false
      const handle = (event) => {
        if (event?.type === "notice") {
          log(`服务端提示：${event.message}`, "debug")
          return true
        }
        if (event?.type === TEXT) {
          if (event.kind === "thinking") return true
          text += event.text
          return push(chunkFrame({ id, model, created, delta: { content: event.text } }))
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
        if (handle(first.value)) {
          for await (const event of iterator) {
            if (signal.aborted) break
            if (!handle(event)) break
          }
        }
      } catch (error) {
        push(sseErrorFrame(error))
      } finally {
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
                  completion_tokens: estimateTokens(text),
                  total_tokens: estimateTokens(prompt) + estimateTokens(text),
                },
              }),
            )
          }
          push(chunkFrame({ id, model, created, delta: {}, finishReason: "stop" }))
          push(SSE_DONE)
        }
        try {
          streamController.close()
        } catch {
          // ignore
        }
      }
    },
    cancel() {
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
      "x-today-site": s.key,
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
    let data = null
    let mimeType = image.mimeType ?? "image/png"
    if (image.kind === "data") {
      data = Buffer.from(image.base64, "base64")
    } else {
      const response = await fetch(image.url, { signal, redirect: "follow" })
      if (!response.ok) throw new TodayApiError(`下载附件失败：HTTP ${response.status}`, { phase: "upload" })
      const type = (response.headers.get("content-type") ?? "").split(";")[0].trim()
      if (type.startsWith("image/")) mimeType = type
      data = Buffer.from(await response.arrayBuffer())
    }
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

async function ensureMode({ site, token, deviceId, model, accountKey, log }) {
  const scope = `${site.id}\n${accountKey}`
  const prev = modeLocks.get(scope) ?? Promise.resolve()
  const run = prev
    .catch(() => {})
    .then(async () => {
      if (modeInaccessible.has(scope)) return
      if (!isFresh(accountKey, site.id)) {
        try {
          const parsed = await loadAccountCatalog({ site, token, deviceId })
          if (parsed) {
            rememberOptions(accountKey, parsed, site.id)
            if (parsed.selected && !currentModeByAccount.has(scope)) {
              currentModeByAccount.set(scope, parsed.selected)
            }
          }
        } catch {
          // 拉不到目录就不切档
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
        })
        currentModeByAccount.set(scope, optionId)
        log(`已把 ${site.name} 档位切到 ${optionId}`, "debug")
      } catch (error) {
        const status = Number(error?.status) || 0
        if (status === 401 || status === 403) {
          modeInaccessible.add(scope)
          log(
            `这个账号不能通过 API 切档（${status} ${error?.code ?? ""}），后续按账号当前档位跑：${error?.message ?? error}`,
            "warning",
          )
          return
        }
        throw error
      }
    })
  modeLocks.set(scope, run)
  try {
    await run
  } finally {
    if (modeLocks.get(scope) === run) modeLocks.delete(scope)
  }
}

function authExpired(error, siteName) {
  return openAiError(401, String(error?.message ?? `${siteName} 登录已失效`), {
    code: CODES.sessionExpired,
    headers: { "x-magpie-sign-in": "expired" },
  })
}

function upstreamError(error, siteName) {
  if (isAuthFailure(error)) return authExpired(error, siteName)
  const message = String(error?.message ?? error)
  const { status, code } = classifyError(error)
  return json(status, { error: { message, type: "upstream_error", code, status } })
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
