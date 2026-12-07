// 双端端到端测试：WS 推流、轮询兜底、A→B→A 切档修复、双端并发隔离、会话隔离、图片上传、401 过期

import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, before, test } from "node:test"

import { createTodayPlugin } from "../index.mjs"
import { chatFetch, resetChatState } from "../src/chat.mjs"
import { resetCatalog } from "../src/catalog.mjs"
import { resetRegisteredDevices } from "../src/http.mjs"
import { resetSessions } from "../src/sessions.mjs"
import { SITES } from "../src/sites.mjs"
import { startMockToday } from "./mock-today.mjs"

let cnMock
let globalMock

before(async () => {
  resetCatalog()
  resetChatState()
  resetRegisteredDevices()
  resetSessions()
  cnMock = await startMockToday({ siteKey: "cn", withWebSocket: true, replyText: ["国内", "站回答"] })
  globalMock = await startMockToday({ siteKey: "global", withWebSocket: true, replyText: ["Global ", "Answer"] })
})

after(async () => {
  await cnMock?.close()
  await globalMock?.close()
})

function sseText(raw) {
  const out = []
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) continue
    const payload = line.slice(6).trim()
    if (payload === "[DONE]") continue
    try {
      const piece = JSON.parse(payload)?.choices?.[0]?.delta?.content
      if (typeof piece === "string") out.push(piece)
    } catch {
      // ignore
    }
  }
  return out.join("")
}

test("双端独立 WS 对话：国内站与国际站并发不串台", async () => {
  const cnPlugin = await createTodayPlugin(SITES.cn, {}, { overrides: cnMock.overrides })
  const glPlugin = await createTodayPlugin(SITES.global, {}, { overrides: globalMock.overrides })

  const cnAcct = await (await cnPlugin.auth.methods[2].authorize()).callback("better-auth.session_token=mock_cn_session")
  const glAcct = await (await glPlugin.auth.methods[2].authorize()).callback(
    "__Secure-better-auth.session_token=mock_global_session",
  )

  const cnLoader = await cnPlugin.auth.loader(async () => cnAcct)
  const glLoader = await glPlugin.auth.loader(async () => glAcct)

  const [cnRes, glRes] = await Promise.all([
    cnLoader.fetch(
      new Request("http://local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-today-session": "same-session-id" },
        body: JSON.stringify({ model: "glm-5.4", stream: true, messages: [{ role: "user", content: "hi cn" }] }),
      }),
    ),
    glLoader.fetch(
      new Request("http://local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-today-session": "same-session-id" },
        body: JSON.stringify({ model: "gpt-5.2", stream: true, messages: [{ role: "user", content: "hi global" }] }),
      }),
    ),
  ])

  assert.equal(cnRes.status, 200)
  assert.equal(glRes.status, 200)
  assert.equal(cnRes.headers.get("x-today-site"), "cn")
  assert.equal(glRes.headers.get("x-today-site"), "global")
  assert.equal(sseText(await cnRes.text()), "国内站回答")
  assert.equal(sseText(await glRes.text()), "Global Answer")
  assert.equal(cnMock.state.modes.at(-1), "model.glm-5.4")
  assert.equal(cnMock.state.modeEndpoints.at(-1), "/v1/pricing/model-option")
  assert.equal(globalMock.state.modes.at(-1), "model.gpt-5.2")
  assert.equal(globalMock.state.modeEndpoints.at(-1), "/v1/model-services/selection")
})

test("切档回归：A → B → A 切回 A 时必须再次 PUT（修复旧版永久缓存卡死）", async () => {
  const mock = await startMockToday({ siteKey: "cn", withWebSocket: true, replyText: ["ok"] })
  try {
    const send = (model) =>
      chatFetch({
        site: SITES.cn,
        overrides: mock.overrides,
        input: new Request("http://local/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: model }] }),
        }),
        token: "jwt-switch",
        deviceId: "web_switch",
        accountKey: "acct-switch-aba",
      })

    // 初始服务端 selectedOptionId 为 model.deepseek-v4.1-flash
    // 1) 切到 glm-5.4 → PUT
    await (await send("glm-5.4")).json()
    // 2) 再次 glm-5.4 → 不重复 PUT
    await (await send("glm-5.4")).json()
    // 3) 切回 deepseek-v4.1-flash → 必须 PUT
    await (await send("deepseek-v4.1-flash")).json()
    // 4) 再切回 glm-5.4 → 必须 PUT
    await (await send("glm-5.4")).json()

    assert.deepEqual(mock.state.modes, ["model.glm-5.4", "model.deepseek-v4.1-flash", "model.glm-5.4"])
  } finally {
    await mock.close()
  }
})

