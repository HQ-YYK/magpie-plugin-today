// Today AI · HTTP 客户端（双端参数化：todayai.cn / today.ai）
//
// 端点（国内站与国际站一致，仅主机与登录方式不同）：
//   POST {api}/ws-ticket                       → { ticket }（+ x-websocket-url）
//   POST {api}/registry/devices                → { device:{ id }, created }
//   GET  {api}/v1/users/me                     → 身份
//   GET  {api}/v1/users/me/protocol-capabilities → mainConversationId / 协议版本
//   GET  {api}/v1/pricing/status               → 套餐 + 额度 + v1 modelOptions（兜底）
//   GET  {api}/v1/pricing/resets               → 重置窗口
//   PUT  {api}/v1/pricing/model-option         → { optionId } v1 切档（兜底）
//   GET  {api}/v1/model-services/catalog       → v2 模型服务官方/自定义目录
//   GET  {api}/v1/model-services/selection     → v2 当前选中模型
//   PUT  {api}/v1/model-services/selection     → { optionId, providerId? } v2 切档
//   GET  {api}/v1/model-services/custom-models/configs → 用户已配置的自定义模型
//   POST {api}/v1/messages                     → canonical 消息追加
//   GET  {api}/v1/conversations/messages       → 历史/增量
//   POST {api}/v1/files                        → 附件上传
//   POST {web|auth}/api/token                  → Cookie 换 Bearer（国际站优先 auth.today.ai）
//   POST {auth}/api/auth/phone-number/send-otp → 国内站短信发码
//   POST {auth}/api/auth/phone-number/verify   → 国内站短信校验（字段名：code）
//   POST {auth}/api/auth/email-otp/send-verification-otp → 国际站邮箱发码
//   POST {auth}/api/auth/sign-in/email-otp     → 国际站邮箱校验（字段名：otp）

import {
  APP_VERSION,
  CLIENT_CAPABILITIES,
  CLIENT_PLATFORM,
  MODEL_SERVICES_CAPABILITIES,
  resolveSite,
  SITES,
} from "./sites.mjs"
import { cookieFromSetCookies, jwtExpiryMs } from "./pure.mjs"

export class TodayApiError extends Error {
  constructor(message, { status = 0, code = "", phase = "", retryAfter = "", bareAuth = false } = {}) {
    super(message)
    this.name = "TodayApiError"
    this.status = status
    this.code = code
    this.phase = phase
    if (retryAfter) this.retryAfter = retryAfter
    if (bareAuth) this.bareAuth = true
  }
}

/**
 * 判断 401 响应是否为「裸 401」（空响应体、HTML 网关/CDN 报错页、或不含任何明确鉴权原因）。
 * 参考 workbuddy 0.2.104：裸 401 不应误把有效账号标成 expired 踢下线。
 */
export function isBare401(status, payload) {
  if (Number(status) !== 401) return false
  if (payload == null) return true
  if (typeof payload === "object" && typeof payload.rawText === "string") {
    const raw = payload.rawText.trim()
    if (!raw || /^<!doctype\s+html|^<html\b/i.test(raw)) return true
    return !/unauthorized|invalid[_ ]?token|token[_ ]?expired|session[_ ]?expired|missing or invalid authorization|login required|未登录/i.test(raw)
  }
  const code = String(payload?.code ?? payload?.error?.code ?? "").trim()
  const msg = String(payload?.message ?? payload?.error?.message ?? (typeof payload?.error === "string" ? payload.error : "")).trim()
  if (code) return false
  if (!msg) return true
  return !/unauthorized|invalid[_ ]?token|token[_ ]?expired|session[_ ]?expired|missing or invalid authorization|login required|未登录/i.test(msg)
}

/** 401/403 说明登录态失效 —— 上层据此把账号标成 expired（裸 401 与 keepSession 除外） */
export function isAuthFailure(error) {
  if (!error) return false
  if (error.bareAuth === true || error.keepSession === true) return false
  if (error.status === 401 || error.status === 403) return true
  const m = String(error.message ?? "")
  return /unauthorized|401|invalid token|token expired|login required|未登录/i.test(m)
}

function clientHeaders(site, token, deviceId, { json = false, capabilities = CLIENT_CAPABILITIES } = {}) {
  const h = {
    accept: "application/json",
    "accept-language": site.acceptLanguage || "zh-CN,zh;q=0.9,en;q=0.8",
    "x-app-version": APP_VERSION,
    "x-client-capabilities": capabilities,
    "x-client-platform": CLIENT_PLATFORM,
    "x-device-id": deviceId,
    "x-timezone": site.timezone || "Asia/Shanghai",
    "user-agent": `TodayDesktop/1.24.0 (${CLIENT_PLATFORM})`,
  }
  if (token) h.authorization = `Bearer ${token}`
  if (json) h["content-type"] = "application/json"
  return h
}

