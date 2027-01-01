// 额度卡片：重置卡计数/到期、续订结论、窗口映射（不联网）。

import assert from "node:assert/strict"
import { test } from "node:test"

import { renewFromStatus, resetsFromPayload, windowsFromStatus } from "../src/usage.mjs"

test("resetsFromPayload reads the current {items,totalCount} shape", () => {
  const live = {
    items: [{ resetId: "r1", expiresAt: "2199-12-31T15:59:59Z" }],
    totalCount: 1,
    observedAt: "2026-12-31T19:00:10Z",
    paging: { nextCursor: null, hasMore: false },
  }
  // 2199-12-31 是“永不过期”哨兵：只报数量，不报到期日。
  assert.deepEqual(resetsFromPayload(live), { count: 1 })
})

test("resetsFromPayload lists real expiries soonest first when every card is present", () => {
  const r = {
    items: [
      { resetId: "b", expiresAt: "2027-02-01T08:00:00+08:00" },
      { resetId: "a", expiresAt: "2027-01-15T00:00:00Z" },
    ],
    totalCount: 2,
    paging: { hasMore: false },
  }
  assert.deepEqual(resetsFromPayload(r), {
    count: 2,
    until: "2027-01-15T00:00:00.000Z",
    each: [{ until: "2027-01-15T00:00:00.000Z" }, { until: "2027-02-01T00:00:00.000Z" }],
  })
})

test("resetsFromPayload keeps the older {remaining}/{count} shapes", () => {
  assert.deepEqual(resetsFromPayload({ remaining: 2 }), { count: 2 })
  assert.deepEqual(resetsFromPayload({ count: 0 }), { count: 0 })
  assert.equal(resetsFromPayload(null), undefined)
  assert.equal(resetsFromPayload({}), undefined)
})

test("resetsFromPayload trusts totalCount and omits partial expiry lists", () => {
  assert.deepEqual(
    resetsFromPayload({
      items: [{ resetId: "a", expiresAt: "2027-01-15T00:00:00Z" }],
      totalCount: 5,
      paging: { hasMore: true },
    }),
    { count: 5 },
  )
})

test("renewFromStatus only reports auto for a renewing subscription", () => {
  assert.equal(renewFromStatus({ subscriptionState: "active" }), "auto")
  assert.equal(renewFromStatus({ subscriptionState: "trialing" }), "auto")
  assert.equal(renewFromStatus({ subscriptionState: "none" }), "off")
  assert.equal(renewFromStatus({ subscriptionState: "canceled" }), "off")
  assert.equal(renewFromStatus({ subscriptionState: "expired" }), "off")
  assert.equal(renewFromStatus({}), undefined)
})

test("windowsFromStatus maps the monthly plan window and keeps breakdown items aside", () => {
  const w = windowsFromStatus({
    usage: {
      period: "monthly",
      title: "用量",
      progress: 13,
      progressText: "剩余 87%",
      resetAt: "2027-01-29T04:59:36.703Z",
      breakdown: {
        items: [
          { key: "tasks", usedPercent: 5, display: { title: "复杂任务", percentText: "5%" } },
          { key: "cloud_computer", usedPercent: 1, display: { title: "云电脑", percentText: "1%" } },
        ],
      },
    },
  })
  assert.deepEqual(w[0], {
    name: "用量",
    used: 13,
    display: "剩余 87%",
    resetsAt: "2027-01-29T04:59:36.703Z",
    span: 2_592_000,
  })
  assert.deepEqual(w[1], { name: "复杂任务", used: 5, aside: true, display: "5%" })
  assert.deepEqual(w[2], { name: "云电脑", used: 1, aside: true, display: "1%" })
})
