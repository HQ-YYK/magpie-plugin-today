// Today AI（国内站 todayai.cn + 国际站 today.ai）· magpie / OpenCode 双端供应商插件
//
// 一包双端（与 magpie-community/plugins 双端插件约定一致）：
//   · TodayPlugin       → provider "today"        （国内站 todayai.cn，手机号验证码 / Cookie）
//   · TodayGlobalPlugin → provider "today-global" （国际站 today.ai，邮箱验证码 / Cookie）
//
// 入口文件 opencode.mjs 只重导出这两个插件工厂（满足 OpenCode 1.x 与 scripts/check.mjs）；
// opencode2.mjs 适配 OpenCode 2.x（exports["."]）。

import { APP_VERSION, resolveSite, SITES } from "./src/sites.mjs"
import { chatFetch } from "./src/chat.mjs"
import {
  classifyCredential,
  completeEmailSignIn,
  completePhoneSignIn,
  requestEmailCode,
  requestPhoneCode,
  resolveCredential,
  TokenKeeper,
} from "./src/auth.mjs"
import { exchangeToken, isAuthFailure } from "./src/http.mjs"
import { launchBrowserSession, waitForBrowserLogin } from "./src/browser.mjs"
import { buildModelRow, staticModels } from "./src/pure.mjs"
import { loadAccountCatalog, rememberOptions } from "./src/catalog.mjs"
import { readUsage } from "./src/usage.mjs"
import { ICON, NPM } from "./src/identity.mjs"

const REFRESH_LEAD_MS = 5 * 60_000