test("轮询兜底：ws-ticket 不可用时仍能完成流式输出", async () => {
  const pollMock = await startMockToday({ siteKey: "global", withWebSocket: false, replyText: ["Polled OK"] })
  try {
    const res = await chatFetch({
      site: SITES.global,
      overrides: pollMock.overrides,
      input: new Request("http://local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.2", stream: true, messages: [{ role: "user", content: "poll" }] }),
      }),
      token: "jwt-poll",
      deviceId: "web_poll",
      accountKey: "acct-poll",
    })
    assert.equal(res.status, 200)
    assert.equal(sseText(await res.text()), "Polled OK")
    assert.equal(pollMock.state.wsConnections, 0)
  } finally {
    await pollMock.close()
  }
})

test("401 失效带 x-magpie-sign-in: expired；切档 403 拒绝发消息且不误标过期；中途 error 帧不中断对话", async () => {
  const dead = await startMockToday({ siteKey: "global", failAuth: true })
  try {
    const res = await chatFetch({
      site: SITES.global,
      overrides: dead.overrides,
      input: new Request("http://local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "today", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }),
      token: "dead-token",
      deviceId: "web_dead",
      accountKey: "acct-dead",
    })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  } finally {
    await dead.close()
  }

  // 显式切档被拒（403）→ 必须中止并报 403，不发消息、不静默用错误模型、不误标登录过期
  const refused = await startMockToday({ siteKey: "global", modeForbidden: true })
  try {
    const res = await chatFetch({
      site: SITES.global,
      overrides: refused.overrides,
      input: new Request("http://local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.2", stream: false, messages: [{ role: "user", content: "hi" }] }),
      }),
      token: "jwt-refused",
      deviceId: "web_refused",
      accountKey: "acct-refused",
    })
    assert.equal(res.status, 403)
    assert.equal(res.headers.get("x-magpie-sign-in"), null)
    assert.equal(refused.state.appended.length, 0)
  } finally {
    await refused.close()
  }

  // 中途 WS notice/error 帧不中断对话
  const noisy = await startMockToday({ siteKey: "cn", midStreamErrorFrame: true, replyText: ["稳", "定"] })
  try {
    const res = await chatFetch({
      site: SITES.cn,
      overrides: noisy.overrides,
      input: new Request("http://local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "glm-5.4", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }),
      token: "jwt-noisy",
      deviceId: "web_noisy",
      accountKey: "acct-noisy",
    })
    assert.equal(res.status, 200)
    assert.equal(sseText(await res.text()), "稳定")
  } finally {
    await noisy.close()
  }
})

test("同账号并发请求两个不同模型：持锁覆盖 PUT + POST，杜绝串模", async () => {
  const mock = await startMockToday({
    siteKey: "global",
    withWebSocket: true,
    postDelayMs: 40,
    replyText: ["ok"],
  })
  try {
    const call = (model, text) =>
      chatFetch({
        site: SITES.global,
        overrides: mock.overrides,
        input: "http://local/v1/chat/completions",
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: text }] }),
        },
        token: "jwt-race",
        deviceId: "web_race",
        accountKey: "acct-race",
      })

    const [r1, r2] = await Promise.all([call("gpt-5.2", "for-gpt52"), call("claude-sonnet-4.6", "for-claude")])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.deepEqual(mock.state.postedWithMode, [
      { text: "for-gpt52", mode: "model.gpt-5.2" },
      { text: "for-claude", mode: "model.claude-sonnet-4.6" },
    ])
  } finally {
    await mock.close()
  }
})

test("轮询遇到 401 立刻返回过期错误（不死等超时）；服务端 state=failed 返回错误而非成功", async () => {
  const poll401 = await startMockToday({ siteKey: "global", withWebSocket: false, pollFailStatus: 401 })
  try {
    const started = Date.now()
    const res = await chatFetch({
      site: SITES.global,
      overrides: poll401.overrides,
      input: "http://local/v1/chat/completions",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6-luna", stream: false, messages: [{ role: "user", content: "hi" }] }),
      },
      token: "jwt-poll401",
      deviceId: "web_poll401",
      accountKey: "acct-poll401",
    })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    assert.ok(Date.now() - started < 3000, "401 轮询必须快速失败，不能拖到超时")
  } finally {
    await poll401.close()
  }

  const failedMock = await startMockToday({ siteKey: "global", withWebSocket: false, replyState: "failed" })
  try {
    const res = await chatFetch({
      site: SITES.global,
      overrides: failedMock.overrides,
      input: "http://local/v1/chat/completions",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6-luna", stream: false, messages: [{ role: "user", content: "hi" }] }),
      },
      token: "jwt-failed",
      deviceId: "web_failed",
      accountKey: "acct-failed",
    })
    assert.equal(res.status, 502)
  } finally {
    await failedMock.close()
  }
})

