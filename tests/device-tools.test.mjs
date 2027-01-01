import test from "node:test"
import assert from "node:assert/strict"
import { startMockToday } from "./mock-today.mjs"
import { TodayGlobalPlugin, TodayPlugin } from "../index.mjs"
import { resetChatState } from "../src/chat.mjs"
import { resetCatalog } from "../src/catalog.mjs"
import { estimateTokens } from "../src/pure.mjs"
import { resetSessions } from "../src/sessions.mjs"
import {
  lastToolMessage,
  rememberPendingRun,
  resetDeviceToolsState,
  takePendingRun,
  toToolCatalog,
} from "../src/device-tools.mjs"

function parseSse(text) {
  const frames = []
  let done = false
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data: ")) continue
    const raw = line.slice(6)
    if (raw === "[DONE]") {
      done = true
      continue
    }
    frames.push(JSON.parse(raw))
  }
  return { frames, done }
}

const SAMPLE_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "查询天气",
      parameters: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "读取文件",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
  },
]

test("device-tools pure helpers: toToolCatalog, lastToolMessage, pop semantics", () => {
  resetDeviceToolsState()
  const entries = toToolCatalog([
    ...SAMPLE_TOOLS,
    SAMPLE_TOOLS[0], // duplicate should be deduped
    { type: "function", function: { name: "" } }, // empty ignored
  ])
  assert.equal(entries.length, 2)
  assert.equal(entries[0].capabilityId, "get_weather")
  assert.equal(entries[0].executorType, "device_node")
  assert.deepEqual(entries[0].inputSchema.required, ["city"])

  assert.equal(lastToolMessage([{ role: "user", content: "hi" }]), null)
  assert.equal(
    lastToolMessage([
      { role: "tool", tool_call_id: "call_old", content: "old" },
      { role: "user", content: "new question" },
    ]),
    null,
  )
  const tail = lastToolMessage([
    { role: "user", content: "hi" },
    { role: "tool", tool_call_id: "call_1", content: "sunny" },
  ])
  assert.equal(tail?.tool_call_id, "call_1")

  const fakeRun = { toolCallId: "call_pop_1", respond() {} }
  rememberPendingRun({ siteId: "today", sessionKey: "s1", run: fakeRun })
  assert.equal(takePendingRun({ siteId: "today", toolCallId: "call_pop_1" }), fakeRun)
  // 弹出后再次取应为 null（防止重复续跑或泄漏）
  assert.equal(takePendingRun({ siteId: "today", toolCallId: "call_pop_1" }), null)
  assert.equal(takePendingRun({ siteId: "today", sessionKey: "s1" }), null)
})

