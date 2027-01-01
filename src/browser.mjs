// Today AI · 浏览器一键登录（Chrome / Edge CDP）
//
// Today 的 better-auth OIDC 不允许自定义 127.0.0.1 回调，且会话 cookie 为 HttpOnly
// （document.cookie 读不到）。因此采用与 magpie-community/plugins（如 agnes）一致的方案：
//   1. 用本机 Chrome / Edge / Chromium / Brave 打开独立临时配置目录的登录窗口（绑定 127.0.0.1 随机调试端口）；
//   2. 用户在官方登录页用任意方式完成登录（国内站手机号，国际站 Google / Apple / 邮箱）；
//   3. 通过 CDP Storage.getCookies 轮询获取目标站点的会话 cookie（含 HttpOnly / __Secure- 前缀）；
//   4. 调 resolveCredential 校验换票成功后自动关闭浏览器并清理临时目录。

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { resolveCredential } from "./auth.mjs"
import { resolveSite, SITES } from "./sites.mjs"

const LOGIN_TIMEOUT_MS = 5 * 60_000
const POLL_MS = 800
const CDP_CALL_TIMEOUT_MS = 3_000

const activeBrowsers = new Set()

function cleanupAllBrowsers() {
  for (const child of activeBrowsers) {
    try {
      child.kill()
    } catch {
      // ignore
    }
  }
  activeBrowsers.clear()
}

if (typeof process !== "undefined" && typeof process.once === "function") {
  process.once("exit", cleanupAllBrowsers)
}

/** 查找本机 Chromium 系浏览器（支持环境变量 TODAY_BROWSER 指定） */
export function findBrowser(platform = process.platform, env = process.env, exists = existsSync) {
  if (env.TODAY_BROWSER && exists(env.TODAY_BROWSER)) return env.TODAY_BROWSER
  const home = env.HOME || env.USERPROFILE || ""
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : platform === "win32"
        ? [
            join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
            join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
            join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env.LOCALAPPDATA || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env.PROGRAMFILES || "", "BraveSoftware/Brave-Browser/Application/brave.exe"),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/microsoft-edge",
            "/usr/bin/brave-browser",
          ]
  return candidates.find((p) => p && exists(p)) ?? ""
}

export function browserArgs(profileDir, port, url) {
  return [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    "--new-window",
    url,
  ]
}

/** 仅接受归属于目标站点的 cookie（防止跨站泄漏） */
export function domainMatchesSite(cookieDomain, siteHost) {
  const d = String(cookieDomain ?? "").trim().toLowerCase().replace(/^\./, "")
  const host = String(siteHost ?? "").trim().toLowerCase().replace(/^\./, "")
  if (!d || !host) return false
  return d === host || d.endsWith(`.${host}`)
}

/** 从 CDP 返回的 cookies 数组提取目标站点的 better-auth 会话 Cookie 头 */
export function extractSessionCookieFromCdp(cookies, siteHost) {
  if (!Array.isArray(cookies)) return ""
  const matched = new Map()
  let hasSessionToken = false
  for (const c of cookies) {
    if (!c || typeof c.name !== "string" || typeof c.value !== "string" || !c.value) continue
    if (!domainMatchesSite(c.domain, siteHost)) continue
    if (/^(__Secure-)?better-auth\.session_token$/i.test(c.name)) {
      hasSessionToken = true
      matched.set(c.name, c.value)
    } else if (/^(__Secure-)?better-auth\./i.test(c.name)) {
      matched.set(c.name, c.value)
    }
  }
  if (!hasSessionToken) return ""
  return [...matched.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function readBrowserWsUrl(port, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1200),
    })
    if (!res.ok) return ""
    const data = await res.json()
    return typeof data?.webSocketDebuggerUrl === "string" ? data.webSocketDebuggerUrl : ""
  } catch {
    return ""
  }
}

