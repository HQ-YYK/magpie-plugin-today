// 对国内站（todayai.cn）与国际站（today.ai）的真 API 活体端点与字段语义探针（无需账号）
//
// 用法：node tests/probe-live.mjs

const targets = [
  // 国内站 todayai.cn
  ["CN", "POST", "https://api.todayai.cn/ws-ticket", {}],
  ["CN", "POST", "https://api.todayai.cn/v1/messages", {}],
  ["CN", "GET", "https://api.todayai.cn/v1/users/me", null],
  ["CN", "GET", "https://api.todayai.cn/v1/users/me/protocol-capabilities", null],
  ["CN", "GET", "https://api.todayai.cn/v1/pricing/status", null],
  ["CN", "PUT", "https://api.todayai.cn/v1/pricing/model-option", { optionId: "mode.balanced" }],
  ["CN", "GET", "https://api.todayai.cn/v1/model-services/catalog", null],
  ["CN", "GET", "https://api.todayai.cn/v1/model-services/selection", null],
  ["CN", "PUT", "https://api.todayai.cn/v1/model-services/selection", { optionId: "model.deepseek-v4.1-flash" }],
  ["CN", "POST", "https://todayai.cn/api/token", { audience: "https://api.todayai.cn", expiresIn: 3600 }],
  ["CN", "POST", "https://auth.todayai.cn/api/token", { audience: "https://api.todayai.cn", expiresIn: 3600 }],
  ["CN", "POST", "https://auth.todayai.cn/api/auth/phone-number/send-otp", { phoneNumber: "123" }],

  // 国际站 today.ai
  ["GLOBAL", "POST", "https://api.today.ai/ws-ticket", {}],
  ["GLOBAL", "POST", "https://api.today.ai/v1/messages", {}],
  ["GLOBAL", "GET", "https://api.today.ai/v1/users/me", null],
  ["GLOBAL", "GET", "https://api.today.ai/v1/users/me/protocol-capabilities", null],
  ["GLOBAL", "GET", "https://api.today.ai/v1/pricing/status", null],
  ["GLOBAL", "PUT", "https://api.today.ai/v1/pricing/model-option", { optionId: "mode.balanced" }],
  ["GLOBAL", "GET", "https://api.today.ai/v1/model-services/catalog", null],
  ["GLOBAL", "GET", "https://api.today.ai/v1/model-services/selection", null],
  ["GLOBAL", "PUT", "https://api.today.ai/v1/model-services/selection", { optionId: "model.gpt-6-luna" }],
  ["GLOBAL", "POST", "https://auth.today.ai/api/token", { audience: "https://api.today.ai", expiresIn: 3600 }],
  ["GLOBAL", "GET", "https://auth.today.ai/.well-known/openid-configuration", null],
]

const rows = await Promise.all(
  targets.map(async ([site, method, url, body]) => {
    const started = Date.now()
    try {
      const response = await fetch(url, {
        method,
        headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(12_000),
      })
      const text = (await response.text().catch(() => "")).slice(0, 140).replaceAll(/\s+/g, " ")
      return { site, method, url, status: response.status, note: text, ms: Date.now() - started }
    } catch (error) {
      return { site, method, url, status: 0, note: String(error?.message ?? error), ms: Date.now() - started }
    }
  }),
)

let failures = 0
for (const r of rows) {
  const ok = [200, 400, 401, 403].includes(r.status)
  if (!ok) failures += 1
  console.log(`${ok ? "✓" : "✗"} [${r.site.padEnd(6)}] ${String(r.status).padStart(3)} ${r.method.padEnd(4)} ${r.url} (${r.ms}ms)`)
  if (r.note) console.log(`    ${r.note}`)
}

console.log("\n=== 语义探针（双端验证码字段名）===")
const semantic = [
  [
    "CN 手机校验 code 字段",
    "https://auth.todayai.cn/api/auth/phone-number/verify",
    "https://todayai.cn",
    { phoneNumber: "+8613800000000", code: "000000" },
    /OTP not found|Invalid|expired/i,
  ],
  [
    "CN 手机校验 otp 字段（应拒）",
    "https://auth.todayai.cn/api/auth/phone-number/verify",
    "https://todayai.cn",
    { phoneNumber: "+8613800000000", otp: "000000" },
    /body\.code|VALIDATION_ERROR/i,
  ],
  [
    "GLOBAL 邮箱校验 otp 字段",
    "https://auth.today.ai/api/auth/sign-in/email-otp",
    "https://today.ai",
    { email: "probe@example.com", otp: "000000" },
    /INVALID_OTP|Invalid OTP/i,
  ],
]

for (const [label, url, origin, body, expect] of semantic) {
  let text = ""
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    })
    text = await response.text()
  } catch (error) {
    text = String(error?.message ?? error)
  }
  const ok = expect.test(text)
  if (!ok) failures += 1
  console.log(`${ok ? "✓" : "✗"} ${label}: ${text.slice(0, 120)}`)
}

if (failures > 0) {
  console.log(`\n${failures} 项探测未按预期返回`)
  process.exitCode = 1
}