test("CN streaming tool calling with thinking-before-tool and chained 2-step tools", async () => {
  resetChatState()
  resetCatalog()
  resetSessions()
  const mock = await startMockToday({
    siteKey: "cn",
    toolCallScript: [
      {
        invocationId: "inv_1",
        capabilityId: "get_weather",
        args: { city: "Beijing" },
        thinkingBefore: "先查一下北京天气",
      },
      {
        invocationId: "inv_2",
        capabilityId: "read_file",
        args: { path: "README.md" },
      },
    ],
  })
  try {
    const plugin = await TodayPlugin({}, { overrides: mock.overrides, toolSyncDelayMs: 0 })
    const auth = {
      type: "oauth",
      access: "mock-jwt-cn",
      refresh: "better-auth.session_token=mock_cn_session",
      expires: Date.now() + 3600_000,
      uid: "user_cn",
    }
    const models = await plugin.provider.models(null, { auth })
    assert.equal(models["deepseek-v4.1-flash"].capabilities.toolcall, true)

    const loaded = await plugin.auth.loader(async () => auth)

    // Turn 1: user asks -> receives thinking + tool_call #1
    const r1 = await loaded.fetch(`${mock.base}/plugin/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [{ role: "user", content: "北京天气并读 README" }],
      }),
    })
    assert.equal(r1.status, 200)
    const sse1 = parseSse(await r1.text())
    assert.equal(sse1.done, true)
    const thinking1 = sse1.frames.map((f) => f.choices?.[0]?.delta?.reasoning_content ?? "").join("")
    assert.equal(thinking1, "先查一下北京天气")
    const tc1 = sse1.frames.find((f) => f.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls?.[0]
    assert.equal(tc1.id, "call_inv_1")
    assert.equal(tc1.function.name, "get_weather")
    assert.deepEqual(JSON.parse(tc1.function.arguments), { city: "Beijing" })
    const usage1 = sse1.frames.find((f) => f.usage)
    assert.ok(usage1, "turn 1 tool-call stream should carry a usage chunk")
    const expectedPrompt1 = "北京天气并读 README"
    const expectedCompletion1 = "先查一下北京天气"
    assert.deepEqual(usage1.usage, {
      prompt_tokens: estimateTokens(expectedPrompt1),
      completion_tokens: estimateTokens(expectedCompletion1),
      total_tokens: estimateTokens(expectedPrompt1) + estimateTokens(expectedCompletion1),
    })
    assert.ok(usage1.usage.prompt_tokens > 0, "turn 1 prompt estimate should be positive")
    assert.ok(usage1.usage.completion_tokens > 0, "turn 1 thinking estimate should be positive")
    assert.deepEqual(usage1.choices, [{ index: 0, delta: {}, finish_reason: null }])
    const order1 = {
      tool: sse1.frames.findIndex((f) => f.choices?.[0]?.delta?.tool_calls),
      usage: sse1.frames.findIndex((f) => f.usage),
      finish: sse1.frames.findIndex((f) => f.choices?.[0]?.finish_reason === "tool_calls"),
    }
    assert.ok(order1.tool < order1.usage && order1.usage < order1.finish, "usage must follow tool_calls and precede finish_reason")
    assert.equal(sse1.frames.at(-1)?.choices?.[0]?.finish_reason, "tool_calls")
    assert.equal(mock.state.toolCatalogPuts.length, 1)

    // Turn 2: return tool #1 result -> receives tool_call #2 on the SAME held WS
    const r2 = await loaded.fetch(`${mock.base}/plugin/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [
          { role: "user", content: "北京天气并读 README" },
          { role: "assistant", content: null, tool_calls: [tc1] },
          { role: "tool", tool_call_id: "call_inv_1", content: "晴 22C" },
        ],
      }),
    })
    assert.equal(r2.status, 200)
    const sse2 = parseSse(await r2.text())
    assert.equal(sse2.done, true)
    const tc2 = sse2.frames.find((f) => f.choices?.[0]?.delta?.tool_calls)?.choices?.[0]?.delta?.tool_calls?.[0]
    assert.equal(tc2.id, "call_inv_2")
    assert.equal(tc2.function.name, "read_file")
    const usage2 = sse2.frames.find((f) => f.usage)
    assert.ok(usage2, "resumed tool-call stream should carry a usage chunk")
    // Resume turns currently use prompt: "" and this fixture emits no text/thinking
    // before the second tool call, so both estimates are zero (pre-existing limit).
    assert.deepEqual(usage2.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 })
    assert.equal(usage2.usage.total_tokens, usage2.usage.prompt_tokens + usage2.usage.completion_tokens)
    const order2 = {
      tool: sse2.frames.findIndex((f) => f.choices?.[0]?.delta?.tool_calls),
      usage: sse2.frames.findIndex((f) => f.usage),
      finish: sse2.frames.findIndex((f) => f.choices?.[0]?.finish_reason === "tool_calls"),
    }
    assert.ok(order2.tool < order2.usage && order2.usage < order2.finish, "usage must follow tool_calls and precede finish_reason")
    assert.equal(sse2.frames.at(-1)?.choices?.[0]?.finish_reason, "tool_calls")

    // Turn 3: return tool #2 result -> receives final assistant answer
    const r3 = await loaded.fetch(`${mock.base}/plugin/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: true,
        tools: SAMPLE_TOOLS,
        messages: [
          { role: "user", content: "北京天气并读 README" },
          { role: "assistant", content: null, tool_calls: [tc1] },
          { role: "tool", tool_call_id: "call_inv_1", content: "晴 22C" },
          { role: "assistant", content: null, tool_calls: [tc2] },
          { role: "tool", tool_call_id: "call_inv_2", content: "# Hello" },
        ],
      }),
    })
    assert.equal(r3.status, 200)
    const sse3 = parseSse(await r3.text())
    assert.equal(sse3.done, true)
    const finalText = sse3.frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")
    assert.equal(finalText, "工具结果：晴 22C | # Hello")
    const usage3 = sse3.frames.find((f) => f.usage)
    assert.ok(usage3, "final non-tool stream should keep its usage chunk")
    assert.equal(usage3.usage.total_tokens, usage3.usage.prompt_tokens + usage3.usage.completion_tokens)
    assert.ok(usage3.usage.completion_tokens > 0, "final answer estimate should be positive")
    assert.equal(sse3.frames.at(-1)?.choices?.[0]?.finish_reason, "stop")
    assert.equal(mock.state.wsConnections, 1, "整个 2 步工具链应复用同一条 WebSocket")
    assert.equal(mock.state.invocationAcks.length, 2)
    assert.equal(mock.state.invocationResults.length, 2)
  } finally {
    await mock.close()
  }
})

test("CN streaming tool calling omits usage when include_usage is false", async () => {
  resetChatState()
  resetCatalog()
  resetSessions()
  const mock = await startMockToday({
    siteKey: "cn",
    toolCallScript: [
      {
        invocationId: "inv_no_usage",
        capabilityId: "get_weather",
        args: { city: "Shanghai" },
        thinkingBefore: "先查一下上海天气",
      },
    ],
  })
  try {
    const plugin = await TodayPlugin({}, { overrides: mock.overrides, toolSyncDelayMs: 0 })
    const auth = {
      type: "oauth",
      access: "mock-jwt-cn",
      refresh: "better-auth.session_token=mock_cn_session",
      expires: Date.now() + 3600_000,
      uid: "user_cn",
    }
    const loaded = await plugin.auth.loader(async () => auth)
    const res = await loaded.fetch(`${mock.base}/plugin/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash",
        stream: true,
        stream_options: { include_usage: false },
        tools: SAMPLE_TOOLS,
        messages: [{ role: "user", content: "查一下上海天气" }],
      }),
    })
    assert.equal(res.status, 200)
    const sse = parseSse(await res.text())
    assert.equal(sse.done, true)
    assert.equal(sse.frames.some((f) => f.usage !== undefined), false, "include_usage:false must suppress the usage chunk")
    const toolFrames = sse.frames.filter((f) => f.choices?.[0]?.delta?.tool_calls)
    assert.equal(toolFrames.length, 1)
    assert.equal(toolFrames[0].choices[0].delta.tool_calls[0].id, "call_inv_no_usage")
    assert.equal(sse.frames.at(-1)?.choices?.[0]?.finish_reason, "tool_calls")
  } finally {
    await mock.close()
  }
})