export function cdpCall(wsUrl, method, params = {}, { timeoutMs = CDP_CALL_TIMEOUT_MS, WebSocketImpl = globalThis.WebSocket } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocketImpl !== "function") {
      reject(new Error("当前运行时不支持 WebSocket，无法连接浏览器调试端口"))
      return
    }
    let ws
    try {
      ws = new WebSocketImpl(wsUrl)
    } catch (error) {
      reject(error)
      return
    }
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {
        // ignore
      }
      reject(new Error("CDP 调用超时"))
    }, timeoutMs)
    timer.unref?.()

    ws.addEventListener("open", () => {
      try {
        ws.send(JSON.stringify({ id: 1, method, params }))
      } catch (error) {
        clearTimeout(timer)
        reject(error)
      }
    })
    ws.addEventListener("error", () => {
      clearTimeout(timer)
      reject(new Error("CDP 连接失败"))
    })
    ws.addEventListener("message", (event) => {
      let msg
      try {
        msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data))
      } catch {
        return
      }
      if (msg.id !== 1) return
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        // ignore
      }
      if (msg.error) {
        reject(new Error(msg.error.message || "CDP 调用失败"))
        return
      }
      resolve(msg.result ?? {})
    })
  })
}

export async function readCookiesViaCdp(port, { fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket } = {}) {
  const wsUrl = await readBrowserWsUrl(port, fetchImpl)
  if (!wsUrl) return null
  const result = await cdpCall(wsUrl, "Storage.getCookies", {}, { WebSocketImpl })
  return Array.isArray(result?.cookies) ? result.cookies : []
}

function waitForExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    timer.unref?.()
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", done)
      resolve()
    }
    signal?.addEventListener?.("abort", done, { once: true })
  })
}

/** 解析单个 Set-Cookie 头为 CDP Storage.setCookies 参数对象 */
export function parseSetCookieForCdp(raw, fallbackHost = "") {
  if (typeof raw !== "string" || !raw.trim()) return null
  const parts = raw.split(";").map((p) => p.trim()).filter(Boolean)
  if (parts.length === 0) return null
  const eq = parts[0].indexOf("=")
  if (eq <= 0) return null
  const name = parts[0].slice(0, eq).trim()
  const value = parts[0].slice(eq + 1).trim()
  if (!name) return null
  const cookie = { name, value, path: "/" }
  let hasDomain = false
  for (const attr of parts.slice(1)) {
    const i = attr.indexOf("=")
    const k = (i >= 0 ? attr.slice(0, i) : attr).trim().toLowerCase()
    const v = i >= 0 ? attr.slice(i + 1).trim() : ""
    if (k === "domain" && v) {
      cookie.domain = v
      hasDomain = true
    } else if (k === "path" && v) {
      cookie.path = v
    } else if (k === "secure") {
      cookie.secure = true
    } else if (k === "httponly") {
      cookie.httpOnly = true
    } else if (k === "samesite" && v) {
      const s = v.toLowerCase()
      if (s === "lax") cookie.sameSite = "Lax"
      else if (s === "strict") cookie.sameSite = "Strict"
      else if (s === "none") cookie.sameSite = "None"
    } else if (k === "max-age" && v) {
      const sec = Number(v)
      if (Number.isFinite(sec) && sec > 0) cookie.expires = Math.floor(Date.now() / 1000) + sec
    }
  }
  if (!hasDomain && fallbackHost) cookie.domain = fallbackHost
  return cookie
}

/**
 * 国际站 today.ai/login 新版网页把 Google 登录按钮绑定到了桌面壳 window.WebExtendedAPI，
 * 纯浏览器直接点会报「该功能当前不可用」。改为直接调用 auth.today.ai/api/auth/sign-in/social
 * 拿到 OAuth 跳转地址和 PKCE state cookie，种进隔离浏览器后直接打开 Google 授权页。
 */