test("字符串 URL + init.signal 中断立即生效", async () => {
  const slow = await startMockToday({ siteKey: "global", withWebSocket: false, postDelayMs: 500 })
  try {
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error("user cancelled")), 50)
    const res = await chatFetch({
      site: SITES.global,
      overrides: slow.overrides,
      input: "http://local/v1/chat/completions",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6-luna", stream: false, messages: [{ role: "user", content: "cancel me" }] }),
        signal: ac.signal,
      },
      token: "jwt-abort",
      deviceId: "web_abort",
      accountKey: "acct-abort",
    })
    assert.ok(res.status >= 400)
  } finally {
    await slow.close()
  }
})

test("会话隔离与图片上传", async () => {
  const mock = await startMockToday({ siteKey: "cn", withWebSocket: true, replyText: ["收到图"] })
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  try {
    const r1 = await chatFetch({
      site: SITES.cn,
      overrides: mock.overrides,
      input: new Request("http://local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-today-session": "sess-img-1" },
        body: JSON.stringify({
          model: "glm-5.4",
          stream: false,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "看图" },
                { type: "image_url", image_url: { url: png } },
              ],
            },
          ],
        }),
      }),
      token: "jwt-img",
      deviceId: "web_img",
      accountKey: "acct-img",
    })
    assert.equal((await r1.json()).choices[0].message.content, "收到图")
    assert.equal(mock.state.tasks, 1)
    assert.equal(mock.state.uploads.length, 1)
    assert.equal(mock.state.appended.at(-1).target.type, "new_task")
    assert.ok(mock.state.appended.at(-1).body.parts.some((p) => p.type === "image"))

    // 同一 session 第二轮复用 task 会话
    const r2 = await chatFetch({
      site: SITES.cn,
      overrides: mock.overrides,
      input: new Request("http://local/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-today-session": "sess-img-1" },
        body: JSON.stringify({ model: "glm-5.4", stream: false, messages: [{ role: "user", content: "第二轮" }] }),
      }),
      token: "jwt-img",
      deviceId: "web_img",
      accountKey: "acct-img",
    })
    assert.equal(r2.status, 200)
    assert.equal(mock.state.tasks, 1)
    assert.equal(mock.state.appended.at(-1).isMainChat, false)
    assert.equal(mock.state.appended.at(-1).conversationId, "conv_task_cn_1")
  } finally {
    await mock.close()
  }
})

test("SSRF 防护：http(s)/127.0.0.1 图片 URL 绝不发起拉取或上传", async () => {
  let honeypotHits = 0
  const honeypot = createServer((_req, res) => {
    honeypotHits += 1
    res.writeHead(200, { "content-type": "image/png", connection: "close" })
    res.end("secret-local-data")
  })
  await new Promise((resolve) => honeypot.listen(0, "127.0.0.1", resolve))
  const { port } = honeypot.address()

  const mock = await startMockToday({ siteKey: "global", withWebSocket: true, replyText: ["ok"] })
  try {
    const res = await chatFetch({
      site: SITES.global,
      overrides: mock.overrides,
      input: "http://local/v1/chat/completions",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-6-luna",
          stream: false,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "check" },
                { type: "image_url", image_url: { url: `http://127.0.0.1:${port}/secret` } },
                { type: "image_url", image_url: { url: "https://example.com/pic.png" } },
              ],
            },
          ],
        }),
      },
      token: "jwt-ssrf",
      deviceId: "web_ssrf",
      accountKey: "acct-ssrf",
    })
    assert.equal(res.status, 200)
    assert.equal(honeypotHits, 0, "绝不能向 127.0.0.1 发起任何拉取请求")
    assert.equal(mock.state.uploads.length, 0, "远程/本地 URL 不得触发上传")
  } finally {
    await mock.close()
    honeypot.closeAllConnections?.()
    await new Promise((resolve) => honeypot.close(resolve))
  }
})
