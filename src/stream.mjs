// Today AI · 回复流（WebSocket 推送主路 + HTTP 轮询兜底，双端参数化）

import {
  IDLE_TIMEOUT_MS,
  POLL_INTERVAL_MS,
  POLL_PAGE_LIMIT,
  resolveSite,
  SITES,
  WS_SETUP_TIMEOUT_MS,
} from "./sites.mjs"
import { appendMessage, fetchHistory, fetchWsTicket, isAuthFailure } from "./http.mjs"
import { conversationOf, forgetConversation, rememberConversation } from "./sessions.mjs"
import { syncToolCatalog } from "./device-tools.mjs"
import { bodyForPrompt, deltaOf, isMessageDone, isReplyTo, textOfMessage } from "./pure.mjs"

const WS_GLOBAL = () => globalThis.WebSocket

export const TEXT = "text"
export const DONE = "done"
export const ERROR = "error"
export const TOOL = "tool"

export async function* streamReply({
  site = SITES.cn,
  overrides,
  token,
  deviceId,
  clientMessageId,
  prompt,
  body,
  isMainChat = true,
  conversationId,
  mainConversationId,
  isolation = "task",
  sessionKey = "",
  accountKey = "",
  toolCatalog = [],
  toolSyncDelayMs = 1_200,
  signal,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  beforeSend = null,
  serializeSend = null,
  log = () => {},
}) {
  const s = resolveSite(site, overrides)
  const local = new AbortController()
  const forwardAbort = () => local.abort(signal?.reason ?? new Error("aborted"))
  if (signal) {
    if (signal.aborted) forwardAbort()
    else signal.addEventListener("abort", forwardAbort, { once: true })
  }
  const cleanupAbort = () => signal?.removeEventListener?.("abort", forwardAbort)

  const state = { answer: "", thinking: "", done: false }
  let socket = null
  try {
    const messageBody = body ?? bodyForPrompt(prompt)

    const isolated = isolation !== "main" && Boolean(sessionKey)
    const known = isolated && !conversationId ? conversationOf(accountKey, sessionKey, s.id) : null
    let target = conversationId ?? (isolated ? known?.conversationId : null) ?? mainConversationId ?? ""
    let taskId = known?.taskId ?? null
    const mustCreate = isolated && !conversationId && !known

    let wsFailure = null
    try {
      socket = await openCloudSocket({ site: s, token, deviceId, signal: local.signal, log })
      // 工具目录必须在 device.hello → cloud.hello_ack 之后上报，服务端才会纳入本次 run
      if (toolCatalog.length > 0) {
        const synced = await syncToolCatalog({
          site: s,
          token,
          deviceId,
          entries: toolCatalog,
          signal: local.signal,
          log,
        })
        if (synced && toolSyncDelayMs > 0) {
          await sleep(toolSyncDelayMs, local.signal)
        }
      }
    } catch (error) {
      wsFailure = error
      if (local.signal.aborted) throw error
      log(`WebSocket 不可用，改用轮询：${error?.message ?? error}`, "debug")
    }

    let cursor = null
    if (!socket && target) {
      cursor = await latestCursor(s, token, deviceId, target, local.signal).catch(() => null)
    }

    let userMessage = null
    const send = async ({ create = false } = {}) => {
      const accepted = await appendMessage({
        site: s,
        token,
        deviceId,
        clientMessageId,
        body: messageBody,
        isMainChat: create ? true : isolated ? false : isMainChat,
        conversationId: create ? undefined : target || undefined,
        taskId: create ? undefined : taskId || undefined,
        target: create ? { type: "new_task", surface: "task_panel" } : undefined,
        signal: local.signal,
      })
      if (create) {
        const message = accepted.message
        if (message?.conversationId) {
          target = conversationId ?? message.conversationId
          taskId = message.taskId ?? null
          rememberConversation(
            accountKey,
            sessionKey,
            { conversationId: message.conversationId, taskId: message.taskId },
            s.id,
          )
          log(`为这个会话建了 Today 任务会话 ${String(message.conversationId).slice(0, 8)}…`, "debug")
        }
      }
      return accepted
    }

    const dispatchSend = async () => {
      if (typeof beforeSend === "function") {
        await beforeSend()
      }
      try {
        const accepted = await send({ create: mustCreate })
        userMessage = accepted.message
      } catch (error) {
        if (isolated && (Number(error?.status) === 404 || Number(error?.status) === 400)) {
          forgetConversation(accountKey, sessionKey, s.id)
          const accepted = await send({ create: true })
          userMessage = accepted.message
        } else {
          throw error
        }
      }
    }

    if (typeof serializeSend === "function") {
      await serializeSend(dispatchSend)
    } else {
      await dispatchSend()
    }

    if (socket) {
      const pump = pumpSocket(socket, { clientMessageId, state, idleTimeoutMs, signal: local.signal })
      let fellBack = false
      try {
        for await (const event of pump) {
          if (event.type === ERROR) {
            log(`实时通道中断，改用轮询补齐：${event.error?.message ?? event.error}`, "debug")
            fellBack = true
            break
          }
          yield event
          if (event.type === DONE) return
        }
      } finally {
        pump.return?.()
      }
      if (!fellBack) return
      yield* pollUntilDone({
        site: s,
        token,
        deviceId,
        conversationId: target,
        after: cursor,
        clientMessageId,
        state,
        idleTimeoutMs,
        signal: local.signal,
      })
      return
    }

    if (!userMessage && !target) {
      yield { type: ERROR, error: new Error(wsFailure?.message ?? "没有可用的接收通道") }
      return
    }

    yield* pollUntilDone({
      site: s,
      token,
      deviceId,
      conversationId: target,
      after: cursor,
      clientMessageId,
      state,
      idleTimeoutMs,
      signal: local.signal,
    })
  } finally {
    cleanupAbort()
    try {
      socket?.close()
    } catch {
      // ignore
    }
  }
}

