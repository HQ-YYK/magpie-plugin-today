// Today AI · 会话隔离（站点 + 账号 + magpie session → Today task conversation）

const TTL_MS = 7 * 24 * 3600_000
const MAX_ENTRIES = 200

/** `${siteId}\n${accountKey}\n${sessionKey}` → { conversationId, taskId, at } */
const bySession = new Map()

function keyOf(accountKey, sessionKey, siteId = "today") {
  return `${siteId}\n${accountKey ?? ""}\n${sessionKey ?? ""}`
}

export function conversationOf(accountKey, sessionKey, siteId = "today") {
  const key = keyOf(accountKey, sessionKey, siteId)
  const hit = bySession.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > TTL_MS) {
    bySession.delete(key)
    return null
  }
  return hit
}

export function rememberConversation(accountKey, sessionKey, { conversationId, taskId }, siteId = "today") {
  if (!conversationId) return null
  const key = keyOf(accountKey, sessionKey, siteId)
  const value = { conversationId, taskId: taskId ?? null, at: Date.now() }
  bySession.delete(key)
  bySession.set(key, value)
  while (bySession.size > MAX_ENTRIES) {
    const oldest = bySession.keys().next().value
    bySession.delete(oldest)
  }
  return value
}

export function forgetConversation(accountKey, sessionKey, siteId = "today") {
  bySession.delete(keyOf(accountKey, sessionKey, siteId))
}

export function resetSessions() {
  bySession.clear()
}

export function sessionCount() {
  return bySession.size
}
