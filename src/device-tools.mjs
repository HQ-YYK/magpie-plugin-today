// Today AI · 设备侧工具（Device Tools / Function Calling，双端参数化）
//
// 服务端只向 connector 类型设备下发 invocation.request：
//   clientType ∈ { linux-connector, macos-connector, windows-connector }
// 流程：
//   ① POST {apiBase}/registry/devices           注册/复用一台 connector 设备（按 site + accountKey 确定性 machineId）
//   ② WS 握手（device.hello → cloud.hello_ack）
//   ③ PUT  {apiBase}/registry/devices/{id}/tools 上报 OpenAI tools[] 目录
//   ④ WS 收到 invocation.request → invocation.ack + client.received → 返回 OpenAI tool_calls 并挂起 run
//   ⑤ Agent 回传 role:"tool" → WS 回传 invocation.result → 同一条 run 继续输出

import { createHash } from "node:crypto"
import { APP_VERSION, CLIENT_PLATFORM, resolveSite, SITES } from "./sites.mjs"
import { deviceIdFor } from "./pure.mjs"

const CONNECTOR_CLIENT_TYPE = "linux-connector"
const CONNECTOR_PLATFORM = "linux"
const EXECUTOR_TYPE = "device_node"

/** OpenAI tools[] → Today 工具目录条目 */
export function toToolCatalog(tools) {
  const entries = []
  const seen = new Set()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const fn = tool?.type === "function" ? tool.function : (tool?.function ?? tool)
    const name = typeof fn?.name === "string" ? fn.name.trim() : ""
    if (!name || seen.has(name)) continue
    seen.add(name)
    entries.push({
      capabilityId: name,
      description: typeof fn.description === "string" ? fn.description : "",
      enabled: true,
      executorType: EXECUTOR_TYPE,
      inputSchema:
        fn.parameters && typeof fn.parameters === "object"
          ? fn.parameters
          : { type: "object", properties: {}, additionalProperties: false },
      riskLevel: "low",
      version: "1.0.0",
    })
  }
  return entries
}

function connectorHeaders(site, token, deviceId) {
  return {
    accept: "application/json",
    "content-type": "application/json",
    "accept-language": site.acceptLanguage || "zh-CN,zh;q=0.9,en;q=0.8",
    "x-app-version": APP_VERSION,
    "x-client-platform": CLIENT_PLATFORM,
    "x-device-id": deviceId,
    "x-timezone": site.timezone || "Asia/Shanghai",
    "user-agent": `TodayDesktop/1.24.0 (${CLIENT_PLATFORM})`,
    authorization: `Bearer ${token}`,
  }
}

/** `${site.id}\n${accountKey}` → connector deviceId */
const connectorDevices = new Map()
const registering = new Map()

/** `${site.id}\n${deviceId}` → 上次上报的 tools JSON 哈希 */
const catalogHashes = new Map()

/** 挂起中的 tool-call run：优先按 toolCallId 查找，其次按 `${site.id}\n${sessionKey}` */
const pendingByToolCall = new Map()
const pendingBySession = new Map()

function scopeKey(siteId, accountKey) {
  return `${siteId}\n${String(accountKey || "default")}`
}

/**
 * 为指定站点与账号注册或复用一台 connector 设备。
 * 使用确定性 clientMachineId，服务端自动幂等复用，无需额外落盘。
 */
export async function ensureConnectorDevice({
  site = SITES.cn,
  overrides,
  token,
  accountKey = "",
  signal,
  log = () => {},
}) {
  const s = resolveSite(site, overrides)
  const key = scopeKey(s.id, accountKey || token.slice(-16))
  const hit = connectorDevices.get(key)
  if (hit) return hit
  const pending = registering.get(key)
  if (pending) return await pending

  const task = (async () => {
    const machineId = deviceIdFor(`connector:${s.id}:${accountKey || "default"}`)
    const response = await fetch(`${s.apiBase}/registry/devices`, {
      method: "POST",
      headers: connectorHeaders(s, token, machineId),
      body: JSON.stringify({
        name: "Today Desktop",
        clientPlatform: CONNECTOR_PLATFORM,
        clientType: CONNECTOR_CLIENT_TYPE,
        platform: CONNECTOR_PLATFORM,
        version: APP_VERSION,
        notificationEnabled: false,
        clientMachineId: machineId,
      }),
      signal,
    })
    if (!response.ok) throw new Error(`注册 connector 设备失败：HTTP ${response.status}`)
    const payload = await response.json().catch(() => null)
    const deviceId = payload?.device?.id ?? payload?.data?.device?.id
    if (typeof deviceId !== "string" || !deviceId) throw new Error("注册响应里没有 device.id")
    connectorDevices.set(key, deviceId)
    log(`已就绪 ${s.name} connector 设备 ${deviceId}`, "debug")
    return deviceId
  })()

  registering.set(key, task)
  try {
    return await task
  } finally {
    registering.delete(key)
  }
}