async function openCloudSocket({ site, token, deviceId, signal, log }) {
  const WebSocketImpl = WS_GLOBAL()
  if (typeof WebSocketImpl !== "function") throw new Error("这个运行时没有 WebSocket")
  const { ticket, webSocketUrl } = await fetchWsTicket({ site, token, deviceId, signal })
  const url = wsUrlOf(site.apiBase, webSocketUrl, ticket)

  const socket = new WebSocketImpl(url)
  const frames = []
  const waiters = []
  let closed = false

  const pushFrame = (data) => {
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(data)
    else frames.push(data)
  }

  const nextFrame = (timeoutMs = 0) => {
    if (frames.length > 0) return Promise.resolve(frames.shift())
    if (closed) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject }
      let timer = null
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          const error = new Error("idle")
          error.name = "TimeoutError"
          error.timeout = true
          reject(error)
        }, timeoutMs)
        timer.unref?.()
      }
      waiter.resolve = (value) => {
        if (timer) clearTimeout(timer)
        resolve(value)
      }
      waiters.push(waiter)
    })
  }

  socket.addEventListener("message", (event) => {
    let parsed = null
    try {
      parsed = JSON.parse(typeof event.data === "string" ? event.data : String(event.data))
    } catch {
      return
    }
    pushFrame(parsed)
  })
  socket.addEventListener("close", () => {
    closed = true
    for (const w of waiters.splice(0)) w.resolve(null)
  })
  socket.addEventListener("error", () => {
    closed = true
    for (const w of waiters.splice(0)) w.resolve(null)
  })

  await withTimeout(
    new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true })
      socket.addEventListener("close", () => reject(new Error("WebSocket 一开就关了")), { once: true })
      socket.addEventListener("error", () => reject(new Error("WebSocket 建连失败")), { once: true })
    }),
    WS_SETUP_TIMEOUT_MS,
    "WebSocket 建连超时",
  )

  const send = (payload) => {
    try {
      socket.send(
        JSON.stringify({
          id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          timestamp: new Date().toISOString(),
          ...payload,
        }),
      )
      return true
    } catch {
      return false
    }
  }

  send({ type: "device.hello", deviceId, tools: [], messageProtocolVersion: "canonical-v1" })

  let ack
  try {
    ack = await nextFrame(WS_SETUP_TIMEOUT_MS)
  } catch {
    throw new Error("等 hello_ack 超时")
  }
  if (!ack) throw new Error("握手期间连接被关闭")
  if (ack.type === "cloud.resume_failed") throw new Error("服务端拒绝了续连")
  if (ack.type !== "cloud.hello_ack") throw new Error(`握手失败：收到 ${ack.type ?? "未知帧"}`)

  const heartbeatMs = clamp(Number(ack.heartbeatIntervalMs) || 30_000, 1_000, 60_000)
  const heartbeat = setInterval(() => send({ type: "device.heartbeat", deviceId }), heartbeatMs)
  heartbeat.unref?.()

  log(`WebSocket 已连上（心跳 ${Math.round(heartbeatMs / 1000)}s）`, "debug")

  return {
    send,
    nextFrame,
    close() {
      clearInterval(heartbeat)
      closed = true
      try {
        socket.close(1000, "done")
      } catch {
        // ignore
      }
    },
  }
}

function wsBaseOf(apiBase) {
  try {
    const u = new URL(apiBase)
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:"
    u.pathname = "/ws"
    return u.toString()
  } catch {
    return "wss://api.todayai.cn/ws"
  }
}

