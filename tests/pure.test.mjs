import assert from "node:assert/strict"
import { test } from "node:test"

import {
  attachmentsOf,
  bodyForPrompt,
  completionFrame,
  cookieFromSetCookies,
  deltaOf,
  deviceIdFor,
  escapedBytes,
  estimateTokens,
  isMessageDone,
  isReplyTo,
  jwtExpiryMs,
  normalizeCookieInput,
  promptFromMessages,
  staticModels,
  systemPromptFromMessages,
  textOfMessage,
  truncate,
} from "../src/pure.mjs"
import { CLIENT_CAPABILITIES, MODEL_SERVICES_CAPABILITIES, resolveSite, SITES } from "../src/sites.mjs"
import { optionsFromModelServices, optionsFromStatus } from "../src/catalog.mjs"

test("双端静态兜底模型：国内站与国际站指向各自 apiBase，默认支持图片输入", () => {
  const cn = staticModels(SITES.cn)
  const global = staticModels(SITES.global)
  assert.deepEqual(Object.keys(cn), ["today"])
  assert.deepEqual(Object.keys(global), ["today"])
  assert.equal(cn.today.api.url, "https://api.todayai.cn")
  assert.equal(global.today.api.url, "https://api.today.ai")
  assert.equal(cn.today.capabilities.toolcall, true)
  assert.equal(cn.today.capabilities.input.image, true)
  assert.equal(global.today.capabilities.attachment, true)

  const noImg = staticModels(SITES.cn, { attachments: false, tools: false })
  assert.equal(noImg.today.capabilities.toolcall, false)
  assert.equal(noImg.today.capabilities.input.image, false)
  assert.deepEqual(noImg.today.modalities.input, ["text"])
})

test("站点解析：国际站 /api/token 优先走 authBase，国内站优先走 webBase", () => {
  const cn = resolveSite(SITES.cn)
  const global = resolveSite(SITES.global)
  assert.deepEqual(cn.tokenUrls, ["https://todayai.cn/api/token", "https://auth.todayai.cn/api/token"])
  assert.deepEqual(global.tokenUrls, ["https://auth.today.ai/api/token", "https://today.ai/api/token"])
})

test("快照差分：前缀不变只补尾巴，变短不重发", () => {
  assert.deepEqual(deltaOf("", "你好"), { text: "你好", total: "你好" })
  assert.deepEqual(deltaOf("你好", "你好，世界"), { text: "，世界", total: "你好，世界" })
  assert.deepEqual(deltaOf("你好，世界", "你好"), { text: "", total: "你好，世界" })
  assert.deepEqual(deltaOf("abc", "abd"), { text: "", total: "abc" })
  assert.deepEqual(deltaOf("abc", "abdef"), { text: "ef", total: "abdef" })
})

test("canonical parts 文本提取：分段拼接且过滤 thinking 与 card", () => {
  const msg = {
    body: {
      parts: [
        { messageType: "turn", content: { text: ["思", "考"], presentation: "thinking" } },
        { messageType: "turn", content: { text: "你好", presentation: "bubble" } },
        { messageType: "turn", content: { text: ["世界"] } },
        { messageType: "card", content: { text: "忽略" } },
      ],
    },
  }
  assert.deepEqual(textOfMessage(msg), { answer: "你好世界", thinking: "思考" })
})

test("回复归属与完成判定", () => {
  assert.equal(isReplyTo({ role: "assistant", originClientMessageId: "m1" }, "m1"), true)
  assert.equal(isReplyTo({ role: "assistant", originClientMessageIds: ["m0", "m1"] }, "m1"), true)
  assert.equal(isReplyTo({ role: "user", originClientMessageId: "m1" }, "m1"), false)
  assert.equal(isMessageDone({ isFinal: true }), true)
  assert.equal(isMessageDone({ state: "completed" }), true)
  assert.equal(isMessageDone({ state: "interrupted" }), true)
  assert.equal(isMessageDone({ state: "in_progress" }), false)
})

