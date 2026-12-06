// 契约测试：验证 OpenCode 1.x / 2.x 导出形状、双端 config/auth/usage/models/chat.headers 钩子

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, before, test } from "node:test"

import { createTodayPlugin } from "../index.mjs"
import { SITES } from "../src/sites.mjs"
import { resetCatalog } from "../src/catalog.mjs"
import { resetChatState } from "../src/chat.mjs"
import { resetRegisteredDevices } from "../src/http.mjs"
import { resetSessions } from "../src/sessions.mjs"
import { startMockToday } from "./mock-today.mjs"

const TEST_PHONE = "13800000000"
const TEST_EMAIL = "user@example.com"

let cnMock
let globalMock
let cnPlugin
let globalPlugin

before(async () => {
  resetCatalog()
  resetChatState()
  resetRegisteredDevices()
  resetSessions()
  cnMock = await startMockToday({ siteKey: "cn", withWebSocket: true, replyText: ["国内", "站回复"] })
  globalMock = await startMockToday({ siteKey: "global", withWebSocket: true, replyText: ["Global ", "Reply"] })
  cnPlugin = await createTodayPlugin(SITES.cn, { client: { app: { log() {} } } }, { overrides: cnMock.overrides })
  globalPlugin = await createTodayPlugin(
    SITES.global,
    { client: { app: { log() {} } } },
    { overrides: globalMock.overrides },
  )
})

after(async () => {
  await cnMock?.close()
  await globalMock?.close()
})

test("OpenCode 1.x 入口（opencode.mjs）仅导出插件函数，不含非函数对象", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.main, "./opencode.mjs")
  assert.equal(pkg.exports["."], "./opencode2.mjs")

  const mod = await import("../opencode.mjs")
  const entries = Object.entries(mod)
  assert.deepEqual(
    entries.map(([k]) => k).sort(),
    ["TodayGlobalPlugin", "TodayPlugin"],
  )
  for (const [k, v] of entries) {
    assert.equal(typeof v, "function", `${k} 必须是插件工厂函数`)
  }
})

test("OpenCode 2.x 入口（opencode2.mjs）导出 default { id, setup }", async () => {
  const mod = await import("../opencode2.mjs")
  assert.equal(typeof mod.default, "object")
  assert.equal(mod.default.id, "magpie-plugin-today")
  assert.equal(typeof mod.default.setup, "function")
})

test("双端 config 各自声明 today 与 today-global，不互相覆盖", async () => {
  const cfg = {}
  await cnPlugin.config(cfg)
  await globalPlugin.config(cfg)
  assert.equal(cfg.provider.today.name, "Today AI")
  assert.equal(cfg.provider["today-global"].name, "Today AI Global")
  assert.equal(cfg.provider.today.npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider["today-global"].npm, "@ai-sdk/openai-compatible")
  assert.ok(cfg.provider.today.models.today)
  assert.ok(cfg.provider["today-global"].models.today)
})

test("国内站登录方式：浏览器一键登录 + 手机号验证码 + Cookie/Bearer（均不弹默认浏览器重复开页）", async () => {
  assert.equal(cnPlugin.auth.methods.length, 3)
  assert.match(cnPlugin.auth.methods[0].label, /浏览器/)
  assert.ok(cnPlugin.auth.methods[1].prompts.some((p) => p.key === "phone"))

  const phoneFlow = await cnPlugin.auth.methods[1].authorize({ phone: TEST_PHONE })
  assert.equal(phoneFlow.url, "")
  assert.match(phoneFlow.instructions, /\+8613800000000/)
  const ok = await phoneFlow.callback("123456")
  assert.equal(ok.type, "success", ok.error)
  assert.equal(ok.access, "mock-jwt-cn")
  assert.match(ok.refresh, /better-auth\.session_token=mock_cn_session/)
  assert.equal(ok.site, "cn")

  const bad = await phoneFlow.callback("000000")
  assert.equal(bad.type, "failed")
  assert.match(bad.error, /INVALID_OTP/)
})

