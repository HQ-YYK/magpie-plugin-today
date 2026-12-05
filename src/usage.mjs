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
    if (r && Number(r.remaining ?? r.count ?? NaN) >= 0) {
      resets = { count: Number(r.remaining ?? r.count) }
    }
  } catch {
    resets = undefined
  }

  return {
    plan,
    until,
    renew: /cancel/i.test(String(status?.subscriptionState ?? "")) ? "off" : "auto",
    windows,
    ...(resets ? { resets } : {}),
  }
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