export async function startSocialOAuth({
  site = SITES.global,
  overrides,
  provider = "google",
  fetchImpl = fetch,
  signal,
} = {}) {
  const s = resolveSite(site, overrides)
  const response = await fetchImpl(`${s.authBase}/api/auth/sign-in/social`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: s.webBase,
      referer: `${s.webBase}/login`,
    },
    body: JSON.stringify({ provider, callbackURL: s.webBase }),
    signal,
  })
  if (!response.ok) throw new Error(`拉起 ${provider} 登录失败：HTTP ${response.status}`)
  const payload = await response.json().catch(() => null)
  const url = typeof payload?.url === "string" ? payload.url : ""
  if (!url) throw new Error(`${provider} 登录响应缺少授权地址`)
  const rawCookies =
    typeof response.headers?.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : response.headers?.get?.("set-cookie")
        ? [response.headers.get("set-cookie")]
        : []
  const cookies = rawCookies.map((raw) => parseSetCookieForCdp(raw, `.${s.host}`)).filter(Boolean)
  return { url, cookies }
}

async function waitForCdpReady(port, { timeoutMs = 10_000, fetchImpl = fetch } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const wsUrl = await readBrowserWsUrl(port, fetchImpl)
    if (wsUrl) return wsUrl
    await sleep(250)
  }
  return ""
}

async function seedCookiesAndNavigate(port, { cookies, url, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket }) {
  const browserWs = await waitForCdpReady(port, { fetchImpl })
  if (!browserWs) return false
  if (Array.isArray(cookies) && cookies.length > 0) {
    await cdpCall(browserWs, "Storage.setCookies", { cookies }, { WebSocketImpl })
  }
  const listRes = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
  if (!listRes.ok) return false
  const targets = await listRes.json()
  const page = Array.isArray(targets) ? targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) : null
  if (!page) return false
  await cdpCall(page.webSocketDebuggerUrl, "Page.navigate", { url }, { WebSocketImpl })
  return true
}

/**
 * 打开独立 Chrome / Edge 窗口并轮询登录态，直到拿到目标站点会话 Cookie 并换票成功。
 */
export async function launchBrowserSession(
  site = SITES.cn,
  {
    overrides,
    spawnImpl = spawn,
    findBrowserImpl = findBrowser,
    fetchImpl = fetch,
    WebSocketImpl = globalThis.WebSocket,
    socialProvider = "",
    env = process.env,
  } = {},
) {
  const s = resolveSite(site, overrides)
  const browser = findBrowserImpl()
  if (!browser) {
    throw new Error("未找到 Chrome / Edge / Chromium 浏览器；可设置环境变量 TODAY_BROWSER，或改用验证码 / 粘贴 Cookie 登录")
  }
  const port = await freePort()
  const customProfileRoot = String(env?.TODAY_BROWSER_PROFILE ?? "").trim()
  const ephemeral = !customProfileRoot
  const profileDir = ephemeral ? mkdtempSync(join(tmpdir(), `magpie-today-${s.key}-`)) : join(customProfileRoot, s.key)
  if (!ephemeral) mkdirSync(profileDir, { recursive: true })

  let oauth = null
  const provider = socialProvider || (s.key === "global" ? "google" : "")
  if (provider) {
    try {
      oauth = await startSocialOAuth({ site: s, overrides, provider, fetchImpl })
    } catch {
      oauth = null
    }
  }

  const loginUrl = oauth ? oauth.url : `${s.webBase}/login`
  const initialUrl = oauth ? "about:blank" : loginUrl
  const child = spawnImpl(browser, browserArgs(profileDir, port, initialUrl), {
    stdio: "ignore",
    detached: false,
  })
  activeBrowsers.add(child)

  let exited = false
  let spawnError = ""
  child.once("error", (err) => {
    spawnError = String(err?.message ?? err)
    exited = true
  })
  child.once("exit", () => {
    exited = true
    activeBrowsers.delete(child)
  })

  let closed = false
  async function close() {
    if (closed) return
    closed = true
    activeBrowsers.delete(child)
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM")
      } catch {
        // ignore
      }
      await waitForExit(child, 2000)
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore
      }
      await waitForExit(child, 1000)
    }
    if (ephemeral) {
      try {
        rmSync(profileDir, { recursive: true, force: true })
      } catch {
        // Windows 上浏览器进程刚退时文件句柄可能延迟释放，忽略清理失败
      }
    }
  }

  if (oauth) {
    const ok = await seedCookiesAndNavigate(port, {
      cookies: oauth.cookies,
      url: oauth.url,
      fetchImpl,
      WebSocketImpl,
    }).catch(() => false)
    if (!ok) {
      await seedCookiesAndNavigate(port, { cookies: [], url: `${s.webBase}/login`, fetchImpl, WebSocketImpl }).catch(
        () => {},
      )
    }
  }

  return {
    site: s,
    port,
    loginUrl,
    isActive: () => !closed && !exited,
    getSpawnError: () => spawnError,
    close,
  }
}