test("国际站登录方式：浏览器一键登录 + 邮箱验证码（otp 字段）+ Cookie/Bearer（支持 __Secure- 前缀）", async () => {
  assert.equal(globalPlugin.auth.methods.length, 3)
  assert.match(globalPlugin.auth.methods[0].label, /浏览器/)
  assert.ok(globalPlugin.auth.methods[1].prompts.some((p) => p.key === "email"))

  const emailFlow = await globalPlugin.auth.methods[1].authorize({ email: TEST_EMAIL })
  assert.equal(emailFlow.url, "")
  assert.match(emailFlow.instructions, /user@example\.com/)
  assert.deepEqual(globalMock.state.sentEmailOtps, [TEST_EMAIL])

  const ok = await emailFlow.callback("123456")
  assert.equal(ok.type, "success", ok.error)
  assert.equal(ok.access, "mock-jwt-global")
  assert.match(ok.refresh, /__Secure-better-auth\.session_token=mock_global_session/)
  assert.equal(ok.uid, "user_global")
  assert.equal(ok.accountId, "global@today.ai")
  assert.equal(ok.site, "global")

  const bad = await emailFlow.callback("000000")
  assert.equal(bad.type, "failed")
  assert.match(bad.error, /INVALID_OTP/)
})

test("双端 refresh 合并语义（只返回 access / expires）", async () => {
  const cnFlow = await cnPlugin.auth.methods[2].authorize()
  const cnAccount = await cnFlow.callback("better-auth.session_token=mock_cn_session")
  const cnRenewed = await cnPlugin.auth.refresh(cnAccount)
  assert.equal(cnRenewed.access, "mock-jwt-cn")
  assert.equal(cnRenewed.refresh, undefined)

  const glFlow = await globalPlugin.auth.methods[2].authorize()
  const glAccount = await glFlow.callback("__Secure-better-auth.session_token=mock_global_session")
  const glRenewed = await globalPlugin.auth.refresh(glAccount)
  assert.equal(glRenewed.access, "mock-jwt-global")
  assert.equal(glRenewed.refresh, undefined)
})

test("双端 provider.models 与 auth.usage 各自返回对应站点数据", async () => {
  const cnAccount = await (await cnPlugin.auth.methods[2].authorize()).callback("better-auth.session_token=mock_cn_session")
  const glAccount = await (await globalPlugin.auth.methods[2].authorize()).callback(
    "__Secure-better-auth.session_token=mock_global_session",
  )

  const cnModels = await cnPlugin.provider.models({ models: {} }, { auth: cnAccount })
  const glModels = await globalPlugin.provider.models({ models: {} }, { auth: glAccount })
  assert.deepEqual(Object.keys(cnModels).sort(), ["deepseek-v4.1-flash", "glm-5.4"])
  assert.deepEqual(Object.keys(glModels).sort(), [
    "claude-opus-4.6",
    "claude-sonnet-4.6",
    "deepseek-v4.1",
    "gemini-3-flash",
    "gemini-3-pro",
    "gpt-5.2",
    "gpt-6-luna",
    "kimi-k3.1",
  ])
  assert.equal(glModels["gpt-6-luna"].name, "GPT-6 Luna（1×）")

  const cnUsage = await cnPlugin.auth.usage(async () => cnAccount)
  const glUsage = await globalPlugin.auth.usage(async () => glAccount)
  assert.equal(cnUsage.plan, "Pro")
  assert.equal(cnUsage.windows[0].used, 26)
  assert.equal(glUsage.plan, "Pro Global")
  assert.equal(glUsage.windows[0].used, 12)
  assert.equal(glUsage.resets.count, 2)
})

test("chat.headers 按 provider 严格隔离，不串头", async () => {
  const cnOut = { headers: {} }
  await cnPlugin["chat.headers"]({ sessionID: "s-1", model: { providerID: "today" } }, cnOut)
  assert.equal(cnOut.headers["x-today-session"], "s-1")

  const cnOther = { headers: {} }
  await cnPlugin["chat.headers"]({ sessionID: "s-1", model: { providerID: "today-global" } }, cnOther)
  assert.deepEqual(cnOther.headers, {})

  const glOut = { headers: {} }
  await globalPlugin["chat.headers"]({ sessionID: "s-2", model: { providerID: "today-global" } }, glOut)
  assert.equal(glOut.headers["x-today-session"], "s-2")
})