async function readJson(response) {
  const text = await response.text().catch(() => "")
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return { rawText: text.slice(0, 400) }
  }
}

function envelopeError(payload, status) {
  const code = String(payload?.code ?? payload?.error?.code ?? "")
  const message = String(payload?.message ?? payload?.error?.message ?? payload?.error ?? "").trim()
  return new TodayApiError(message || `HTTP ${status}`, { status, code })
}

async function requestJson(
  url,
  { site, method = "GET", token, deviceId, body, signal, phase = "", capabilities = CLIENT_CAPABILITIES } = {},
) {
  let response
  try {
    response = await fetch(url, {
      method,
      headers: clientHeaders(site, token, deviceId, { json: body !== undefined, capabilities }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new TodayApiError(`${phase || method} 请求失败：${error?.message ?? error}`, { phase })
  }
  const payload = await readJson(response)
  const retryAfter = response.headers?.get?.("retry-after") || ""
  if (!response.ok) {
    const err = envelopeError(payload, response.status)
    err.phase = phase
    if (retryAfter) err.retryAfter = retryAfter
    if (isBare401(response.status, payload)) err.bareAuth = true
    throw err
  }
  if (payload && payload.success === false) {
    const err = envelopeError(payload, response.status)
    err.phase = phase
    if (retryAfter) err.retryAfter = retryAfter
    throw err
  }
  return payload
}

function extractSessionCookie(response, payload) {
  const cookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")]
        : []
  let cookie = cookieFromSetCookies(cookies)
  if (!cookie) {
    const bodyToken = payload?.token ?? payload?.data?.token
    if (typeof bodyToken === "string" && bodyToken) {
      cookie = `better-auth.session_token=${bodyToken}`
    }
  }
  return cookie
}

// ── 登录与换票 ────────────────────────────────────────────────────────

/**
 * Cookie → Bearer JWT。
 *
 * 国内站先试 todayai.cn/api/token 再试 auth.todayai.cn/api/token；
 * 国际站先试 auth.today.ai/api/token 再试 today.ai/api/token（实测 today.ai/api/token 会回 409/1001）。
 */
export async function exchangeToken(cookie, { site = SITES.cn, overrides, signal } = {}) {
  const s = resolveSite(site, overrides)
  const jar = String(cookie ?? "").trim()
  if (!jar) throw new TodayApiError("没有会话 cookie", { phase: "token" })
  const body = JSON.stringify({ audience: s.audience, expiresIn: 3600 })
  let last = null
  for (const url of s.tokenUrls) {
    let response
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "accept-language": s.acceptLanguage,
          origin: s.webBase,
          cookie: jar,
        },
        body,
        signal,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      last = new TodayApiError(`换取 token 失败：${error?.message ?? error}`, { phase: "token" })
      continue
    }
    const payload = await readJson(response)
    if (response.status === 401 || response.status === 403) {
      const bareAuth = isBare401(response.status, payload)
      last = new TodayApiError(
        bareAuth ? "上游返回无原因 401，暂保留当前登录态" : "会话 cookie 已失效，请重新登录",
        { status: response.status, phase: "token", bareAuth },
      )
      continue
    }
    if (!response.ok) {
      last = envelopeError(payload, response.status)
      last.phase = "token"
      continue
    }
    const token = payload?.token ?? payload?.data?.token
    if (typeof token !== "string" || !token) {
      last = new TodayApiError("token 响应里没有 token", { phase: "token" })
      continue
    }
    const expiresAt = Date.parse(payload?.expiresAt ?? payload?.data?.expiresAt ?? "")
    return {
      token,
      expires: Number.isFinite(expiresAt) ? expiresAt : (jwtExpiryMs(token) ?? Date.now() + 3600_000),
    }
  }
  throw last ?? new TodayApiError("换取 token 失败", { phase: "token" })
}

/** 国内站手机号验证码：发码 */
export async function sendPhoneOtp(phoneNumber, { site = SITES.cn, overrides, signal } = {}) {
  const s = resolveSite(site, overrides)
  let response
  try {
    response = await fetch(`${s.authBase}/api/auth/phone-number/send-otp`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin: s.webBase,
        referer: `${s.webBase}/login`,
        "user-agent": `TodayDesktop/1.24.0 (${CLIENT_PLATFORM})`,
      },
      body: JSON.stringify({ phoneNumber }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new TodayApiError(`发验证码失败：${error?.message ?? error}`, { phase: "send-otp" })
  }
  const payload = await readJson(response)
  if (!response.ok) {
    const message = String(payload?.message ?? `HTTP ${response.status}`)
    const code = String(payload?.code ?? "")
    const friendly =
      code === "INVALID_PHONE_NUMBER" ? `这个号码 Today 不接受（${message}）` : message
    throw new TodayApiError(`发验证码失败：${friendly}${code ? `（${code}）` : ""}`, {
      status: response.status,
      code,
      phase: "send-otp",
    })
  }
  return payload
}

/** 国内站手机号验证码：校验（字段名必须为 code） */
export async function verifyPhoneOtp(phoneNumber, code, { site = SITES.cn, overrides, signal } = {}) {
  const s = resolveSite(site, overrides)
  let response
  try {
    response = await fetch(`${s.authBase}/api/auth/phone-number/verify`, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin: s.webBase,
        referer: `${s.webBase}/login`,
        "user-agent": `TodayDesktop/1.24.0 (${CLIENT_PLATFORM})`,
      },
      body: JSON.stringify({ phoneNumber, code: String(code ?? "").trim() }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new TodayApiError(`验证码校验失败：${error?.message ?? error}`, { phase: "verify-otp" })
  }

  const payload = await readJson(response)
  if (response.status >= 400) {
    const message = String(payload?.message ?? payload?.error?.message ?? `HTTP ${response.status}`)
    const codeText = String(payload?.code ?? "")
    throw new TodayApiError(`验证码没通过：${message}${codeText ? `（${codeText}）` : ""}`, {
      status: response.status,
      code: codeText,
      phase: "verify-otp",
    })
  }

  const cookie = extractSessionCookie(response, payload)
  if (!cookie) {
    const sample = JSON.stringify(payload ?? {}).slice(0, 200)
    throw new TodayApiError(`验证码通过了，但响应里没有会话 cookie：${sample}`, {
      status: response.status,
      phase: "verify-otp",
    })
  }
  return { cookie, payload }
}

/** 国际站邮箱验证码：发码 */
export async function sendEmailOtp(email, { site = SITES.global, overrides, signal } = {}) {
  const s = resolveSite(site, overrides)
  let response
  try {
    response = await fetch(`${s.authBase}/api/auth/email-otp/send-verification-otp`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin: s.webBase,
        referer: `${s.webBase}/login`,
        "user-agent": `TodayDesktop/1.24.0 (${CLIENT_PLATFORM})`,
      },
      body: JSON.stringify({ email, type: "sign-in" }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new TodayApiError(`发邮箱验证码失败：${error?.message ?? error}`, { phase: "send-email-otp" })
  }
  const payload = await readJson(response)
  if (!response.ok) {
    const message = String(payload?.message ?? `HTTP ${response.status}`)
    const code = String(payload?.code ?? "")
    throw new TodayApiError(`发邮箱验证码失败：${message}${code ? `（${code}）` : ""}`, {
      status: response.status,
      code,
      phase: "send-email-otp",
    })
  }
  return payload
}

/** 国际站邮箱验证码：校验（better-auth email-otp 插件字段名为 otp） */
export async function verifyEmailOtp(email, otp, { site = SITES.global, overrides, signal } = {}) {
  const s = resolveSite(site, overrides)
  let response
  try {
    response = await fetch(`${s.authBase}/api/auth/sign-in/email-otp`, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        origin: s.webBase,
        referer: `${s.webBase}/login`,
        "user-agent": `TodayDesktop/1.24.0 (${CLIENT_PLATFORM})`,
      },
      body: JSON.stringify({ email, otp: String(otp ?? "").trim() }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new TodayApiError(`邮箱验证码校验失败：${error?.message ?? error}`, { phase: "verify-email-otp" })
  }

  const payload = await readJson(response)
  if (response.status >= 400) {
    const message = String(payload?.message ?? payload?.error?.message ?? `HTTP ${response.status}`)
    const codeText = String(payload?.code ?? "")
    throw new TodayApiError(`验证码没通过：${message}${codeText ? `（${codeText}）` : ""}`, {
      status: response.status,
      code: codeText,
      phase: "verify-email-otp",
    })
  }

  const cookie = extractSessionCookie(response, payload)
  if (!cookie) {
    const sample = JSON.stringify(payload ?? {}).slice(0, 200)
    throw new TodayApiError(`验证码通过了，但响应里没有会话 cookie：${sample}`, {
      status: response.status,
      phase: "verify-email-otp",
    })
  }
  return { cookie, payload }
}

// ── 设备注册 ──────────────────────────────────────────────────────────

export async function registerDevice({ site = SITES.cn, overrides, token, deviceId, clientMachineId, platform = "macOS", signal }) {
  const s = resolveSite(site, overrides)
  const payload = await requestJson(`${s.apiBase}/registry/devices`, {
    site: s,
    method: "POST",
    token,
    deviceId,
    body: {
      name: "Today Web",
      clientPlatform: CLIENT_PLATFORM,
      clientType: "web-dashboard",
      platform,
      version: APP_VERSION,
      notificationEnabled: false,
      clientMachineId,
    },
    signal,
    phase: "register-device",
  })
  const id = payload?.device?.id ?? payload?.data?.device?.id
  if (typeof id !== "string" || !id) {
    throw new TodayApiError("设备注册响应里没有 device.id", { phase: "register-device" })
  }
  return { id, created: payload?.created === true }
}

const registeredDevices = new Map()

export async function ensureRegisteredDevice({ site = SITES.cn, overrides, token, deviceId, signal }) {
  if (!deviceId || !/^web_/.test(deviceId)) return deviceId
  const s = resolveSite(site, overrides)
  const key = `${s.apiBase}\n${token}\n${deviceId}`
  const hit = registeredDevices.get(key)
  if (hit) return hit
  const { id } = await registerDevice({ site: s, token, deviceId, clientMachineId: deviceId, signal })
  registeredDevices.set(key, id)
  return id
}

export function resetRegisteredDevices() {
  registeredDevices.clear()
}

// ── 账号与能力 ────────────────────────────────────────────────────────

export async function fetchMe({ site = SITES.cn, overrides, token, deviceId, signal }) {
  const s = resolveSite(site, overrides)
  const payload = await requestJson(`${s.apiBase}/v1/users/me`, { site: s, token, deviceId, signal, phase: "me" })
  const data = payload?.data ?? payload ?? {}
  return {
    id: String(data.id ?? ""),
    name: String(data.preferredName ?? data.name ?? ""),
    email: String(data?.account?.email ?? data.email ?? ""),
    avatarUrl: String(data.avatarUrl ?? ""),
  }
}

export async function fetchCapabilities({ site = SITES.cn, overrides, token, deviceId, signal }) {
  const s = resolveSite(site, overrides)
  const payload = await requestJson(`${s.apiBase}/v1/users/me/protocol-capabilities`, {
    site: s,
    token,
    deviceId,
    signal,
    phase: "capabilities",
  })
  const data = payload?.data ?? payload ?? {}
  const caps = data.messageCapabilities ?? data
  return {
    messageProtocolVersion: String(caps.messageProtocolVersion ?? "canonical-v1"),
    mainConversationId: String(caps.mainConversationId ?? caps.conversationId ?? ""),
    authSubject: String(caps.authSubject ?? ""),
    supportsLongPoll: caps.supportsLongPoll === true,
    longPollWaitMaxMs: Number(caps.longPollWaitMaxMs) || 0,
  }
}

// ── 套餐 / 额度 / 模型档位 ────────────────────────────────────────────

export async function fetchPricingStatus({ site = SITES.cn, overrides, token, deviceId, signal }) {
  const s = resolveSite(site, overrides)
  const payload = await requestJson(`${s.apiBase}/v1/pricing/status`, {
    site: s,
    token,
    deviceId,
    signal,
    phase: "pricing",
  })
  return payload?.data?.status ?? payload?.data ?? payload ?? {}
}

export async function fetchPricingResets({ site = SITES.cn, overrides, token, deviceId, signal }) {
  const s = resolveSite(site, overrides)
  try {
    const payload = await requestJson(`${s.apiBase}/v1/pricing/resets`, { site: s, token, deviceId, signal, phase: "resets" })
    return payload?.data ?? payload ?? null
  } catch {
    return null
  }
}

export async function putModelOption({ site = SITES.cn, overrides, token, deviceId, optionId, signal }) {
  const s = resolveSite(site, overrides)
  const payload = await requestJson(`${s.apiBase}/v1/pricing/model-option`, {
    site: s,
    method: "PUT",
    token,
    deviceId,
    body: { optionId },
    signal,
    phase: "model-option",
  })
  return payload?.data ?? payload ?? null
}

/** v2 模型服务目录：GET /v1/model-services/catalog */
export async function fetchModelServicesCatalog({ site = SITES.cn, overrides, token, deviceId, signal }) {
  const s = resolveSite(site, overrides)
  const payload = await requestJson(`${s.apiBase}/v1/model-services/catalog`, {
    site: s,
    token,
    deviceId,
    signal,
    phase: "model-services-catalog",
    capabilities: MODEL_SERVICES_CAPABILITIES,
  })
  return payload?.data ?? payload ?? null
}

/** v2 当前选中模型：GET /v1/model-services/selection */
export async function fetchModelServicesSelection({ site = SITES.cn, overrides, token, deviceId, signal }) {
  const s = resolveSite(site, overrides)
  const payload = await requestJson(`${s.apiBase}/v1/model-services/selection`, {
    site: s,
    token,
    deviceId,
    signal,
    phase: "model-services-selection",
    capabilities: MODEL_SERVICES_CAPABILITIES,
  })
  return payload?.data ?? payload ?? null
}

/** v2 自定义模型配置列表（分页拉取，最多 5 页）：GET /v1/model-services/custom-models/configs */
export async function fetchCustomModelConfigs({ site = SITES.cn, overrides, token, deviceId, signal }) {
  const s = resolveSite(site, overrides)
  const items = []
  const seen = new Set()
  let cursor = null
  for (let page = 0; page < 5; page += 1) {
    const params = new URLSearchParams({ limit: "20" })
    if (cursor) params.set("cursor", cursor)
    const payload = await requestJson(`${s.apiBase}/v1/model-services/custom-models/configs?${params.toString()}`, {
      site: s,
      token,
      deviceId,
      signal,
      phase: "model-services-custom",
      capabilities: MODEL_SERVICES_CAPABILITIES,
    })
    const data = payload?.data ?? payload ?? {}
    if (Array.isArray(data.items)) items.push(...data.items)
    const paging = data.paging ?? {}
    if (!paging.hasMore || !paging.nextCursor || seen.has(paging.nextCursor)) break
    seen.add(paging.nextCursor)
    cursor = paging.nextCursor
  }
  return items
}

/** v2 切换模型：PUT /v1/model-services/selection */
export async function putModelServiceSelection({
  site = SITES.cn,
  overrides,
  token,
  deviceId,
  optionId,
  providerId = "",
  signal,
}) {
  const s = resolveSite(site, overrides)
  const body = providerId ? { optionId, providerId } : { optionId }
  const payload = await requestJson(`${s.apiBase}/v1/model-services/selection`, {
    site: s,
    method: "PUT",
    token,
    deviceId,
    body,
    signal,
    phase: "model-services-select",
    capabilities: MODEL_SERVICES_CAPABILITIES,
  })
  return payload?.data ?? payload ?? null
}

/**
 * 统一切档：
 * - 当目录来自 v2 model-services（或未知来源）时，优先 PUT /v1/model-services/selection，
 *   若服务端不支持（404/405/501）回退到 PUT /v1/pricing/model-option；
 * - 当目录来自 v1 pricing/status 时，优先 PUT /v1/pricing/model-option，
 *   若服务端拒绝（400/404/405/422/501）再尝试 PUT /v1/model-services/selection。
 */
export async function selectModelOption({
  site = SITES.cn,
  overrides,
  token,
  deviceId,
  optionId,
  providerId = "",
  source = "model-services",
  signal,
}) {
  if (source === "pricing") {
    try {
      return await putModelOption({ site, overrides, token, deviceId, optionId, signal })
    } catch (error) {
      const status = Number(error?.status) || 0
      if (![400, 404, 405, 422, 501].includes(status)) throw error
      return await putModelServiceSelection({ site, overrides, token, deviceId, optionId, providerId, signal })
    }
  }
  try {
    return await putModelServiceSelection({ site, overrides, token, deviceId, optionId, providerId, signal })
  } catch (error) {
    const status = Number(error?.status) || 0
    if (![404, 405, 501].includes(status)) throw error
    return await putModelOption({ site, overrides, token, deviceId, optionId, signal })
  }
}

// ── 会话 ──────────────────────────────────────────────────────────────

export async function appendMessage({
  site = SITES.cn,
  overrides,
  token,
  deviceId,
  clientMessageId,
  body,
  isMainChat = true,
  conversationId,
  taskId,
  target,
  signal,
}) {
  const s = resolveSite(site, overrides)
  let request
  if (target) {
    request = { clientMessageId, body, target }
  } else if (isMainChat) {
    request = { isMainChat: true, clientMessageId, body }
  } else {
    request = { isMainChat: false, conversationId, ...(taskId ? { taskId } : {}), clientMessageId, body }
  }

  const payload = await requestJson(`${s.apiBase}/v1/messages`, {
    site: s,
    method: "POST",
    token,
    deviceId,
    body: request,
    signal,
    phase: "append",
  })
  const message = payload?.data?.canonicalMessage ?? payload?.canonicalMessage ?? null
  return { message, payload }
}

export async function fetchHistory({
  site = SITES.cn,
  overrides,
  token,
  deviceId,
  conversationId,
  after,
  before,
  limit = 50,
  signal,
}) {
  const s = resolveSite(site, overrides)
  const params = new URLSearchParams()
  params.set("conversationId", conversationId)
  if (after) params.set("after", after)
  if (before) params.set("before", before)
  if (limit) params.set("limit", String(limit))
  const payload = await requestJson(`${s.apiBase}/v1/conversations/messages?${params.toString()}`, {
    site: s,
    token,
    deviceId,
    signal,
    phase: "history",
  })
  const data = payload?.data ?? payload ?? {}
  const items = Array.isArray(data.items) ? data.items : Array.isArray(data.messages) ? data.messages : []
  const paging = data.paging ?? {}
  return {
    items,
    nextCursor: paging.nextCursor ?? null,
    hasMore: paging.hasMore === true,
  }
}

// ── 附件 ──────────────────────────────────────────────────────────────

export async function uploadFile({
  site = SITES.cn,
  overrides,
  token,
  deviceId,
  data,
  filename,
  mimeType,
  source = "chat",
  signal,
}) {
  const s = resolveSite(site, overrides)
  const form = new FormData()
  form.append("file", new Blob([data], { type: mimeType || "application/octet-stream" }), filename)
  form.append("source", source)
  form.append("purpose", "chat_attachment")
  let response
  try {
    response = await fetch(`${s.apiBase}/v1/files`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "x-app-version": APP_VERSION,
        "x-client-platform": CLIENT_PLATFORM,
        "x-device-id": deviceId,
        authorization: `Bearer ${token}`,
      },
      body: form,
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new TodayApiError(`上传失败：${error?.message ?? error}`, { phase: "upload" })
  }
  const payload = await readJson(response)
  if (!response.ok) {
    const err = envelopeError(payload, response.status)
    err.phase = "upload"
    throw err
  }
  const file = payload?.file ?? payload?.data?.file
  if (!file?.id || !file?.fileRef?.fileId) {
    throw new TodayApiError("上传响应里没有 file.id / fileRef", { phase: "upload" })
  }
  return file
}

export function uploadedFileOf(file) {
  const type = file.type === "pdf" ? "file" : file.type || "file"
  return {
    id: file.id,
    url: file.url,
    fileRef: { fileId: file.fileRef.fileId, versionId: file.fileRef.versionId },
    ...(file.path ? { path: file.path } : {}),
    ...(file.storagePath ? { storagePath: file.storagePath } : {}),
    downloadUrl: file.downloadUrl ?? file.url,
    filename: file.filename,
    mimeType: file.mimeType,
    size: Number(file.size) || 0,
    type,
    ...(Number.isFinite(file.width) ? { width: file.width } : {}),
    ...(Number.isFinite(file.height) ? { height: file.height } : {}),
    ...(file.source ? { source: file.source } : {}),
  }
}

export async function fetchWsTicket({ site = SITES.cn, overrides, token, deviceId, signal }) {
  const s = resolveSite(site, overrides)
  let response
  try {
    response = await fetch(`${s.apiBase}/ws-ticket`, {
      method: "POST",
      headers: clientHeaders(s, token, deviceId, { json: false }),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new TodayApiError(`ws-ticket 失败：${error?.message ?? error}`, { phase: "ws-ticket" })
  }
  const payload = await readJson(response)
  if (!response.ok) {
    const err = envelopeError(payload, response.status)
    err.phase = "ws-ticket"
    throw err
  }
  const ticket = payload?.ticket ?? payload?.data?.ticket
  if (typeof ticket !== "string" || !ticket) {
    throw new TodayApiError("ws-ticket 响应里没有 ticket", { phase: "ws-ticket" })
  }
  const overrideUrl = response.headers.get("x-websocket-url")?.trim() || ""
  return { ticket, webSocketUrl: overrideUrl }
}