/**
 * 轮询 CDP 直到拿到有效会话 Cookie 并完成 resolveCredential。
 */
export async function waitForBrowserLogin({
  site = SITES.cn,
  overrides,
  port,
  isActive = () => true,
  getSpawnError = () => "",
  timeoutMs = LOGIN_TIMEOUT_MS,
  pollMs = POLL_MS,
  retryCooldownMs = 3_000,
  signal,
  log = () => {},
  fetchImpl = fetch,
  WebSocketImpl = globalThis.WebSocket,
  resolveCredentialImpl = resolveCredential,
}) {
  const s = resolveSite(site, overrides)
  const deadline = Date.now() + timeoutMs
  let lastFailedCookie = ""
  let lastFailedAt = 0
  let lastResolveError = ""
  let lastCookieNamesSig = ""

  while (Date.now() < deadline && isActive()) {
    if (signal?.aborted) {
      throw new Error("浏览器登录已取消")
    }
    try {
      const cookies = await readCookiesViaCdp(port, { fetchImpl, WebSocketImpl })
      if (Array.isArray(cookies)) {
        const siteCookieNames = cookies
          .filter((c) => c && domainMatchesSite(c.domain, s.host))
          .map((c) => `${c.domain}:${c.name}`)
          .sort()
          .join(",")
        if (siteCookieNames && siteCookieNames !== lastCookieNamesSig) {
          lastCookieNamesSig = siteCookieNames
          log(`浏览器检测到 ${s.host} Cookie 名称：${siteCookieNames}`, "debug")
        }
      }
      const cookieHeader = extractSessionCookieFromCdp(cookies, s.host)
      const cooledDown = cookieHeader !== lastFailedCookie || Date.now() - lastFailedAt >= retryCooldownMs
      if (cookieHeader && cooledDown) {
        try {
          return await resolveCredentialImpl(cookieHeader, { site: s, overrides, signal })
        } catch (error) {
          // 登录跳转中途或短暂网络抖动可能失败，冷却后自动重试而不永久拉黑该 cookie
          lastFailedCookie = cookieHeader
          lastFailedAt = Date.now()
          lastResolveError = String(error?.message ?? error)
          log(`浏览器换票重试中：${lastResolveError}`, "warning")
        }
      }
    } catch {
      // CDP 尚未就绪或页面跳转中，继续轮询
    }
    await sleep(pollMs, signal)
  }

  const spawnErr = getSpawnError()
  if (spawnErr) throw new Error(`浏览器启动失败：${spawnErr}`)
  if (signal?.aborted) throw new Error("浏览器登录已取消")
  if (!isActive()) throw new Error("浏览器窗口在登录完成前已关闭")
  const detail = lastResolveError ? `（最后一次换票失败：${lastResolveError}）` : ""
  throw new Error(`浏览器登录超时（5 分钟内未检测到登录会话）${detail}`)
}
