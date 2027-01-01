// Today AI · 双端登录与凭据管理
//
// 国内站（todayai.cn）：
//   ① 手机号 + 短信验证码（/api/auth/phone-number/send-otp → verify，字段 code）
//   ② 粘贴 Cookie（better-auth.session_token=…）或 Bearer JWT
//
// 国际站（today.ai）：
//   ① 邮箱 + 验证码（/api/auth/email-otp/send-verification-otp → /api/auth/sign-in/email-otp，字段 otp）
//   ② 粘贴 Cookie（__Secure-better-auth.session_token=… 或 better-auth.session_token=…）或 Bearer JWT
//      （适用于网页端 Google / Apple 登录后复制 Cookie）

import {
  exchangeToken,
  fetchCapabilities,
  fetchMe,
  isAuthFailure,
  registerDevice,
  sendEmailOtp,
  sendPhoneOtp,
  verifyEmailOtp,
  verifyPhoneOtp,
} from "./http.mjs"
import { deviceIdFor, jwtExpiryMs, normalizeCookieInput } from "./pure.mjs"
import { SITES } from "./sites.mjs"

export function classifyCredential(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return { kind: "empty", value: "" }
  const cookie = normalizeCookieInput(s)
  if (cookie) return { kind: "cookie", value: cookie }
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s)) return { kind: "token", value: s }
  return { kind: "token", value: s }
}

/** 校验一份凭据并返回写入 magpie 账号记录的字段 */
export async function resolveCredential(raw, { site = SITES.cn, overrides, signal } = {}) {
  const { kind, value } = classifyCredential(raw)
  if (kind === "empty") throw new Error("请填写 Cookie 或 Bearer token")

  let token = ""
  let cookie = ""
  let expires = 0

  if (kind === "cookie") {
    cookie = value
    const exchanged = await exchangeToken(cookie, { site, overrides, signal })
    token = exchanged.token
    expires = exchanged.expires
  } else {
    token = value
    expires = jwtExpiryMs(token) ?? Date.now() + 3600_000
  }

  let me
  try {
    me = await fetchMe({ site, overrides, token, deviceId: deviceIdFor(token.slice(-24)), signal })
  } catch (error) {
    if (isAuthFailure(error)) {
      throw new Error(kind === "cookie" ? "会话 cookie 无效或已过期" : "这个 Bearer token 无效或已过期")
    }
    throw error
  }

  const seed = `${site.key}:${me.id || token.slice(-24)}`
  const deviceId = deviceIdFor(seed)

  let mainConversationId = ""
  try {
    const cap = await fetchCapabilities({ site, overrides, token, deviceId, signal })
    mainConversationId = cap.mainConversationId
  } catch {
    mainConversationId = ""
  }

  return {
    access: token,
    refresh: cookie,
    expires,
    accountId: me.email || me.name || me.id.slice(0, 8),
    uid: me.id,
    mainConversationId,
    deviceId,
    site: site.key,
  }
}

export async function requestPhoneCode(phoneNumber, { site = SITES.cn, overrides, signal } = {}) {
  const phone = normalizePhone(phoneNumber)
  if (!phone) throw new Error("手机号格式不对（要带国家码，例如 +86 后接 11 位手机号）")
  await sendPhoneOtp(phone, { site, overrides, signal })
  return phone
}

export async function completePhoneSignIn(phoneNumber, code, { site = SITES.cn, overrides, signal } = {}) {
  const phone = normalizePhone(phoneNumber)
  if (!phone) throw new Error("手机号格式不对")
  const { cookie } = await verifyPhoneOtp(phone, String(code ?? "").trim(), { site, overrides, signal })
  return resolveCredential(cookie, { site, overrides, signal })
}

export async function requestEmailCode(emailRaw, { site = SITES.global, overrides, signal } = {}) {
  const email = normalizeEmail(emailRaw)
  if (!email) throw new Error("邮箱格式不对")
  await sendEmailOtp(email, { site, overrides, signal })
  return email
}

export async function completeEmailSignIn(emailRaw, otp, { site = SITES.global, overrides, signal } = {}) {
  const email = normalizeEmail(emailRaw)
  if (!email) throw new Error("邮箱格式不对")
  const { cookie } = await verifyEmailOtp(email, String(otp ?? "").trim(), { site, overrides, signal })
  return resolveCredential(cookie, { site, overrides, signal })
}

export function normalizePhone(raw) {
  const s = String(raw ?? "").trim().replaceAll(/[\s-]/g, "")
  if (!s) return ""
  if (s.startsWith("+")) return /^\+\d{6,15}$/.test(s) ? s : ""
  if (/^1[3-9]\d{9}$/.test(s)) return `+86${s}`
  if (/^86\d{11}$/.test(s)) return `+${s}`
  return /^\d{6,15}$/.test(s) ? `+${s}` : ""
}