function wsUrlOf(apiBase, overrideUrl, ticket) {
  const fallback = wsBaseOf(apiBase)
  const base = overrideUrl && /^wss?:\/\//i.test(overrideUrl) ? overrideUrl : fallback
  let url
  try {
    url = new URL(base)
  } catch {
    url = new URL(fallback)
  }
  if (url.protocol === "https:") url.protocol = "wss:"
  if (url.protocol === "http:") url.protocol = "ws:"
  if (!url.pathname || url.pathname === "/") url.pathname = "/ws"
  url.searchParams.set("ticket", ticket)
  return url.toString()
}

async function* pumpSocket(socket, { clientMessageId, state, idleTimeoutMs, signal }) {
  let lastEventAt = Date.now()
  while (true) {
    if (signal?.aborted) {
      yield { type: ERROR, error: signal.reason ?? new Error("aborted") }
      return
    }
    if (Date.now() - lastEventAt > idleTimeoutMs) {
      yield { type: ERROR, error: new Error(`实时通道 ${Math.round(idleTimeoutMs / 1000)}s 无事件`) }
      return
    }
    let frame
    try {
      frame = await socket.nextFrame(Math.min(5_000, idleTimeoutMs))
    } catch (error) {
      if (error?.timeout === true || error?.name === "TimeoutError") continue
      yield { type: ERROR, error }
      return
    }
    if (!frame) {
      yield { type: ERROR, error: new Error("实时通道已关闭") }
      return
    }
    lastEventAt = Date.now()

    if (frame.type === "invocation.request") {
      const invocationId = typeof frame.invocationId === "string" ? frame.invocationId : ""
      const capabilityId = typeof frame.capabilityId === "string" ? frame.capabilityId : ""
      if (!invocationId || !capabilityId) continue
      const invocationSeq = typeof frame.seq === "number" ? frame.seq : null
      ackInvocation(socket, invocationId, invocationSeq, frame.id, frame.timestamp)
      const args = frame.args && typeof frame.args === "object" ? frame.args : {}
      yield {
        type: TOOL,
        toolCallId: `call_${invocationId}`,
        name: capabilityId,
        arguments: args,
        respond(result) {
          socket.send({
            type: "invocation.result",
            invocationId,
            success: true,
            data: typeof result === "string" ? result : JSON.stringify(result ?? null),
          })
        },
        fail(error) {
          socket.send({
            type: "invocation.result",
            invocationId,
            success: false,
            error: {
              code: String(error?.code ?? "INVOCATION_FAILED"),
              message: String(error?.message ?? error ?? "工具执行失败"),
            },
          })
        },
      }
      continue
    }

    if (frame.type === "event.push") {
      ackFrame(socket, frame)
      const payload = frame.payload ?? {}
      const event = String(payload.event ?? "")
      const data = payload.data ?? payload
      if (/^chat\.(message_ready|message_updated)\.v2$/.test(event)) {
        const message = data?.message ?? normalizeLegacyMessage(data)
        if (!message || !isReplyTo(message, clientMessageId)) continue
        if (isMessageFailed(message)) {
          yield { type: ERROR, error: new Error(messageFailureReason(message)) }
          return
        }
        for (const piece of applySnapshot(state, message)) yield piece
        if (isMessageDone(message)) {
          yield { type: DONE, state }
          return
        }
      } else if (event === "chat.presentation.updated.v1") {
        const working = data?.working
        const message = working?.current
          ? { ...working.current, role: "assistant", body: { parts: [working.current] } }
          : null
        if (message) for (const piece of applySnapshot(state, message, { thinkingOnly: true })) yield piece
        if (working?.current?.state === "completed" && state.answer) {
          yield { type: DONE, state }
          return
        }
      } else if (event === "chat.run_completed.v2" || event === "chat.run_failed.v2") {
        if (event === "chat.run_failed.v2") {
          yield {
            type: ERROR,
            error: new Error(String(data?.error ?? data?.failureType ?? "Today 服务端报告 run 失败")),
          }
          return
        }
        if (state.answer) {
          yield { type: DONE, state }
          return
        }
      } else if (event === "error") {
        yield { type: ERROR, error: new Error(String(data?.message ?? "服务端 error 帧")) }
        return
      }
      continue
    }

    if (frame.type === "error") {
      yield { type: "notice", message: String(frame.message ?? frame.code ?? "服务端 error 帧") }
      continue
    }
    if (frame.type === "cloud.resume_failed") {
      yield { type: ERROR, error: new Error("服务端拒绝了续连") }
      return
    }
  }
}

