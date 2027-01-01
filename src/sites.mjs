// Today AI · 站点配置与协议常量（国内站 todayai.cn + 国际站 today.ai）
//
// 两站共用同一套 canonical 消息协议，但账号体系、鉴权域、API 域、登录方式完全独立：
//
//   国内站（provider: "today"）
//     apiBase:  https://api.todayai.cn
//     webBase:  https://todayai.cn
//     authBase: https://auth.todayai.cn
//     登录方式: 手机号短信验证码（code 字段） / 粘贴 Cookie 或 Bearer
//     （邮箱登录在 CN 域返回 403 auth.email_sign_in_disabled）
//
//   国际站（provider: "today-global"）
//     apiBase:  https://api.today.ai
//     webBase:  https://today.ai
//     authBase: https://auth.today.ai
//     登录方式: 邮箱验证码（otp 字段） / 粘贴 Cookie 或 Bearer（支持 Google/Apple 网页登录后提取）
//     （/api/token 优先走 auth.today.ai/api/token；today.ai/api/token 存在 409/1001）

export const APP_VERSION = "2.0.0"

export const CLIENT_PLATFORM = "web"

export const USER_AGENT = `TodayDesktop/${APP_VERSION} (${CLIENT_PLATFORM})`

/**
 * 与 web 客户端对齐的能力声明。
 * 注意：基础能力不含 pricing.model_options.v2 —— 保持 /v1/pricing/status 返回 v1 兼容目录作为兜底；
 * 调用 /v1/model-services/* 时单独附带 pricing.model_options.v2（见 MODEL_SERVICES_CAPABILITIES）。
 */
export const CLIENT_CAPABILITIES =
  "chat.automation_card.v1,chat.brief_card.v1,chat.browser.v1,chat.compliance_notice.v1," +
  "chat.connector_automation_card.v1,chat.connector_auth_card.v1,chat.external_app_card.v3," +
  "chat.follow_up_recommendations.v1,chat.message_actions.v1,chat.message_reactions.unicode.v1," +
  "chat.qa_single_select.immediate.v1,chat.qa_cardflow_single.v1,chat.space_card.v1," +
  "chat.typing_activity.v1,chat.vault_form.v2,connectors.account_management.v1," +
  "pricing.cn_usage_locked_recovery.v1,pricing.pro_plus.v1,pricing.usage_breakdown_tags.v1"

/** /v1/model-services/* 端点使用的能力声明（含 pricing.model_options.v2） */
export const MODEL_SERVICES_CAPABILITIES = `${CLIENT_CAPABILITIES},pricing.model_options.v2`

/** 单条 canonical 消息请求体硬限 1 MiB */
export const BODY_LIMIT_BYTES = 1024 * 1024
/** 提示词截断上限（JSON 转义字节口径），为 parts 包装留余量 */
export const PROMPT_MAX_BYTES = 1_000_000

export const CHAT_TIMEOUT_MS = 30 * 60_000
export const IDLE_TIMEOUT_MS = 90_000
export const WS_SETUP_TIMEOUT_MS = 8_000
export const POLL_INTERVAL_MS = 700
export const POLL_PAGE_LIMIT = 50

export const SITES = Object.freeze({
  cn: Object.freeze({
    key: "cn",
    id: "today",
    name: "Today AI",
    short: "国内站",
    host: "todayai.cn",
    apiBase: "https://api.todayai.cn",
    webBase: "https://todayai.cn",
    authBase: "https://auth.todayai.cn",
    audience: "https://api.todayai.cn",
    tokenOrder: "web-first",
    acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
    timezone: "Asia/Shanghai",
    loginMethod: "phone",
    fallbackModelId: "today",
    fallbackModelName: "Today AI（账号当前档位）",
    envPrefix: "TODAY_CN",
    legacyEnvPrefix: "TODAY",
  }),
  global: Object.freeze({
    key: "global",
    id: "today-global",
    name: "Today AI Global",
    short: "国际站",
    host: "today.ai",
    apiBase: "https://api.today.ai",
    webBase: "https://today.ai",
    authBase: "https://auth.today.ai",
    audience: "https://api.today.ai",
    tokenOrder: "auth-first",
    acceptLanguage: "en-US,en;q=0.9",
    timezone: "UTC",
    loginMethod: "email",
    fallbackModelId: "today",
    fallbackModelName: "Today AI Global (Current Tier)",
    envPrefix: "TODAY_GLOBAL",
    legacyEnvPrefix: "",
  }),
})

function readEnv(keys, fallback) {
  const env = globalThis.process?.env
  if (!env) return fallback
  for (const key of keys) {
    if (!key) continue
    const v = env[key]
    if (typeof v === "string" && v.trim()) return v.trim().replace(/\/+$/, "")
  }
  return fallback
}

/**
 * 动态解析站点基址（支持环境变量覆盖与测试直传 overrides，无需重启进程）。
 */
export function resolveSite(site = SITES.cn, overrides = null) {
  const base = typeof site === "string" ? (SITES[site] ?? SITES.cn) : (site ?? SITES.cn)
  const p = base.envPrefix
  const lp = base.legacyEnvPrefix
  const apiBase =
    overrides?.apiBase?.replace(/\/+$/, "") ||
    readEnv([p && `${p}_API_BASE`, lp && `${lp}_API_BASE`], base.apiBase)
  const webBase =
    overrides?.webBase?.replace(/\/+$/, "") ||
    readEnv([p && `${p}_WEB_BASE`, lp && `${lp}_WEB_BASE`], base.webBase)
  const authBase =
    overrides?.authBase?.replace(/\/+$/, "") ||
    readEnv([p && `${p}_AUTH_BASE`, lp && `${lp}_AUTH_BASE`], base.authBase)
  const audience =
    overrides?.audience?.replace(/\/+$/, "") ||
    readEnv([p && `${p}_AUDIENCE`, lp && `${lp}_AUDIENCE`], base.audience)

  const tokenUrls =
    base.tokenOrder === "auth-first"
      ? unique([`${authBase}/api/token`, `${webBase}/api/token`])
      : unique([`${webBase}/api/token`, `${authBase}/api/token`])

  return {
    ...base,
    apiBase,
    webBase,
    authBase,
    audience,
    tokenUrls,
  }
}

function unique(list) {
  return [...new Set(list)]
}
