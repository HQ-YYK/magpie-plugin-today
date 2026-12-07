// 双端离线假 Today 服务端（支持国内站手机验证码 + 国际站邮箱验证码 + WS/轮询 + 切档 + 附件 + 额度）

import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:http"

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

export async function startMockToday({
  siteKey = "cn",
  withWebSocket = true,
  replyText = ["你好", "，这是", " Today。"],
  failAuth = false,
  cookieStyle = "cookie",
  modeForbidden = false,
  midStreamErrorFrame = false,
  webTokenStatus = 200,
  modelServicesMode = siteKey === "global" ? "v2" : "v1",
  postDelayMs = 0,
  pollFailStatus = 0,
  replyState = "completed",
  thinkingText = "",
  rateLimitRetryAfter = "",
  toolCallScript = null,
} = {}) {
  const isGlobal = siteKey === "global"
  const state = {
    siteKey,
    conversations: new Map(),
    uploads: [],
    tasks: 0,
    deviceId: `mock_device_${siteKey}`,
    connectorDeviceId: `mock_connector_${siteKey}`,
    registeredMachines: [],
    registeredDevices: [],
    toolCatalogPuts: [],
    invocationAcks: [],
    invocationResults: [],
    sentPhoneOtps: [],
    sentEmailOtps: [],
    tokenRequests: [],
    expectedOtp: "123456",
    cookieStyle,
    appended: [],
    postedWithMode: [],
    currentMode: isGlobal ? "model.gpt-6-luna" : "model.deepseek-v4.1-flash",
    history: [],
    modes: [],
    modeEndpoints: [],
    sockets: new Set(),
    wsConnections: 0,
    hellos: [],
    acks: [],
  }
  let activeToolRun = null

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const body = await readBody(req)
    const json = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(payload))
    }

    if (failAuth) return json(401, { error: "Unauthorized" })

    // ── 国内站手机验证码 ─────────────────────────────────────────
    if (req.method === "POST" && url.pathname === "/api/auth/phone-number/send-otp") {
      const phone = String(body?.phoneNumber ?? "")
      if (!/^\+861[3-9]\d{9}$/.test(phone)) {
        return json(400, { code: "INVALID_PHONE_NUMBER", message: "Some request fields are invalid." })
      }
      state.sentPhoneOtps.push(phone)
      return json(200, { message: "code sent" })
    }

    if (req.method === "POST" && url.pathname === "/api/auth/phone-number/verify") {
      if (typeof body?.code !== "string") {
        return json(400, {
          code: "VALIDATION_ERROR",
          message: "[body.code] Invalid input: expected string, received undefined",
        })
      }
      if (body.code !== state.expectedOtp) {
        return json(400, { code: "INVALID_OTP", message: "Invalid or expired code" })
      }
      if (state.cookieStyle === "token") {
        return json(200, { token: "mock_session_token", user: { id: "user_cn" } })
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "better-auth.session_token=mock_cn_session; Path=/; Domain=.todayai.cn; HttpOnly; SameSite=Lax",
      })
      res.end(JSON.stringify({ user: { id: "user_cn", phone: body.phoneNumber } }))
      return
    }

    // ── 国际站邮箱验证码 ─────────────────────────────────────────
    if (req.method === "POST" && url.pathname === "/api/auth/email-otp/send-verification-otp") {
      if (!isGlobal) {
        return json(403, { code: "auth.email_sign_in_disabled", message: "Email sign-in is unavailable in this region." })
      }
      const email = String(body?.email ?? "")
      if (!email.includes("@") || body?.type !== "sign-in") {
        return json(400, { code: "INVALID_EMAIL", message: "Invalid email or type" })
      }
      state.sentEmailOtps.push(email)
      return json(200, { success: true })
    }

    if (req.method === "POST" && url.pathname === "/api/auth/sign-in/email-otp") {
      if (!isGlobal) {
        return json(403, { code: "auth.email_sign_in_disabled", message: "Email sign-in is unavailable in this region." })
      }
      if (typeof body?.otp !== "string") {
        return json(400, { code: "VALIDATION_ERROR", message: "[body.otp] Invalid input" })
      }
      if (body.otp !== state.expectedOtp) {
        return json(400, { code: "INVALID_OTP", message: "Invalid OTP" })
      }
      if (state.cookieStyle === "token") {
        return json(200, { token: "mock_global_session_token", user: { id: "user_global" } })
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": "__Secure-better-auth.session_token=mock_global_session; Path=/; Domain=.today.ai; Secure; HttpOnly",
      })
      res.end(JSON.stringify({ user: { id: "user_global", email: body.email } }))
      return
    }

    if (req.method === "POST" && url.pathname === "/api/token") {
      state.tokenRequests.push({ cookie: req.headers.cookie ?? "", audience: body?.audience ?? "" })
      if (webTokenStatus !== 200) return json(webTokenStatus, { error: "not here" })
      return json(200, {
        token: `mock-jwt-${siteKey}`,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
    }

    if (req.method === "GET" && url.pathname === "/v1/users/me") {
      return json(200, {
        success: true,
        code: "common.ok",
        data: {
          id: isGlobal ? "user_global" : "user_cn",
          preferredName: isGlobal ? "Global User" : "CN User",
          account: { email: isGlobal ? "global@today.ai" : "cn@todayai.cn" },
        },
      })
    }

    if (req.method === "GET" && url.pathname === "/v1/users/me/protocol-capabilities") {
      return json(200, {
        success: true,
        code: "common.ok",
        data: {
          architecture: "canonical",
          messageCapabilities: {
            messageProtocolVersion: "canonical-v1",
            mainConversationId: `conv_main_${siteKey}`,
            authSubject: `mock:${siteKey}`,
            supportsTypedBody: true,
            supportsSequencePull: true,
            supportsLongPoll: true,
            longPollWaitMaxMs: 25000,
          },
        },
      })
    }

    if (req.method === "GET" && url.pathname === "/v1/model-services/catalog") {
      if (modelServicesMode !== "v2") {
        return json(404, { success: false, code: "common.not_found", message: "Not Found", data: null })
      }
      const items = isGlobal
        ? [
            { optionId: "model.gpt-6-luna", name: "GPT-6 Luna", description: "Fast", publisher: { publisherId: "openai", name: "OpenAI" }, tags: [{ text: "1×", style: "gray" }], disabled: false },
            { optionId: "model.gpt-5.2", name: "GPT-5.2", description: "Flagship", publisher: { publisherId: "openai", name: "OpenAI" }, tags: [{ text: "4×", style: "blue" }], disabled: false },
            { optionId: "model.claude-sonnet-4.6", name: "Claude Sonnet 4.6", description: "Balanced", publisher: { publisherId: "anthropic", name: "Anthropic" }, tags: [{ text: "2×", style: "blue" }], disabled: false },
            { optionId: "model.claude-opus-4.6", name: "Claude Opus 4.6", description: "Deep", publisher: { publisherId: "anthropic", name: "Anthropic" }, tags: [{ text: "5×", style: "yellow" }], disabled: false },
            { optionId: "model.gemini-3-pro", name: "Gemini 3 Pro", description: "Multimodal", publisher: { publisherId: "google", name: "Google" }, tags: [{ text: "2×", style: "blue" }], disabled: false },
            { optionId: "model.gemini-3-flash", name: "Gemini 3 Flash", description: "Fast", publisher: { publisherId: "google", name: "Google" }, tags: [{ text: "0.5×", style: "gray" }], disabled: false },
            { optionId: "model.deepseek-v4.1", name: "DeepSeek V4.1", description: "Reasoning", publisher: { publisherId: "deepseek", name: "DeepSeek" }, tags: [{ text: "1×", style: "gray" }], disabled: false },
            { optionId: "model.kimi-k3.1", name: "Kimi K3.1", description: "Long context", publisher: { publisherId: "moonshot", name: "Moonshot" }, tags: [{ text: "1×", style: "gray" }], disabled: false },
            { optionId: "model.disabled-x", name: "Disabled", description: "Locked", publisher: { publisherId: "other", name: "Other" }, tags: [], disabled: true },
          ]
        : [
            { optionId: "model.deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", description: "", publisher: { publisherId: "deepseek", name: "DeepSeek" }, tags: [{ text: "1×", style: "gray" }], disabled: false },
            { optionId: "model.glm-5.4", name: "GLM 5.4", description: "", publisher: { publisherId: "zhipu", name: "Zhipu" }, tags: [{ text: "4×", style: "blue" }], disabled: false },
          ]
      return json(200, {
        success: true,
        code: "common.ok",
        message: "OK",
        data: { official: { items }, custom: { items: [] } },
      })
    }

    if (req.method === "GET" && url.pathname === "/v1/model-services/selection") {
      if (modelServicesMode !== "v2") {
        return json(404, { success: false, code: "common.not_found", message: "Not Found", data: null })
      }
      const optionId = state.modes.at(-1) ?? (isGlobal ? "model.gpt-6-luna" : "model.deepseek-v4.1-flash")
      return json(200, {
        success: true,
        code: "common.ok",
        message: "OK",
        data: { selection: { type: "official", optionId } },
      })
    }

    if (req.method === "GET" && url.pathname === "/v1/model-services/custom-models/configs") {
      if (modelServicesMode !== "v2") {
        return json(404, { success: false, code: "common.not_found", message: "Not Found", data: null })
      }
      return json(200, {
        success: true,
        code: "common.ok",
        message: "OK",
        data: { items: [], paging: { nextCursor: null, hasMore: false } },
      })
    }

    if (req.method === "PUT" && url.pathname === "/v1/model-services/selection") {
      if (modelServicesMode !== "v2") {
        return json(404, { success: false, code: "common.not_found", message: "Not Found", data: null })
      }
      if (modeForbidden) {
        return json(403, { success: false, code: "auth.forbidden", message: "Forbidden", data: null })
      }
      state.modes.push(body?.optionId)
      state.currentMode = body?.optionId
      state.modeEndpoints.push("/v1/model-services/selection")
      return json(200, {
        success: true,
        code: "common.ok",
        message: "OK",
        data: { selection: { type: "official", optionId: body?.optionId } },
      })
    }

    if (req.method === "GET" && url.pathname === "/v1/pricing/status") {
      const options = isGlobal
        ? [
            { id: "model.claude-sonnet-4.6", disabled: false, display: { title: "Claude Sonnet 4.6", subtitle: "2×" } },
            { id: "model.gpt-5.2", disabled: false, display: { title: "GPT-5.2", subtitle: "4×" } },
            { id: "model.disabled-x", disabled: true, display: { title: "Disabled", subtitle: "" } },
          ]
        : [
            { id: "model.deepseek-v4.1-flash", disabled: false, display: { title: "DeepSeek V4.1 Flash", subtitle: "1×" } },
            { id: "model.glm-5.4", disabled: false, display: { title: "GLM 5.4", subtitle: "4×" } },
            { id: "model.retired-x", disabled: true, display: { title: "Retired", subtitle: "" } },
          ]
      const modelOptions =
        modelServicesMode === "v2"
          ? {
              schemaVersion: 2,
              display: { title: "Model", description: "" },
              selectedOptionId: isGlobal ? "model.gpt-6-luna" : "model.deepseek-v4.1-flash",
              options: null,
            }
          : {
              schemaVersion: 1,
              selectedOptionId: options[0].id,
              options,
            }
      return json(200, {
        success: true,
        code: "common.ok",
        message: "OK",
        data: {
          status: {
            schemaVersion: 1,
            plan: "pro",
            subscriptionState: "active",
            accessPhase: "normal",
            serviceState: "normal",
            entitlementEndsAt: "2027-01-24T03:03:42.636Z",
            currentPeriodEndAt: "2026-12-24T03:03:42.636Z",
            display: { title: isGlobal ? "Pro Global" : "Pro" },
            usage: {
              schemaVersion: 1,
              period: "monthly",
              title: isGlobal ? "Usage" : "用量",
              progress: isGlobal ? 12 : 26,
              progressText: isGlobal ? "88% left" : "剩余 74%",
              resetAt: "2026-12-24T03:03:42.636Z",
              breakdown: {
                items: [
                  { key: "tasks", usedPercent: 11, display: { title: "复杂任务", percentText: "11%" } },
                  { key: "daily_brief", usedPercent: 10, display: { title: "每日简报", percentText: "10%" } },
                ],
              },
            },
            modelOptions,
          },
        },
      })
    }

    if (req.method === "GET" && url.pathname === "/v1/pricing/resets") {
      return json(200, { success: true, code: "common.ok", data: { remaining: 2 } })
    }

    if (req.method === "POST" && url.pathname === "/registry/devices") {
      if (!body?.clientMachineId) return json(400, { code: "invalid_request", message: "clientMachineId required" })
      state.registeredMachines.push(body.clientMachineId)
      state.registeredDevices.push(body)
      const isConnector = String(body?.clientType ?? "").includes("connector")
      const id = isConnector ? state.connectorDeviceId : state.deviceId
      return json(200, { device: { id }, created: state.registeredMachines.length === 1 })
    }

    if (req.method === "PUT" && /^\/registry\/devices\/[^/]+\/tools$/.test(url.pathname)) {
      state.toolCatalogPuts.push({ path: url.pathname, body })
      return json(200, { success: true, code: "common.ok", data: { count: body?.tools?.length ?? 0 } })
    }

    if (req.method === "PUT" && url.pathname === "/v1/pricing/model-option") {
      if (modeForbidden) {
        return json(403, { success: false, code: "auth.forbidden", message: "Forbidden", data: null })
      }
      state.modes.push(body?.optionId)
      state.currentMode = body?.optionId
      state.modeEndpoints.push("/v1/pricing/model-option")
      return json(200, { success: true, code: "common.ok", data: { modelOptions: { selectedOptionId: body?.optionId } } })
    }

    if (req.method === "POST" && url.pathname === "/v1/files") {
      const id = `file_${state.uploads.length + 1}`
      state.uploads.push({ id })
      return json(201, {
        file: {
          id,
          url: `https://files.${isGlobal ? "today.ai" : "todayai.cn"}/${id}.png`,
          storagePath: `uploads/${id}.png`,
          downloadUrl: `https://files.${isGlobal ? "today.ai" : "todayai.cn"}/${id}.png?dl=1`,
          filename: "image.png",
          mimeType: "image/png",
          size: 68,
          type: "image",
          fileRef: { fileId: `nd_${id}`, versionId: "v1" },
        },
      })
    }

    if (req.method === "POST" && url.pathname === "/v1/messages") {
      if (rateLimitRetryAfter) {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": String(rateLimitRetryAfter),
        })
        res.end(JSON.stringify({ success: false, code: "rate_limited", message: "Too Many Requests" }))
        return
      }
      const clientMessageId = body?.clientMessageId
      if (!Array.isArray(body?.body?.parts) || !clientMessageId) {
        return json(400, { code: "invalid_request", message: "bad canonical body" })
      }
      if (body?.target?.type === "new_task" && "isMainChat" in body) {
        return json(400, { error: "Invalid request" })
      }
      let conversationId = body?.conversationId
      let taskId = body?.taskId ?? null
      if (body?.target?.type === "new_task") {
        state.tasks += 1
        conversationId = `conv_task_${siteKey}_${state.tasks}`
        taskId = `task_${siteKey}_${state.tasks}`
        state.conversations.set(conversationId, { taskId })
      } else if (body?.isMainChat === true) {
        conversationId = `conv_main_${siteKey}`
        state.conversations.set(conversationId, { taskId: null })
      } else if (body?.isMainChat === false) {
        if (!conversationId || !state.conversations.has(conversationId)) {
          return json(404, { error: "resource.not_found" })
        }
      } else {
        return json(400, { code: "invalid_request", message: "bad canonical body" })
      }

      if (postDelayMs > 0) await new Promise((r) => setTimeout(r, postDelayMs))
      state.appended.push(body)
      state.postedWithMode.push({
        text: body?.body?.parts?.[0]?.text ?? "",
        mode: state.currentMode,
      })
      const userMessage = {
        id: `u_${randomUUID()}`,
        conversationId,
        taskId,
        cursor: `cu_${state.history.length}`,
        role: "user",
        state: "completed",
        isFinal: true,
        clientMessageId,
        body: { parts: [] },
      }
      state.history.push(userMessage)

      const assistantId = `a_${randomUUID()}`
      const fullText = replyText.join("")
      const finalParts = [
        ...(thinkingText ? [{ messageType: "turn", content: { text: [thinkingText], presentation: "thinking" } }] : []),
        { messageType: "turn", content: { text: [fullText] } },
      ]
      const finalMsg = {
        id: assistantId,
        conversationId,
        taskId,
        cursor: `cu_${state.history.length}`,
        role: "assistant",
        state: replyState,
        isFinal: true,
        originClientMessageId: clientMessageId,
        ...(replyState === "failed" ? { error: "upstream generation failed" } : {}),
        body: { parts: finalParts },
      }
      state.history.push(finalMsg)

      if (state.sockets.size > 0 && Array.isArray(toolCallScript) && toolCallScript.length > 0) {
        const steps = [...toolCallScript]
        const dispatchNextTool = () => {
          const step = steps.shift()
          if (!step) return false
          setTimeout(() => {
            if (step.thinkingBefore) {
              const thinkFrame = {
                type: "event.push",
                id: `ev_think_${randomUUID()}`,
                seq: 1,
                timestamp: new Date().toISOString(),
                payload: {
                  event: "chat.message_updated.v2",
                  data: {
                    message: {
                      ...finalMsg,
                      state: "in_progress",
                      isFinal: false,
                      body: {
                        parts: [{ messageType: "turn", content: { text: [step.thinkingBefore], presentation: "thinking" } }],
                      },
                    },
                  },
                },
              }
              for (const sock of state.sockets) sock.sendJson(thinkFrame)
            }
            setTimeout(() => {
              const reqFrame = {
                type: "invocation.request",
                id: `inv_frame_${randomUUID()}`,
                seq: 2,
                timestamp: new Date().toISOString(),
                invocationId: step.invocationId,
                capabilityId: step.capabilityId,
                args: step.args ?? {},
              }
              for (const sock of state.sockets) sock.sendJson(reqFrame)
            }, 15)
          }, 15)
          return true
        }
        activeToolRun = {
          clientMessageId,
          finalMsg,
          results: [],
          dispatchNextTool,
          finishWithResults() {
            const summary = `工具结果：${this.results.join(" | ")}`
            setTimeout(() => {
              const frame = {
                type: "event.push",
                id: `ev_done_${randomUUID()}`,
                seq: 99,
                timestamp: new Date().toISOString(),
                payload: {
                  event: "chat.message_ready.v2",
                  data: {
                    message: {
                      ...finalMsg,
                      state: "completed",
                      isFinal: true,
                      body: { parts: [{ messageType: "turn", content: { text: [summary] } }] },
                    },
                  },
                },
              }
              for (const sock of state.sockets) sock.sendJson(frame)
            }, 15)
          },
        }
        dispatchNextTool()
      } else if (state.sockets.size > 0) {
        let acc = []
        replyText.forEach((piece, idx) => {
          setTimeout(() => {
            acc = [...acc, piece]
            const isLast = idx === replyText.length - 1
            if (midStreamErrorFrame && idx === 1) {
              for (const sock of state.sockets) {
                sock.sendJson({ type: "error", message: "transient notice" })
              }
            }
            const frame = {
              type: "event.push",
              id: `ev_${idx}_${randomUUID()}`,
              seq: idx + 1,
              timestamp: new Date().toISOString(),
              payload: {
                event: isLast ? "chat.message_ready.v2" : "chat.message_updated.v2",
                data: {
                  message: {
                    ...finalMsg,
                    state: isLast ? replyState : "in_progress",
                    isFinal: isLast,
                    body: {
                      parts: [
                        ...(thinkingText
                          ? [{ messageType: "turn", content: { text: [thinkingText], presentation: "thinking" } }]
                          : []),
                        { messageType: "turn", content: { text: acc } },
                      ],
                    },
                  },
                },
              },
            }
            for (const sock of state.sockets) sock.sendJson(frame)
          }, 15 * (idx + 1))
        })
      }

      return json(202, { success: true, code: "common.ok", data: { canonicalMessage: userMessage } })
    }

    if (req.method === "GET" && url.pathname === "/v1/conversations/messages") {
      if (pollFailStatus > 0) {
        return json(pollFailStatus, { success: false, code: "auth.unauthorized", message: "Unauthorized" })
      }
      const cid = url.searchParams.get("conversationId")
      const after = url.searchParams.get("after")
      let items = state.history.filter((m) => m.conversationId === cid)
      if (after) {
        const idx = items.findIndex((m) => m.cursor === after)
        if (idx >= 0) items = items.slice(idx + 1)
      }
      return json(200, {
        success: true,
        code: "common.ok",
        data: { items, paging: { nextCursor: items.at(-1)?.cursor ?? after ?? null, hasMore: false } },
      })
    }

    if (req.method === "POST" && url.pathname === "/ws-ticket") {
      if (!withWebSocket) return json(503, { error: "ws disabled" })
      return json(200, { ticket: `ticket_${siteKey}` })
    }

    return json(404, { error: `unhandled ${req.method} ${url.pathname}` })
  })

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"]
    if (!key) {
      socket.destroy()
      return
    }
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64")
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    state.wsConnections += 1

    const sendJson = (obj) => {
      if (socket.destroyed) return
      const payload = Buffer.from(JSON.stringify(obj), "utf8")
      let header
      if (payload.length < 126) {
        header = Buffer.from([0x81, payload.length])
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4)
        header[0] = 0x81
        header[1] = 126
        header.writeUInt16BE(payload.length, 2)
      } else {
        header = Buffer.alloc(10)
        header[0] = 0x81
        header[1] = 127
        header.writeBigUInt64BE(BigInt(payload.length), 2)
      }
      socket.write(Buffer.concat([header, payload]))
    }

    const handle = { socket, sendJson }
    state.sockets.add(handle)

    let buf = Buffer.alloc(0)
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = (buf[1] & 0x80) !== 0
        let len = buf[1] & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        } else if (len === 127) {
          if (buf.length < 10) return
          len = Number(buf.readBigUInt64BE(2))
          offset = 10
        }
        const need = offset + (masked ? 4 : 0) + len
        if (buf.length < need) return
        let data = buf.subarray(offset + (masked ? 4 : 0), need)
        if (masked) {
          const mask = buf.subarray(offset, offset + 4)
          const out = Buffer.alloc(len)
          for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i % 4]
          data = out
        }
        buf = buf.subarray(need)
        if (opcode === 0x08) {
          socket.end()
          return
        }
        if (opcode !== 0x01) continue
        try {
          const msg = JSON.parse(data.toString("utf8"))
          if (msg.type === "device.hello") {
            state.hellos.push(msg)
            sendJson({
              type: "cloud.hello_ack",
              sessionId: `ws_${siteKey}`,
              heartbeatIntervalMs: 30_000,
              messageProtocolVersion: "canonical-v1",
            })
          } else if (msg.type === "client.received") {
            state.acks.push(msg)
          } else if (msg.type === "invocation.ack") {
            state.invocationAcks.push(msg)
          } else if (msg.type === "invocation.result") {
            state.invocationResults.push(msg)
            if (activeToolRun) {
              activeToolRun.results.push(String(msg.data ?? ""))
              if (!activeToolRun.dispatchNextTool()) {
                const doneRun = activeToolRun
                activeToolRun = null
                doneRun.finishWithResults()
              }
            }
          }
        } catch {
          // ignore
        }
      }
    })
    socket.on("close", () => state.sockets.delete(handle))
    socket.on("error", () => state.sockets.delete(handle))
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`

  return {
    base,
    state,
    overrides: { apiBase: base, webBase: base, authBase: base },
    async close() {
      for (const s of state.sockets) s.socket.destroy()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const text = Buffer.concat(chunks).toString("utf8")
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