function buildAuthMethods(site, { overrides, log, browserDeps }) {
  const s = resolveSite(site, overrides)
  const methods = []

  // ① 浏览器一键登录（国内站直开登录页；国际站直拉 Google OAuth，绕开网页端 WebExtendedAPI 限制）
  methods.push({
    type: "oauth",
    label: s.key === "global" ? `浏览器一键登录（Google · 国际站 ${s.host}）` : `浏览器一键登录（${s.short} ${s.host}）`,
    async authorize(_inputs, { signal } = {}) {
      const launch = browserDeps?.launchBrowserSession ?? launchBrowserSession
      const waitLogin = browserDeps?.waitForBrowserLogin ?? waitForBrowserLogin
      let session = null
      let launchError = ""
      try {
        session = await launch(s, { overrides })
      } catch (error) {
        launchError = String(error?.message ?? error)
      }
      return {
        // url 留空：避免 magpie 再用默认浏览器多开一个无 CDP 的标签页
        url: "",
        instructions: launchError
          ? `${launchError}\n请改用下方的「验证码登录」或「粘贴 Cookie 登录」。`
          : s.key === "global"
            ? "已在弹出的独立浏览器窗口打开 Google 授权登录页，完成授权后窗口会自动关闭并完成登录（若 Google 页面受限，请改用下方「邮箱验证码登录」）。"
            : `已在弹出的独立浏览器窗口打开 ${s.webBase}/login，完成手机号登录后窗口会自动关闭并完成授权。`,
        method: "auto",
        opened: Boolean(session),
        async callback(_code, { signal: callbackSignal } = {}) {
          if (!session) return { type: "failed", error: launchError || "无法启动浏览器" }
          try {
            const account = await waitLogin({
              site: s,
              overrides,
              port: session.port,
              isActive: session.isActive,
              getSpawnError: session.getSpawnError,
              signal: callbackSignal ?? signal,
              log,
            })
            log(`浏览器登录成功：${account.accountId}`)
            return { type: "success", ...account }
          } catch (error) {
            const reason = String(error?.message ?? error)
            log(`浏览器登录失败：${reason}`, "warning")
            return { type: "failed", error: reason }
          } finally {
            await session.close()
          }
        },
      }
    },
  })

  if (s.loginMethod === "phone") {
    methods.push({
      type: "oauth",
      label: "Today 手机号验证码登录（国内站）",
      prompts: [
        {
          type: "text",
          key: "phone",
          message: "手机号",
          placeholder: "11 位手机号，或带国家码的 +… 号码",
          validate: (value) => {
            const v = String(value ?? "").replaceAll(/[\s-]/g, "")
            if (!v) return "必填"
            if (/^1[3-9]\d{9}$/.test(v) || /^\+\d{6,15}$/.test(v) || /^86\d{11}$/.test(v)) return undefined
            return "填 11 位大陆手机号，或带国家码的 +… 号码"
          },
        },
      ],
      async authorize(inputs) {
        let phone = ""
        let failure = ""
        try {
          phone = await requestPhoneCode(inputs?.phone, { site: s, overrides })
        } catch (error) {
          failure = String(error?.message ?? error)
        }
        return {
          url: "",
          instructions: failure
            ? `${failure}\n也可以改用「粘贴 Cookie 或 Bearer 登录」。`
            : `验证码已发到 ${phone}，把收到的 6 位数字填在下面。`,
          method: "code",
          placeholder: "6 位短信验证码",
          opened: false,
          async callback(code) {
            if (!phone) return { type: "failed", error: failure || "没有可用的手机号" }
            try {
              const account = await completePhoneSignIn(phone, code, { site: s, overrides })
              log(`登录成功：${account.accountId}`)
              return { type: "success", ...account }
            } catch (error) {
              const reason = String(error?.message ?? error)
              log(`手机验证码登录失败：${reason}`, "warning")
              return { type: "failed", error: reason }
            }
          },
        }
      },
    })
  } else {
    methods.push({
      type: "oauth",
      label: "Today 邮箱验证码登录（国际站 today.ai）",
      prompts: [
        {
          type: "text",
          key: "email",
          message: "邮箱地址",
          placeholder: "you@example.com",
          validate: (value) => {
            const v = String(value ?? "").trim()
            if (!v) return "必填"
            if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return undefined
            return "请输入有效的邮箱地址"
          },
        },
      ],
      async authorize(inputs) {
        let email = ""
        let failure = ""
        try {
          email = await requestEmailCode(inputs?.email, { site: s, overrides })
        } catch (error) {
          failure = String(error?.message ?? error)
        }
        return {
          url: "",
          instructions: failure
            ? `${failure}\n也可以改用「粘贴 today.ai Cookie 或 Bearer 登录」（支持 Google / Apple 网页登录后提取）。`
            : `验证码已发到 ${email}，把邮件里的 6 位数字验证码填在下面。`,
          method: "code",
          placeholder: "6 位邮箱验证码",
          opened: false,
          async callback(otp) {
            if (!email) return { type: "failed", error: failure || "没有可用的邮箱" }
            try {
              const account = await completeEmailSignIn(email, otp, { site: s, overrides })
              log(`登录成功：${account.accountId}`)
              return { type: "success", ...account }
            } catch (error) {
              const reason = String(error?.message ?? error)
              log(`邮箱验证码登录失败：${reason}`, "warning")
              return { type: "failed", error: reason }
            }
          },
        }
      },
    })
  }

  const cookieInstructions =
    s.key === "global"
      ? [
          `在浏览器打开 ${s.webBase}/login 完成登录（邮箱 / Google / Apple 均可），然后：`,
          `  ① 开发者工具 → Application → Cookies → ${s.authBase} 或 ${s.webBase}`,
          "     复制 __Secure-better-auth.session_token=… 或 better-auth.session_token=…",
          "  ② 或直接粘贴有效的 Bearer JWT（仅 1 小时有效，不自动续期）",
          "",
          "推荐使用 Cookie 方式，可自动续期。",
        ].join("\n")
      : [
          `在浏览器打开 ${s.webBase}/login 完成登录，然后：`,
          `  ① 开发者工具 → Application → Cookies → ${s.webBase}`,
          "     把 better-auth.session_token=…（或 __Secure-better-auth.session_token=…）复制过来",
          "  ② 或者在 Console 执行：",
          `     await (await fetch("/api/token",{method:"POST",headers:{"content-type":"application/json"},`,
          `       body:JSON.stringify({audience:"${s.audience}",expiresIn:3600})})).json()`,
          "     把拿到的 token 复制过来（仅 1 小时，不带 Cookie 不会自动续）",
          "",
          "Cookie 方式可长期使用并自动续期，推荐这个。",
        ].join("\n")

  methods.push({
    type: "oauth",
    label: `粘贴 ${s.host} Cookie 或 Bearer`,
    async authorize() {
      return {
        url: "",
        instructions: cookieInstructions,
        method: "code",
        placeholder: "better-auth.session_token=… 或 eyJ…（JWT）",
        opened: false,
        async callback(raw) {
          try {
            const account = await resolveCredential(raw, { site: s, overrides })
            log(`登录成功：${account.accountId}（${classifyCredential(raw).kind}）`)
            return { type: "success", ...account }
          } catch (error) {
            const reason = String(error?.message ?? error)
            log(`Cookie/Bearer 登录失败：${reason}`, "warning")
            return { type: "failed", error: reason }
          }
        },
      }
    },
  })

  return methods
}

