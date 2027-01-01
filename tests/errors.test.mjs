import assert from "node:assert/strict"
import { test } from "node:test"

import { chatFetch, classifyError, CODES } from "../src/chat.mjs"
import { isAuthFailure, isBare401, TodayApiError } from "../src/http.mjs"

test("错误码词表与 ERROR-CODES §3 对齐", () => {
  assert.deepEqual(Object.values(CODES).sort(), [
    "audit_blocked",
    "concurrency_conflict",
    "internal_error",
    "invalid_request",
    "model_not_found",
    "not_implemented",
    "rate_limited",
    "session_expired",
    "sign_in_required",
    "upstream_error",
    "upstream_timeout",
    "upstream_unavailable",
  ])
})

test("HTTP 状态码与超时错误分类", () => {
  assert.deepEqual(classifyError({ status: 401 }), { status: 401, code: CODES.sessionExpired })
  assert.deepEqual(classifyError({ status: 403 }), { status: 401, code: CODES.sessionExpired })
  assert.deepEqual(classifyError({ status: 400 }), { status: 400, code: CODES.invalidRequest })
  assert.deepEqual(classifyError({ status: 404 }), { status: 404, code: CODES.modelNotFound })
  assert.deepEqual(classifyError({ status: 409 }), { status: 409, code: CODES.concurrencyConflict })
  assert.deepEqual(classifyError({ status: 429 }), { status: 429, code: CODES.rateLimited })
  assert.deepEqual(classifyError({ status: 500 }), { status: 503, code: CODES.upstreamUnavailable })
  assert.deepEqual(classifyError(Object.assign(new Error("timeout"), { name: "TimeoutError" })), {
    status: 504,
    code: CODES.upstreamTimeout,
  })
  assert.deepEqual(classifyError(new Error("消息超过 Today 单条 1 MiB 上限")), {
    status: 400,
    code: CODES.invalidRequest,
  })
  assert.deepEqual(classifyError(new Error("未知错误")), { status: 502, code: CODES.upstreamError })
})

test("不支持的端点返回 501，非法 JSON 返回 400", async () => {
  const r1 = await chatFetch({
    input: new Request("http://local/v1/embeddings", { method: "POST", body: "{}" }),
    token: "x",
    deviceId: "y",
  })
  assert.equal(r1.status, 501)
  assert.equal((await r1.json()).error.code, CODES.notImplemented)

  const r2 = await chatFetch({
    input: new Request("http://local/v1/chat/completions", { method: "POST", body: "{oops" }),
    token: "x",
    deviceId: "y",
  })
  assert.equal(r2.status, 400)
  assert.equal((await r2.json()).error.code, CODES.invalidRequest)
})

test("裸 401（空响应体、HTML 网关页、无原因 JSON）不判为登录失效", () => {
  assert.equal(isBare401(401, null), true)
  assert.equal(isBare401(401, { rawText: "<html><body>401</body></html>" }), true)
  assert.equal(isBare401(401, { rawText: "bad gateway" }), true)
  assert.equal(isBare401(401, {}), true)
  assert.equal(isBare401(401, { error: "Unauthorized" }), false)
  assert.equal(isBare401(401, { code: "auth.unauthorized", message: "Unauthorized" }), false)
  assert.equal(isBare401(401, { rawText: "Missing or invalid Authorization header" }), false)
  assert.equal(isBare401(403, null), false)

  const bareErr = new TodayApiError("HTTP 401", { status: 401, bareAuth: true })
  assert.equal(isAuthFailure(bareErr), false)

  const realErr = new TodayApiError("Unauthorized", { status: 401, code: "auth.unauthorized" })
  assert.equal(isAuthFailure(realErr), true)
})