test("Global non-streaming tool calling + connector device reuse across JWT rotation", async () => {
  resetChatState()
  resetCatalog()
  resetSessions()
  const mock = await startMockToday({
    siteKey: "global",
    toolCallScript: [
      {
        invocationId: "inv_g1",
        capabilityId: "get_weather",
        args: { city: "Tokyo" },
      },
    ],
  })
  try {
    let jwtCounter = 1
    const plugin = await TodayGlobalPlugin({}, { overrides: mock.overrides, toolSyncDelayMs: 0 })
    const getAuth = async () => ({
      type: "oauth",
      access: `mock-jwt-global-${jwtCounter}`,
      refresh: "__Secure-better-auth.session_token=mock_global_session",
      expires: Date.now() + 3600_000,
      uid: "user_global",
    })
    const loaded = await plugin.auth.loader(getAuth)

    const r1 = await loaded.fetch(`${mock.base}/plugin/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna",
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [{ role: "user", content: "Tokyo weather?" }],
      }),
    })
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    assert.equal(j1.choices[0].finish_reason, "tool_calls")
    assert.equal(j1.choices[0].message.tool_calls[0].id, "call_inv_g1")
    assert.equal(j1.choices[0].message.tool_calls[0].function.name, "get_weather")

    // Simulate JWT rotation before tool result comes back
    jwtCounter = 2
    const r2 = await loaded.fetch(`${mock.base}/plugin/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna",
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [
          { role: "user", content: "Tokyo weather?" },
          j1.choices[0].message,
          { role: "tool", tool_call_id: "call_inv_g1", content: "Rainy 18C" },
        ],
      }),
    })
    assert.equal(r2.status, 200)
    const j2 = await r2.json()
    assert.equal(j2.choices[0].finish_reason, "stop")
    assert.equal(j2.choices[0].message.content, "工具结果：Rainy 18C")

    // Second fresh request with rotated JWT should reuse connector device & tool catalog (no duplicate POST/PUT)
    const r3 = await loaded.fetch(`${mock.base}/plugin/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-6-luna",
        stream: false,
        tools: SAMPLE_TOOLS,
        messages: [{ role: "user", content: "Another question" }],
      }),
    })
    assert.equal(r3.status, 200)
    assert.equal(mock.state.registeredDevices.filter((d) => d.clientType === "linux-connector").length, 1)
    assert.equal(mock.state.toolCatalogPuts.length, 1)
  } finally {
    await mock.close()
  }
})
