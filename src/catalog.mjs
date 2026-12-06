// Today AI · 按站点 + 账号的档位目录
//
// 优先读取 v2 模型服务目录（GET /v1/model-services/catalog + /v1/model-services/selection + 自定义模型），
// 服务端不支持或返回空时自动回退到 v1 GET /v1/pricing/status 的 modelOptions，不硬编码模型列表。

import {
  fetchCustomModelConfigs,
  fetchModelServicesCatalog,
  fetchModelServicesSelection,
  fetchPricingStatus,
} from "./http.mjs"
import { SITES } from "./sites.mjs"

const TTL_MS = 10 * 60_000

/** `${siteId}\n${accountKey}` → { fetchedAt, source, selected, options } */
const registry = new Map()

function scopeKey(accountKey, siteId = "today") {
  return `${siteId}\n${String(accountKey ?? "")}`
}

/** 去掉 optionId 分组前缀：model.glm-5.4 → glm-5.4 */
export function slugOfOption(optionId) {
  const s = String(optionId ?? "").trim()
  if (!s) return ""
  const dot = s.indexOf(".")
  return dot > 0 ? s.slice(dot + 1) : s
}

/**
 * 把 v2 /v1/model-services/catalog（+ /selection + /custom-models/configs）折成统一目录。
 * 兼容直接传 data 层或外层 { success, data } 包裹。
 */
export function optionsFromModelServices(catalogPayload, selectionPayload = null, customConfigs = []) {
  const catalog = catalogPayload?.data ?? catalogPayload
  if (!catalog || typeof catalog !== "object") return null

  const selData = selectionPayload?.data ?? selectionPayload
  let selected = String(selData?.selection?.optionId ?? "").trim()

  const options = []
  const seenIds = new Set()
  const seenOptionIds = new Set()

  const officialItems = Array.isArray(catalog?.official?.items) ? catalog.official.items : []
  for (const item of officialItems) {
    const optionId = String(item?.optionId ?? item?.id ?? "").trim()
    if (!optionId || seenOptionIds.has(optionId)) continue
    const id = slugOfOption(optionId)
    if (!id || seenIds.has(id)) continue

    const title = String(item?.name ?? item?.display?.title ?? "").trim()
    const tagTexts = Array.isArray(item?.tags)
      ? item.tags.map((t) => String(t?.text ?? "").trim()).filter(Boolean)
      : []
    const subtitle = tagTexts.join(" · ")
    const publisher = String(item?.publisher?.name ?? "").trim()

    seenOptionIds.add(optionId)
    seenIds.add(id)
    options.push({
      id,
      optionId,
      providerId: "",
      type: "official",
      name: title ? `${title}${subtitle ? `（${subtitle}）` : ""}` : id,
      title,
      subtitle,
      publisher,
      disabled: item?.disabled === true,
    })
  }

  const configs = Array.isArray(customConfigs) ? customConfigs : []
  for (const cfg of configs) {
    const providerId = String(cfg?.provider?.providerId ?? "").trim()
    const providerName = String(cfg?.provider?.name ?? "").trim()
    const models = Array.isArray(cfg?.models) ? cfg.models : []
    for (const m of models) {
      const optionId = String(m?.optionId ?? "").trim()
      if (!optionId || seenOptionIds.has(optionId)) continue
      const modelId = String(m?.modelId ?? "").trim()
      let id = modelId || slugOfOption(optionId)
      if (!id) continue
      if (seenIds.has(id)) id = slugOfOption(optionId)
      if (!id || seenIds.has(id)) continue

      const title = String(m?.name ?? modelId ?? id).trim()
      seenOptionIds.add(optionId)
      seenIds.add(id)
      if (m?.isSelected === true && !selected) selected = optionId
      options.push({
        id,
        optionId,
        providerId,
        type: "custom",
        name: providerName ? `${title}（${providerName}）` : title,
        title,
        subtitle: providerName,
        publisher: providerName,
        disabled: false,
      })
    }
  }

  if (options.length === 0) return null
  if (!selected) {
    const firstEnabled = options.find((o) => !o.disabled)
    if (firstEnabled) selected = firstEnabled.optionId
  }
  return { source: "model-services", selected, options }
}

