// Today AI · 额度卡片（GET /v1/pricing/status → magpie usage）

import { fetchPricingResets, fetchPricingStatus } from "./http.mjs"
import { SITES } from "./sites.mjs"

export async function readUsage({ site = SITES.cn, overrides, token, deviceId, signal }) {
  let status
  try {
    status = await fetchPricingStatus({ site, overrides, token, deviceId, signal })
  } catch (error) {
    return { error: `读不到套餐状态：${error?.message ?? error}`, windows: [] }
  }

  const plan = planLabel(status)
  const until = status?.entitlementEndsAt || status?.currentPeriodEndAt || status?.trialEndsAt || undefined
  const windows = windowsFromStatus(status)

  let resets
  try {
    const r = await fetchPricingResets({ site, overrides, token, deviceId, signal })
    resets = resetsFromPayload(r)
  } catch {
    resets = undefined
  }
  const renew = renewFromStatus(status)

  return {
    plan,
    until,
    ...(renew ? { renew } : {}),
    windows,
    ...(resets ? { resets } : {}),
  }
}

// 续订结论只看 subscriptionState：只有确实在续订的订阅才报 auto；
// none（如手动发放/内部 Pro）、cancel*、expired 等都是 off。
// 未知/缺失状态不报，免得把没有订阅的账号显示成自动续费。
export function renewFromStatus(status) {
  const state = String(status?.subscriptionState ?? "").trim().toLowerCase()
  if (!state) return undefined
  return /^(active|trialing|renewing)$/.test(state) ? "auto" : "off"
}

// /v1/pricing/resets 的当前形状是 { items: [{ resetId, expiresAt }], totalCount, paging }；
// 旧形状是 { remaining } / { count }。重置卡是可用的手动重置机会（一次性的
// 额度刷新资源），不是自动刷新窗口。count 取 totalCount（分页时也准）；
// 只有全部卡片都列出且都带真实到期时间时才给 until/each，2199-12-31 这类
// “永不过期”哨兵（实测值 2199-12-31T15:59:59Z）不算到期日。
export function resetsFromPayload(r) {
  if (!r || typeof r !== "object") return undefined
  const items = Array.isArray(r.items) ? r.items : []
  const n = Number(r.totalCount ?? r.remaining ?? r.count ?? (Array.isArray(r.items) ? items.length : NaN))
  if (!Number.isFinite(n) || n < 0) return undefined
  const out = { count: n }
  const complete = items.length === n && r?.paging?.hasMore !== true
  const expiries = items
    .map((item) => Date.parse(String(item?.expiresAt ?? "").trim()))
    .filter((t) => Number.isFinite(t) && t < Date.UTC(2100, 0, 1))
    .map((t) => new Date(t).toISOString())
    .sort()
  if (complete && n > 0 && expiries.length === n) {
    out.until = expiries[0]
    out.each = expiries.map((until) => ({ until }))
  }
  return out
}

function planLabel(status) {
  const title = String(status?.display?.title ?? "").trim()
  if (title) return title
  const plan = String(status?.plan ?? "").trim()
  if (!plan) return undefined
  return plan.replace(/^./, (c) => c.toUpperCase())
}

export function windowsFromStatus(status) {
  const usage = status?.usage
  const windows = []

  const progress = Number(usage?.progress)
  if (Number.isFinite(progress)) {
    windows.push({
      name: String(usage?.title ?? "").trim() || "用量",
      used: clampPercent(progress),
      ...(String(usage?.progressText ?? "").trim() ? { display: String(usage.progressText).trim() } : {}),
      ...(usage?.resetAt ? { resetsAt: usage.resetAt } : {}),
      ...(usage?.period === "monthly" ? { span: 2_592_000 } : {}),
    })
  }

  const items = Array.isArray(usage?.breakdown?.items)
    ? usage.breakdown.items
    : Array.isArray(usage?.items)
      ? usage.items
      : []
  for (const item of items) {
    const used = Number(item?.usedPercent)
    if (!Number.isFinite(used)) continue
    windows.push({
      name: String(item?.display?.title ?? item?.key ?? "").trim() || "额度",
      used: clampPercent(used),
      aside: true,
      ...(String(item?.display?.percentText ?? "").trim()
        ? { display: String(item.display.percentText).trim() }
        : {}),
    })
  }

  if (windows.length === 0) {
    const label = String(usage?.display?.remainingLabel ?? "").trim()
    const remaining = String(usage?.display?.remainingPercentText ?? "").trim()
    const totalUsed = String(usage?.display?.totalUsedText ?? "").trim()
    if (remaining || totalUsed) {
      windows.push({
        name: label || "额度",
        used: usedFromRemaining(remaining),
        ...(totalUsed ? { display: totalUsed } : {}),
        aside: true,
      })
    }
  }

  if (windows.length === 0 && isExhausted(status)) {
    windows.push({ name: "额度", used: 100, display: "已用尽" })
  }

  return windows
}

function clampPercent(n) {
  if (!Number.isFinite(n)) return 0
  if (n < 0) return 0
  return Math.round(n * 10) / 10
}

function usedFromRemaining(text) {
  const m = String(text ?? "").match(/(-?\d+(?:\.\d+)?)\s*%/)
  if (!m) return 0
  const remaining = Number(m[1])
  if (!Number.isFinite(remaining)) return 0
  return clampPercent(100 - remaining)
}

function isExhausted(status) {
  const state = String(status?.serviceState ?? status?.accessPhase ?? "").toLowerCase()
  if (/exhaust|limit|blocked/.test(state)) return true
  const used = Number(status?.usage?.usedPercent)
  return Number.isFinite(used) && used >= 100
}
