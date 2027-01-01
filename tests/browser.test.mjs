// 浏览器一键登录（CDP）离线测试：域名匹配、HttpOnly Cookie 提取、假 CDP WebSocket 端到端轮询

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import { test } from "node:test"

import { createTodayPlugin } from "../index.mjs"
import {
  browserArgs,
  domainMatchesSite,
  extractSessionCookieFromCdp,
  findBrowser,
  parseSetCookieForCdp,
  readCookiesViaCdp,
  startSocialOAuth,
  waitForBrowserLogin,
} from "../src/browser.mjs"
import { SITES } from "../src/sites.mjs"
import { startMockToday } from "./mock-today.mjs"

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

async function startFakeCdp(cookieRounds) {
  let calls = 0
  const sockets = new Set()
  const server = createServer((req, res) => {
    if (req.url === "/json/version") {
      const { port } = server.address()
      res.writeHead(200, { "content-type": "application/json", connection: "close" })
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }))
      return
    }
    res.writeHead(404, { connection: "close" })
    res.end()
  })

  server.on("upgrade", (req, socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    const key = req.headers["sec-websocket-key"]
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64")
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket.on("data", (chunk) => {
      if (chunk.length < 2) return
      const opcode = chunk[0] & 0x0f
      if (opcode !== 0x01) return
      const masked = (chunk[1] & 0x80) !== 0
      let len = chunk[1] & 0x7f
      let offset = 2
      if (len === 126) {
        len = chunk.readUInt16BE(2)
        offset = 4
      }
      const data = chunk.subarray(offset + (masked ? 4 : 0), offset + (masked ? 4 : 0) + len)
      const out = Buffer.alloc(len)
      if (masked) {
        const mask = chunk.subarray(offset, offset + 4)
        for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i % 4]
      } else {
        data.copy(out)
      }
      const msg = JSON.parse(out.toString("utf8"))
      if (msg.method === "Storage.getCookies") {
        const idx = Math.min(calls, cookieRounds.length - 1)
        calls += 1
        const reply = Buffer.from(JSON.stringify({ id: msg.id, result: { cookies: cookieRounds[idx] } }), "utf8")
        const header =
          reply.length < 126
            ? Buffer.from([0x81, reply.length])
            : (() => {
                const b = Buffer.alloc(4)
                b[0] = 0x81
                b[1] = 126
                b.writeUInt16BE(reply.length, 2)
                return b
              })()
        socket.write(Buffer.concat([header, reply]))
      }
    })
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  return {
    port,
    getCalls: () => calls,
    close: () => {
      for (const s of sockets) s.destroy()
      server.closeAllConnections?.()
      return new Promise((resolve) => server.close(resolve))
    },
  }
}

test("domainMatchesSite 严格隔离国内站与国际站域名，防止跨站读取 Cookie", () => {
  assert.equal(domainMatchesSite(".today.ai", "today.ai"), true)
  assert.equal(domainMatchesSite("auth.today.ai", "today.ai"), true)
  assert.equal(domainMatchesSite("today.ai", "today.ai"), true)
  assert.equal(domainMatchesSite("evil-today.ai", "today.ai"), false)
  assert.equal(domainMatchesSite(".todayai.cn", "today.ai"), false)
  assert.equal(domainMatchesSite(".todayai.cn", "todayai.cn"), true)
  assert.equal(domainMatchesSite("auth.todayai.cn", "todayai.cn"), true)
})

test("extractSessionCookieFromCdp 提取 HttpOnly 与 __Secure- 会话 Cookie，忽略其他站", () => {
  const cookies = [
    { name: "better-auth.session_token", value: "cn_tok", domain: ".todayai.cn", httpOnly: true },
    { name: "__Secure-better-auth.session_token", value: "global_tok", domain: ".today.ai", httpOnly: true, secure: true },
    { name: "other", value: "123", domain: ".today.ai" },
  ]
  assert.equal(extractSessionCookieFromCdp(cookies, "today.ai"), "__Secure-better-auth.session_token=global_tok")
  assert.equal(extractSessionCookieFromCdp(cookies, "todayai.cn"), "better-auth.session_token=cn_tok")
  assert.equal(extractSessionCookieFromCdp([{ name: "other", value: "1", domain: ".today.ai" }], "today.ai"), "")
})

test("findBrowser 与 browserArgs 构造安全参数（无 --enable-automation）", () => {
  const found = findBrowser("win32", { TODAY_BROWSER: "/custom/chrome.exe" }, (p) => p === "/custom/chrome.exe")
  assert.equal(found, "/custom/chrome.exe")
  const args = browserArgs("/tmp/prof", 9222, "https://today.ai/login")
  assert.ok(args.includes("--remote-debugging-port=9222"))
  assert.ok(args.includes("--remote-debugging-address=127.0.0.1"))
  assert.equal(args.includes("--enable-automation"), false)
})