/** 把 /v1/pricing/status 的 modelOptions 折成目录（兼容 v1 options[] 与 options=null 仅含 selectedOptionId） */
export function optionsFromStatus(payload) {
  const data = payload?.data ?? payload
  const opts = data?.status?.modelOptions ?? data?.modelOptions
  if (!opts || typeof opts !== "object") return null
  const selected = String(opts.selectedOptionId ?? "").trim()
  const options = []
  if (Array.isArray(opts.options)) {
    for (const o of opts.options) {
      const optionId = String(o?.id ?? "").trim()
      if (!optionId) continue
      const id = slugOfOption(optionId)
      if (!id) continue
      const title = String(o?.display?.title ?? "").trim()
      const subtitle = String(o?.display?.subtitle ?? "").trim()
      options.push({
        id,
        optionId,
        providerId: "",
        type: "official",
        name: title ? `${title}${subtitle ? `（${subtitle}）` : ""}` : id,
        title,
        subtitle,
        disabled: o?.disabled === true,
      })
    }
  }
  if (options.length === 0 && selected) {
    const id = slugOfOption(selected)
    if (id) {
      const title = String(opts?.display?.title ?? "").trim()
      options.push({
        id,
        optionId: selected,
        providerId: "",
        type: "official",
        name: title && title.toLowerCase() !== "model" ? `${title} (${id})` : id,
        title: title || id,
        subtitle: "",
        disabled: false,
      })
    }
  }
  if (options.length === 0) return null
  return { source: "pricing", selected, options }
}

/**
 * 拉取账号实时模型目录：
 *   1. 先拉 v2 /v1/model-services/catalog + /selection（+ 自定义模型，失败不影响官方列表）；
 *      国际站 today.ai 在 pricing/status 里 modelOptions.options 为 null，全部官方模型均由此返回。
 *   2. 若 v2 接口返回空或不可用（非 401），自动回退到 v1 /v1/pricing/status。
 */
export async function loadAccountCatalog({ site = SITES.cn, overrides, token, deviceId, signal }) {
  try {
    const [catalog, selection, customConfigs] = await Promise.all([
      fetchModelServicesCatalog({ site, overrides, token, deviceId, signal }),
      fetchModelServicesSelection({ site, overrides, token, deviceId, signal }).catch(() => null),
      fetchCustomModelConfigs({ site, overrides, token, deviceId, signal }).catch(() => []),
    ])
    const parsed = optionsFromModelServices(catalog, selection, customConfigs)
    if (parsed && parsed.options.length > 0) return parsed
  } catch (error) {
    if (Number(error?.status) === 401) throw error
    // 非 401（如 404/405/501/暂不可用）回退到 /v1/pricing/status
  }

  const status = await fetchPricingStatus({ site, overrides, token, deviceId, signal })
  return optionsFromStatus({ data: { status } })
}

export function rememberOptions(accountKey, parsed, siteId = "today") {
  if (!accountKey || !parsed) return
  registry.set(scopeKey(accountKey, siteId), { fetchedAt: Date.now(), ...parsed })
}

export function optionsFor(accountKey, siteId = "today") {
  return registry.get(scopeKey(accountKey, siteId)) ?? null
}

export function isFresh(accountKey, siteId = "today") {
  const hit = registry.get(scopeKey(accountKey, siteId))
  return Boolean(hit && Date.now() - hit.fetchedAt < TTL_MS)
}

/**
 * magpie 模型 id → { optionId, providerId, source }。
 * 支持 slug、原始 optionId、带 provider 前缀（today/glm-5.4 或 today-global/gpt-6-luna）。
 */
export function optionEntryForModel(model, accountKey, siteId = "today") {
  const raw = String(model ?? "").trim()
  if (!raw) return null
  const slash = raw.lastIndexOf("/")
  const bare = (slash >= 0 ? raw.slice(slash + 1) : raw).trim().toLowerCase()
  const hit = optionsFor(accountKey, siteId)
  if (hit) {
    const source = hit.source || "model-services"
    for (const o of hit.options) {
      if (o.id.toLowerCase() === bare || o.optionId.toLowerCase() === bare) {
        return { optionId: o.optionId, providerId: o.providerId || "", source }
      }
    }
    if ((bare === "default" || bare === "balanced") && hit.selected) {
      const selectedItem = hit.options.find((o) => o.optionId === hit.selected)
      return { optionId: hit.selected, providerId: selectedItem?.providerId || "", source }
    }
  }
  if (/^(mode|model)\.[a-z0-9._-]+$/i.test(raw) || /^custom\.[a-zA-Z0-9._-]+$/i.test(raw)) {
    return { optionId: raw, providerId: "", source: hit?.source || "model-services" }
  }
  return null
}

/**
 * magpie 模型 id → Today optionId。
 */
export function optionIdForModel(model, accountKey, siteId = "today") {
  return optionEntryForModel(model, accountKey, siteId)?.optionId ?? null
}

export function resetCatalog() {
  registry.clear()
}