function ackInvocation(socket, invocationId, seq, frameId, frameTimestamp) {
  socket.send({ type: "invocation.ack", invocationId })
  socket.send({
    type: "client.received",
    originId: typeof frameId === "string" ? frameId : invocationId,
    originType: "invocation.request",
    ...(typeof seq === "number" ? { originSeq: seq } : {}),
    ...(typeof frameTimestamp === "string" ? { originTimestamp: frameTimestamp } : {}),
  })
}

function ackFrame(socket, frame) {
  if (typeof frame?.id !== "string" || typeof frame?.timestamp !== "string") return
  const payload = frame.payload ?? {}
  socket.send({
    type: "client.received",
    originId: frame.id,
    originType: typeof payload.event === "string" ? payload.event : frame.type,
    ...(typeof frame.seq === "number" ? { originSeq: frame.seq } : {}),
    originTimestamp: frame.timestamp,
  })
}

function normalizeLegacyMessage(data) {
  if (!data || typeof data !== "object") return null
  if (!Array.isArray(data.messages)) return null
  return {
    id: data.id,
    conversationId: data.threadId,
    role: data.role,
    state: data.isFinal ? "completed" : (data.state ?? "in_progress"),
    isFinal: data.isFinal === true,
    originClientMessageId: data.originClientMessageId,
    originClientMessageIds: data.originClientMessageIds,
    body: { parts: data.messages },
  }
}

function applySnapshot(state, message, { thinkingOnly = false } = {}) {
  const { answer, thinking } = textOfMessage(message)
  const out = []
  if (thinking && thinking.length > state.thinking.length) {
    const delta = thinking.slice(state.thinking.length)
    state.thinking = thinking
    out.push({ type: TEXT, kind: "thinking", text: delta })
  }
  if (!thinkingOnly && answer) {
    const step = deltaOf(state.answer, answer)
    if (step.text) out.push({ type: TEXT, text: step.text })
    state.answer = step.total
  }
  return out
}

async function latestCursor(site, token, deviceId, conversationId, signal) {
  const page = await fetchHistory({ site, token, deviceId, conversationId, limit: 1, signal })
  const last = page.items[page.items.length - 1]
  return last?.cursor ?? page.nextCursor ?? null
}

async function* pollUntilDone({
  site,
  token,
  deviceId,
  conversationId,
  after,
  clientMessageId,
  state,
  idleTimeoutMs,
  signal,
}) {
  if (!conversationId) {
    yield { type: ERROR, error: new Error("没有 conversationId，无法轮询") }
    return
  }
  let cursor = after ?? null
  let lastProgressAt = Date.now()
  while (true) {
    if (signal?.aborted) {
      yield { type: ERROR, error: signal.reason ?? new Error("aborted") }
      return
    }
    if (Date.now() - lastProgressAt > idleTimeoutMs) {
      yield {
        type: ERROR,
        error: new Error(`等了 ${Math.round(idleTimeoutMs / 1000)}s 没有收到回复（上游可能仍在生成）`),
      }
      return
    }
    let page
    try {
      page = await fetchHistory({
        site,
        token,
        deviceId,
        conversationId,
        after: cursor ?? undefined,
        limit: POLL_PAGE_LIMIT,
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      if (isAuthFailure(error)) {
        yield { type: ERROR, error }
        return
      }
      await sleep(POLL_INTERVAL_MS * 2, signal)
      continue
    }
    for (const message of page.items) {
      if (!isReplyTo(message, clientMessageId)) continue
      if (isMessageFailed(message)) {
        yield { type: ERROR, error: new Error(messageFailureReason(message)) }
        return
      }
      let emitted = false
      for (const piece of applySnapshot(state, message)) {
        emitted = true
        yield piece
      }
      if (emitted) lastProgressAt = Date.now()
      if (isMessageDone(message)) {
        yield { type: DONE, state }
        return
      }
    }
    cursor = page.nextCursor ?? page.items[page.items.length - 1]?.cursor ?? cursor
    await sleep(POLL_INTERVAL_MS, signal)
  }
}

function isMessageFailed(message) {
  const s = String(message?.state ?? "").toLowerCase()
  return s === "failed" || s === "error"
}

function messageFailureReason(message) {
  const detail =
    typeof message?.error === "string"
      ? message.error
      : typeof message?.error?.message === "string"
        ? message.error.message
        : typeof message?.failureReason === "string"
          ? message.failureReason
          : ""
  return detail.trim() || "Today 服务端返回失败状态"
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n))
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", done)
      resolve()
    }
    signal?.addEventListener?.("abort", done, { once: true })
  })
}

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(label)
      error.name = "TimeoutError"
      error.timeout = true
      reject(error)
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