export async function createTodayPlugin(site = SITES.cn, ctx = {}, options = {}) {
  const s = resolveSite(site, options?.overrides)
  const settings = {
    isolation: options?.isolation === "main" ? "main" : "task",
    attachments: options?.attachments !== false,
    reasoning: options?.reasoning !== false,
    tools: options?.tools !== false,
    toolSyncDelayMs: Number.isFinite(Number(options?.toolSyncDelayMs))
      ? Math.max(0, Number(options.toolSyncDelayMs))
      : 1_200,
    contextWindow: Number(options?.contextWindow) > 0 ? Math.floor(Number(options.contextWindow)) : 200_000,
  }

  const log = (message, level = "info") => {
    try {
      ctx?.client?.app?.log?.({ service: s.id, level, message })
    } catch {
      // ignore
    }
  }

  const tokens = new TokenKeeper(s, options?.overrides)

  const fallbackModels = () =>
    staticModels(s, {
      npm: NPM,
      contextWindow: settings.contextWindow,
      attachments: settings.attachments,
      reasoning: settings.reasoning,
      tools: settings.tools,
    })

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[s.id] ??= {
        name: s.name,
        npm: NPM,
        api: s.apiBase,
        models: fallbackModels(),
      }
      cfg.provider[s.id].models ??= fallbackModels()
    },

    auth: {
      provider: s.id,
      icon: ICON,
      maxConcurrency: 2,
      refreshLead: REFRESH_LEAD_MS,
      methods: buildAuthMethods(s, { overrides: options?.overrides, log, browserDeps: options?.browserDeps }),

      async refresh(auth) {
        if (!auth?.refresh) return undefined
        try {
          const exchanged = await exchangeToken(auth.refresh, { site: s, overrides: options?.overrides })
          return { access: exchanged.token, expires: exchanged.expires }
        } catch (error) {
          if (isAuthFailure(error)) {
            throw Object.assign(new Error(String(error?.message ?? `${s.name} 登录已失效，请重新登录`)), {
              signIn: "expired",
            })
          }
          throw error
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        if (!auth) return {}

        const first = await tokens.tokenFor(auth).catch((error) => {
          log(`取 token 失败：${error?.message ?? error}`, "warning")
          return null
        })
        if (!first) return {}

        return {
          baseURL: `${s.apiBase}/plugin`,
          apiKey: "today-account",
          headers: {
            "user-agent": `TodayDesktop/1.24.0 (web)`,
            "x-app-version": APP_VERSION,
          },

          async fetch(input, init) {
            const fresh = await getAuth()
            let current = null
            try {
              current = fresh ? await tokens.tokenFor(fresh) : null
            } catch (error) {
              if (isAuthFailure(error)) {
                return jsonError(401, String(error?.message ?? error), "session_expired", {
                  "x-magpie-sign-in": "expired",
                })
              }
              if (error?.bareAuth) {
                return jsonError(401, String(error?.message ?? error), "upstream_error", {
                  "x-magpie-sign-in": "kept",
                })
              }
              const status = Number(error?.status) >= 500 ? 503 : 502
              return jsonError(status, String(error?.message ?? error), "upstream_unavailable")
            }
            if (!current?.token) {
              return jsonError(401, `${s.name} 未登录：没有可用的凭据`, "sign_in_required")
            }

            const response = await chatFetch({
              site: s,
              overrides: options?.overrides,
              input,
              init,
              token: current.token,
              deviceId: current.deviceId,
              accountKey: current.account || auth.uid || "",
              mainConversationId: current.mainConversationId || "",
              isolation: settings.isolation,
              attachments: settings.attachments,
              reasoning: settings.reasoning,
              tools: settings.tools,
              toolSyncDelayMs: settings.toolSyncDelayMs,
              log,
            })

            const signInHeader = response.headers.get("x-magpie-sign-in")
            if (response.status === 401 && !signInHeader) {
              const headers = new Headers(response.headers)
              headers.set("x-magpie-sign-in", "expired")
              return new Response(response.body, { status: 401, headers })
            }
            return response
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth) return { error: "未登录", windows: [] }
        let current
        try {
          current = await tokens.tokenFor(auth)
        } catch (error) {
          return { error: String(error?.message ?? error), windows: [] }
        }
        try {
          return await readUsage({
            site: s,
            overrides: options?.overrides,
            token: current.token,
            deviceId: current.deviceId,
          })
        } catch (error) {
          if (isAuthFailure(error)) return { error: "登录已失效，请重新登录", windows: [], signIn: "expired" }
          return { error: String(error?.message ?? error), windows: [] }
        }
      },
    },

    provider: {
      id: s.id,

      async models(_provider, { auth } = {}) {
        const fallback = fallbackModels()
        if (!auth) return fallback

        let current
        try {
          current = await tokens.tokenFor(auth)
        } catch {
          return fallback
        }

        try {
          const parsed = await loadAccountCatalog({
            site: s,
            overrides: options?.overrides,
            token: current.token,
            deviceId: current.deviceId,
          })
          if (!parsed) return fallback

          const accountKey = current.account || auth.uid || ""
          rememberOptions(accountKey, parsed, s.id)

          const out = {}
          for (const o of parsed.options) {
            if (o.disabled) continue
            out[o.id] = buildModelRow({
              id: o.id,
              name: o.name,
              apiUrl: s.apiBase,
              npm: NPM,
              contextWindow: settings.contextWindow,
              attachments: settings.attachments,
              reasoning: settings.reasoning,
              tools: settings.tools,
            })
          }
          log(
            `已加载 ${s.name} 模型目录（来源=${parsed.source ?? "unknown"}，总计=${parsed.options.length}，可用=${Object.keys(out).length}）`,
            "debug",
          )
          return Object.keys(out).length > 0 ? out : fallback
        } catch (error) {
          if (isAuthFailure(error)) {
            throw Object.assign(new Error(`${s.name} 登录已失效，请重新登录`), { signIn: "expired" })
          }
          return fallback
        }
      },
    },

    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== s.id || !input?.sessionID) return
      output.headers["x-today-session"] = String(input.sessionID).slice(0, 128)
    },
  }
}

export const TodayPlugin = async (ctx = {}, options = {}) => createTodayPlugin(SITES.cn, ctx, options)
export const TodayGlobalPlugin = async (ctx = {}, options = {}) => createTodayPlugin(SITES.global, ctx, options)

function jsonError(status, message, code, headers = {}) {
  return new Response(JSON.stringify({ error: { message, type: "upstream_error", code, status } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

export const _internal = {
  SITES,
  NPM,
  ICON,
  resolveSite,
  staticModels,
  createTodayPlugin,
}