/**
 * 上报工具目录到 connector 设备；同一站点+同一设备+相同工具目录只 PUT 一次。
 *
 * @returns {Promise<boolean>} 是否真的发起了 PUT 请求
 */
export async function syncToolCatalog({
  site = SITES.cn,
  overrides,
  token,
  deviceId,
  entries,
  signal,
  log = () => {},
}) {
  if (!entries?.length) return false
  const s = resolveSite(site, overrides)
  const key = `${s.id}\n${deviceId}`
  const toolsHash = createHash("sha256").update(JSON.stringify(entries)).digest("hex")
  if (catalogHashes.get(key) === toolsHash) return false

  const body = JSON.stringify({
    tools: entries,
    connectorSnapshot: {
      connectors: entries.map((entry) => ({ connectorId: entry.capabilityId, granted: true })),
      timestamp: new Date().toISOString(),
    },
  })
  const response = await fetch(`${s.apiBase}/registry/devices/${encodeURIComponent(deviceId)}/tools`, {
    method: "PUT",
    headers: connectorHeaders(s, token, deviceId),
    body,
    signal,
  })
  if (!response.ok) {
    log(`${s.name} 工具目录上报失败：HTTP ${response.status}`, "warning")
    return false
  }
  catalogHashes.set(key, toolsHash)
  log(`已向 ${s.name} 上报 ${entries.length} 个工具（${toolsHash.slice(0, 8)}）`, "debug")
  return true
}

/** 挂起一条等待工具结果的 run */
export function rememberPendingRun({ siteId = "today", sessionKey = "", run }) {
  if (!run) return
  run.siteId = siteId
  run.sessionKey = sessionKey
  if (run.toolCallId) pendingByToolCall.set(run.toolCallId, run)
  if (sessionKey) pendingBySession.set(`${siteId}\n${sessionKey}`, run)
}

/**
 * 取出并移除挂起的 run（一次性弹出，避免重复续跑或内存泄漏）。
 * 优先按 tool_call_id 匹配。
 */
export function takePendingRun({ siteId = "today", sessionKey = "", toolCallId = "" } = {}) {
  let run = null
  if (toolCallId) run = pendingByToolCall.get(toolCallId) ?? null
  if (!run && sessionKey) run = pendingBySession.get(`${siteId}\n${sessionKey}`) ?? null
  if (run) forgetPendingRun(run)
  return run
}

export function forgetPendingRun(run) {
  if (!run) return
  if (run.toolCallId && pendingByToolCall.get(run.toolCallId) === run) {
    pendingByToolCall.delete(run.toolCallId)
  }
  if (run.sessionKey) {
    const sk = `${run.siteId || "today"}\n${run.sessionKey}`
    if (pendingBySession.get(sk) === run) pendingBySession.delete(sk)
  }
}

/** 最后一条 role:"tool" 消息（前提：紧跟在历史尾部，即本轮是工具结果回传而非新一轮用户提问） */
export function lastToolMessage(messages) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0) return null
  const tail = list[list.length - 1]
  if (tail?.role === "tool") return tail
  return null
}

/** 清空内存缓存（测试用） */
export function resetDeviceToolsState() {
  for (const run of pendingByToolCall.values()) {
    try {
      run.abort?.()
    } catch {
      // ignore
    }
  }
  connectorDevices.clear()
  registering.clear()
  catalogHashes.clear()
  pendingByToolCall.clear()
  pendingBySession.clear()
}