test("OpenAI messages 提取最后一条 user 文本与图片附件（仅接受 data:image/*，拒绝 http/内网/非图片）", () => {
  const messages = [
    { role: "system", content: "sys" },
    { role: "user", content: "first" },
    {
      role: "user",
      content: [
        { type: "text", text: "看图" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        { type: "image_url", image_url: { url: "https://example.com/a.jpg" } },
        { type: "image_url", image_url: { url: "http://127.0.0.1:3425/secret" } },
        { type: "image_url", image_url: { url: "data:text/plain;base64,aGVsbG8=" } },
      ],
    },
  ]
  assert.equal(promptFromMessages(messages), "看图")
  assert.equal(promptFromMessages(messages, { includeSystem: true }), "sys\n\n看图")
  assert.equal(systemPromptFromMessages(messages), "sys")
  const imgs = attachmentsOf(messages[2].content)
  assert.equal(imgs.length, 1)
  assert.equal(imgs[0].kind, "data")
  assert.equal(imgs[0].mimeType, "image/png")

  const fWith = completionFrame({ id: "1", model: "m", created: 1, text: "ans", reasoning: "thought" })
  assert.equal(fWith.choices[0].message.reasoning_content, "thought")
  const fWithout = completionFrame({ id: "1", model: "m", created: 1, text: "ans" })
  assert.equal("reasoning_content" in fWithout.choices[0].message, false)
})

test("转义字节截断：留头 60% 尾 40%，切在完整码点上", () => {
  assert.equal(escapedBytes("a\nb"), 4)
  assert.equal(escapedBytes("中"), 3)
  assert.equal(escapedBytes("𝄞"), 4)
  const text = 'a中"\n'.repeat(200_000)
  const out = truncate(text, 50_000)
  assert.ok(escapedBytes(out) <= 50_000 + 200)
  assert.ok(!out.includes("\uFFFD"))
  assert.match(out, /已省略/)
})

test("Cookie 处理：支持 __Secure-better-auth.session_token 与同名覆盖", () => {
  const jar = cookieFromSetCookies([
    "__Secure-better-auth.session_token=old; Path=/; Secure",
    "__Secure-better-auth.session_token=new; Path=/; Secure",
    "gone=deleted; Path=/",
  ])
  assert.equal(jar, "__Secure-better-auth.session_token=new")
  assert.equal(
    normalizeCookieInput("Cookie: __Secure-better-auth.session_token=abc\nlang=en"),
    "__Secure-better-auth.session_token=abc; lang=en",
  )
})

test("JWT 过期时间、设备 ID 与 token 粗算", () => {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ exp: 1_700_000_000 })).toString("base64url")
  assert.equal(jwtExpiryMs(`${header}.${payload}.sig`), 1_700_000_000_000)
  assert.equal(jwtExpiryMs("bad"), null)
  assert.match(deviceIdFor("cn:user_1"), /^web_[0-9a-f-]{36}$/)
  assert.notEqual(deviceIdFor("cn:user_1"), deviceIdFor("global:user_1"))
  assert.ok(estimateTokens("你好世界") > estimateTokens("abcd"))
  assert.equal(bodyForPrompt("hi").parts[0].text, "hi")
})

test("CLIENT_CAPABILITIES 不包含 pricing.model_options.v2，MODEL_SERVICES_CAPABILITIES 包含它", () => {
  assert.equal(CLIENT_CAPABILITIES.includes("pricing.model_options.v2"), false)
  assert.equal(MODEL_SERVICES_CAPABILITIES.includes("pricing.model_options.v2"), true)
})

test("optionsFromModelServices 正确解析 v2 官方目录 + 标签 + 自定义模型 + 当前选中", () => {
  const parsed = optionsFromModelServices(
    {
      official: {
        items: [
          {
            optionId: "model.gpt-6-luna",
            name: "GPT-6 Luna",
            description: "Fast",
            publisher: { publisherId: "openai", name: "OpenAI" },
            tags: [{ text: "1×", style: "gray" }],
            disabled: false,
          },
          {
            optionId: "model.claude-sonnet-4.6",
            name: "Claude Sonnet 4.6",
            description: "Balanced",
            publisher: { publisherId: "anthropic", name: "Anthropic" },
            tags: [{ text: "2×", style: "blue" }],
            disabled: false,
          },
          {
            optionId: "model.locked",
            name: "Locked",
            description: "Pro only",
            publisher: { publisherId: "other", name: "Other" },
            tags: [],
            disabled: true,
          },
        ],
      },
      custom: { items: [] },
    },
    { selection: { type: "official", optionId: "model.gpt-6-luna" } },
    [
      {
        configId: "cfg_1",
        provider: { providerId: "openrouter", name: "OpenRouter" },
        credentialHint: "sk-***",
        optionId: null,
        models: [
          {
            modelId: "my-custom-4o",
            name: "My 4o",
            optionId: "custom.credential_abc.my-custom-4o",
            isSelected: false,
          },
        ],
      },
    ],
  )
  assert.ok(parsed)
  assert.equal(parsed.source, "model-services")
  assert.equal(parsed.selected, "model.gpt-6-luna")
  assert.equal(parsed.options.length, 4)
  assert.equal(parsed.options[0].id, "gpt-6-luna")
  assert.equal(parsed.options[0].name, "GPT-6 Luna（1×）")
  assert.equal(parsed.options[1].id, "claude-sonnet-4.6")
  assert.equal(parsed.options[2].disabled, true)
  assert.equal(parsed.options[3].id, "my-custom-4o")
  assert.equal(parsed.options[3].providerId, "openrouter")
  assert.equal(parsed.options[3].type, "custom")
})

test("optionsFromStatus 兼容 options:null 但存在 selectedOptionId（如 Free/v2 账号）", () => {
  const parsed = optionsFromStatus({
    data: {
      status: {
        modelOptions: {
          schemaVersion: 2,
          display: { title: "Model" },
          selectedOptionId: "model.deepseek-v4.1-flash",
          options: null,
        },
      },
    },
  })
  assert.ok(parsed)
  assert.equal(parsed.selected, "model.deepseek-v4.1-flash")
  assert.equal(parsed.options.length, 1)
  assert.equal(parsed.options[0].id, "deepseek-v4.1-flash")
  assert.equal(parsed.options[0].optionId, "model.deepseek-v4.1-flash")
})