test("假 CDP 端到端：国际站轮询两轮拿到 HttpOnly Cookie 并完成换票", async () => {
  const mockToday = await startMockToday({ siteKey: "global", withWebSocket: true })
  const cdp = await startFakeCdp([
    [], // 第 1 轮尚未登录
    [{ name: "__Secure-better-auth.session_token", value: "mock_global_session", domain: ".today.ai", httpOnly: true }],
  ])
  try {
    const firstCookies = await readCookiesViaCdp(cdp.port)
    assert.deepEqual(firstCookies, [])

    const account = await waitForBrowserLogin({
      site: SITES.global,
      overrides: mockToday.overrides,
      port: cdp.port,
      pollMs: 20,
      timeoutMs: 3000,
    })
    assert.equal(account.access, "mock-jwt-global")
    assert.equal(account.refresh, "__Secure-better-auth.session_token=mock_global_session")
    assert.equal(account.accountId, "global@today.ai")
    assert.equal(account.uid, "user_global")
  } finally {
    await cdp.close()
    await mockToday.close()
  }
})

test("插件浏览器登录方法：authorize 立刻返回，callback 完成后自动关闭浏览器", async () => {
  const mockToday = await startMockToday({ siteKey: "cn", withWebSocket: true })
  const cdp = await startFakeCdp([
    [{ name: "better-auth.session_token", value: "mock_cn_session", domain: ".todayai.cn", httpOnly: true }],
  ])
  let closed = false
  try {
    const plugin = await createTodayPlugin(
      SITES.cn,
      { client: { app: { log() {} } } },
      {
        overrides: mockToday.overrides,
        browserDeps: {
          launchBrowserSession: async () => ({
            port: cdp.port,
            isActive: () => !closed,
            getSpawnError: () => "",
            close: async () => {
              closed = true
            },
          }),
        },
      },
    )
    const flow = await plugin.auth.methods[0].authorize()
    assert.equal(flow.url, "")
    assert.equal(flow.method, "auto")
    const result = await flow.callback()
    assert.equal(result.type, "success", result.error)
    assert.equal(result.access, "mock-jwt-cn")
    assert.equal(closed, true, "登录结束后必须自动关闭浏览器")
  } finally {
    await cdp.close()
    await mockToday.close()
  }
})

test("浏览器窗口被提前关闭时，返回明确错误而不是死等", async () => {
  await assert.rejects(
    () =>
      waitForBrowserLogin({
        site: SITES.global,
        port: 1,
        isActive: () => false,
        pollMs: 10,
        timeoutMs: 500,
      }),
    /浏览器窗口在登录完成前已关闭/,
  )
})

test("浏览器登录首次换票遇短暂失败后，冷却后会自动重试同一 Cookie 并成功", async () => {
  const cdp = await startFakeCdp([
    [{ name: "__Secure-better-auth.session_token", value: "global_retry_tok", domain: ".today.ai" }],
  ])
  let attempts = 0
  try {
    const account = await waitForBrowserLogin({
      site: SITES.global,
      port: cdp.port,
      pollMs: 15,
      retryCooldownMs: 30,
      timeoutMs: 2_000,
      resolveCredentialImpl: async (cookieHeader) => {
        attempts += 1
        if (attempts === 1) throw new Error("read ECONNRESET")
        assert.match(cookieHeader, /__Secure-better-auth\.session_token=global_retry_tok/)
        return { accountId: "global@today.ai", access: "mock-jwt-global", refresh: cookieHeader }
      },
    })
    assert.equal(attempts, 2)
    assert.equal(account.accountId, "global@today.ai")
  } finally {
    await cdp.close()
  }
})

test("parseSetCookieForCdp 正确解析 Set-Cookie，startSocialOAuth 提取 Google OAuth 链接与 state cookie", async () => {
  const c = parseSetCookieForCdp(
    "__Secure-better-auth.state=abc.def; Max-Age=300; Domain=.today.ai; Path=/; HttpOnly; Secure; SameSite=Lax",
  )
  assert.equal(c.name, "__Secure-better-auth.state")
  assert.equal(c.value, "abc.def")
  assert.equal(c.domain, ".today.ai")
  assert.equal(c.httpOnly, true)
  assert.equal(c.secure, true)
  assert.equal(c.sameSite, "Lax")
  assert.ok(c.expires > Math.floor(Date.now() / 1000))

  const oauth = await startSocialOAuth({
    site: SITES.global,
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://auth.today.ai/api/auth/sign-in/social")
      assert.equal(init.method, "POST")
      assert.deepEqual(JSON.parse(init.body), { provider: "google", callbackURL: "https://today.ai" })
      return new Response(JSON.stringify({ url: "https://accounts.google.com/o/oauth2/v2/auth?state=xyz" }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "__Secure-better-auth.state=xyz; Max-Age=300; Domain=.today.ai; Path=/; HttpOnly; Secure; SameSite=Lax",
        },
      })
    },
  })
  assert.equal(oauth.url, "https://accounts.google.com/o/oauth2/v2/auth?state=xyz")
  assert.equal(oauth.cookies.length, 1)
  assert.equal(oauth.cookies[0].name, "__Secure-better-auth.state")
})
