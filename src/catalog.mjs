// Today AI · 按站点 + 账号的档位目录（实时从 /v1/pricing/status 读取，不硬编码）

const TTL_MS = 10 * 60_000

/** `${siteId}\n${accountKey}` → { fetchedAt, selected, options } */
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
        name: title && title.toLowerCase() !== "model" ? `${title} (${id})` : id,
        title: title || id,
        subtitle: "",
        disabled: false,
      })
    }
  }
  if (options.length === 0) return null
  return { selected, options }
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
 * magpie 模型 id → Today optionId。
 * 支持 slug、原始 optionId、带 provider 前缀（today/glm-5.4 或 today-global/…）。
 */
export function optionIdForModel(model, accountKey, siteId = "today") {
  const raw = String(model ?? "").trim()
  if (!raw) return null
  const slash = raw.lastIndexOf("/")
  const bare = (slash >= 0 ? raw.slice(slash + 1) : raw).trim().toLowerCase()
  const hit = optionsFor(accountKey, siteId)
  if (hit) {
    for (const o of hit.options) {
      if (o.id.toLowerCase() === bare || o.optionId.toLowerCase() === bare) return o.optionId
    }
    if (bare === "default" || bare === "balanced") return hit.selected || null
  }
  if (/^(mode|model)\.[a-z0-9._-]+$/i.test(raw)) return raw
  return null
}

export function resetCatalog() {
  registry.clear()
}