export function normalizeEmail(raw) {
  const s = String(raw ?? "").trim().toLowerCase()
  if (!s || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return ""
  return s
}

const REFUSED_COOKIE_COOLDOWN_MS = 10 * 60_000

/**
 * 进程内 Bearer 缓存（按站点隔离实例，不跨站点串用）。
 */
export class TokenKeeper {
  constructor(site = SITES.cn, overrides = null, { refusedCooldownMs = REFUSED_COOKIE_COOLDOWN_MS } = {}) {
    this.site = site
    this.overrides = overrides
    this.refusedCooldownMs = refusedCooldownMs
    this.byAccount = new Map()
    this.inflight = new Map()
    /** cookie 字符串 → { until, error }：已明确 401 拒绝的旧 Cookie 冷却期内不再重复轰炸 /api/token */
    this.refusedCookies = new Map()
  }

  async refreshCookie(cookie) {
    const jar = String(cookie ?? "").trim()
    if (!jar) throw new Error(`没有可用的 ${this.site.name} 凭据`)
    const refused = this.refusedCookies.get(jar)
    if (refused && Date.now() < refused.until) throw refused.error
    try {
      const exchanged = await exchangeToken(jar, { site: this.site, overrides: this.overrides })
      this.refusedCookies.delete(jar)
      return exchanged
    } catch (error) {
      if (isAuthFailure(error)) {
        this.refusedCookies.set(jar, { until: Date.now() + this.refusedCooldownMs, error })
      }
      throw error
    }
  }

  async ensureDevice(value) {
    if (value.registeredDeviceId) return
    if (value.registering) return value.registering
    const machine = value.clientMachineId || value.deviceId || deviceIdFor(`${this.site.key}:${value.account || "today"}`)
    value.registering = (async () => {
      try {
        const { id } = await registerDevice({
          site: this.site,
          overrides: this.overrides,
          token: value.token,
          deviceId: machine,
          clientMachineId: machine,
        })
        value.registeredDeviceId = id
        value.deviceId = id
      } catch {
        // 注册失败保留机器 id，轮询仍可兜底
      } finally {
        value.registering = null
      }
    })()
    await value.registering
  }

  async fillConversation(value) {
    const now = Date.now()
    if (value.conversationCheckedAt && now - value.conversationCheckedAt < 600_000) return
    value.conversationCheckedAt = now
    try {
      const cap = await fetchCapabilities({
        site: this.site,
        overrides: this.overrides,
        token: value.token,
        deviceId: value.deviceId,
      })
      if (cap?.mainConversationId) value.mainConversationId = cap.mainConversationId
    } catch {
      // 忽略，主聊可用 isMainChat:true
    }
  }

  async tokenFor(auth) {
    const key = `${this.site.key}\n${String(auth?.uid || auth?.accountId || auth?.refresh || auth?.access || "default")}`
    const hit = this.byAccount.get(key)
    const now = Date.now()
    if (hit && hit.expires - now > 120_000) {
      await this.ensureDevice(hit)
      if (!hit.mainConversationId) await this.fillConversation(hit)
      return hit
    }

    const cookie = auth?.refresh || ""
    if (cookie) {
      const pending = this.inflight.get(key)
      if (pending) return pending
      const run = (async () => {
        try {
          const exchanged = await this.refreshCookie(cookie)
          const value = {
            token: exchanged.token,
            expires: exchanged.expires,
            deviceId: auth?.deviceId || deviceIdFor(`${this.site.key}:${auth?.uid || key}`),
            mainConversationId: auth?.mainConversationId || "",
            account: auth?.uid || "",
          }
          value.clientMachineId = auth?.deviceId || value.deviceId
          this.byAccount.set(key, value)
          await this.ensureDevice(value)
          await this.fillConversation(value)
          return value
        } catch (error) {
          if (hit && hit.token) return hit
          throw error
        } finally {
          if (this.inflight.get(key) === run) this.inflight.delete(key)
        }
      })()
      this.inflight.set(key, run)
      return run
    }

    if (auth?.access && (auth?.expires ?? 0) - now > 120_000) {
      const value = {
        token: auth.access,
        expires: auth.expires ?? now + 300_000,
        deviceId: auth?.deviceId || deviceIdFor(`${this.site.key}:${auth?.uid || key}`),
        mainConversationId: auth?.mainConversationId || "",
        account: auth?.uid || "",
      }
      value.clientMachineId = auth?.deviceId || value.deviceId
      this.byAccount.set(key, value)
      await this.ensureDevice(value)
      await this.fillConversation(value)
      return value
    }

    if (auth?.access) {
      throw Object.assign(new Error(`${this.site.name} 登录已过期，请重新登录（Cookie 方式登录可自动续期）`), {
        signIn: "expired",
      })
    }
    throw new Error(`没有可用的 ${this.site.name} 凭据`)
  }
}
