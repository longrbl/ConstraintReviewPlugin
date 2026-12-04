import type { Plugin } from "@opencode/plugin"
import type { OpenCodeEvent } from "@opencode/client"
import type { SessionIdle } from "@opencode/plugin/promise/session"
import { REVIEW_TIMEOUT } from "./core.js"
import { REVIEWER } from "./reviewer.js"
import { CONTEXT_REVIEWER } from "./context-review.js"

export const ACTIVITY_EVENTS = [
  "session.created", "session.execution.started", "session.execution.succeeded",
  "session.execution.failed", "session.execution.interrupted", "experimental.job.updated",
  "session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled",
] as const
export type ActivityEvent = Extract<OpenCodeEvent, { type: typeof ACTIVITY_EVENTS[number] }>
type State = { version: number; verified?: number; known: boolean; background: boolean; inbox: Set<string> }

// 静止凭据只由完整 idle 快照 + SDK wait 屏障建立；手动点击永不等待后台补跑。
export function createActivity(ctx: Plugin.Context) {
  const states = new Map<string, State>(), parents = new Map<string, string | undefined>()
  const independent = new Set<string>(), pending = new Set<Promise<unknown>>()
  const controllers = new Set<AbortController>()
  let failed = false
  const state = (id: string): State => {
    let value = states.get(id)
    if (!value) { value = { version: 0, known: false, background: false, inbox: new Set() }; states.set(id, value) }
    return value
  }
  const invalidate = (id: string) => { const value = state(id); value.version++; value.verified = undefined }
  const current = (id: string, ticket: number) => {
    const value = states.get(id)
    return !failed && !!value && value.known && !value.background && !value.inbox.size
      && value.version === ticket && value.verified === ticket
  }
  const scopes = async () => { while (pending.size) await Promise.all([...pending]) }
  const fence = (id: string): Promise<string[]> => {
    if (independent.has(id)) return Promise.resolve([])
    // 已知父链在首次 await 前失效；未知归属必须在 confirm 中等待解析，不能误撤销其它项目票据。
    const touched = new Set<string>(), seen = new Set<string>()
    for (let next: string | undefined = id; next && !seen.has(next); next = parents.get(next)) {
      seen.add(next)
      if (states.has(next)) { invalidate(next); touched.add(next) }
    }
    const operation = (async () => {
      const chain = new Set<string>()
      for (let next: string | undefined = id; next; ) {
        if (chain.has(next) || chain.size >= 64) throw new Error("活动会话父链无效")
        chain.add(next)
        const info = await ctx.session.get({ sessionID: next })
        if ([REVIEWER, CONTEXT_REVIEWER].includes(info.agent ?? "")) {
          independent.add(info.id)
          return []
        }
        parents.set(next, info.parentID)
        if (states.has(next) && !touched.has(next)) { invalidate(next); touched.add(next) }
        next = info.parentID
      }
      return [...touched]
    })()
    pending.add(operation)
    void operation.finally(() => pending.delete(operation)).catch(() => {})
    return operation
  }
  const tree = async (id: string) => {
    const result = new Set([id])
    for (const parentID of result) {
      let cursor: string | undefined
      do {
        const page = await ctx.session.list({ parentID, cursor, limit: 100 })
        for (const child of page.data) {
          if (child.parentID !== parentID || result.has(child.id) || result.size >= 1000)
            throw new Error("委派会话树不完整或超过核验上限")
          if ([REVIEWER, CONTEXT_REVIEWER].includes(child.agent ?? "")) continue
          parents.set(child.id, parentID)
          result.add(child.id)
        }
        if (page.cursor.next && page.cursor.next === cursor) throw new Error("委派会话分页未前进")
        cursor = page.cursor.next ?? undefined
      } while (cursor)
    }
    return result
  }
  return {
    current,
    fail() { failed = true },
    independent(id: string) { independent.add(id); parents.set(id, undefined) },
    async confirm(id: string, ticket: number) { await scopes(); return current(id, ticket) },
    async readTicket(id: string): Promise<number | undefined> {
      state(id)
      await scopes()
      const value = state(id)
      return current(id, value.version) ? value.version : undefined
    },
    async begin(id: string) { return fence(id) },
    async event(event: ActivityEvent): Promise<string[]> {
      const id = event.type === "experimental.job.updated" ? event.data.info.sessionID : event.data.sessionID
      if (event.type === "session.created") {
        parents.set(id, event.data.parentID)
        if ([REVIEWER, CONTEXT_REVIEWER].includes(event.data.agent ?? "")) independent.add(id)
      }
      const affected = await fence(id)
      for (const target of affected) {
        const value = state(target)
        if (event.type === "experimental.job.updated") value.background = true
        if (event.type === "session.inbox.enqueued") value.inbox.add(event.data.inboxID)
        if (event.type === "session.inbox.delivered" || event.type === "session.inbox.cancelled")
          value.inbox.delete(event.data.inboxID)
      }
      return affected
    },
    async idle(event: SessionIdle): Promise<string[]> {
      if (independent.has(event.sessionID)) return []
      state(event.sessionID)
      const operation = fence(event.sessionID)
      const version = state(event.sessionID).version
      const affected = await operation
      const value = state(event.sessionID)
      if (value.version !== version) return affected
      // 子会话 idle 不能清空父会话的后台清单；父必须自行提供完整快照。
      value.known = true
      value.background = event.background.length > 0
      value.inbox.clear()
      return affected
    },
    async settle(id: string): Promise<void> {
      await scopes()
      const value = state(id), version = value.version
      if (failed || !value.known || value.background || value.inbox.size) return
      const controller = new AbortController()
      controllers.add(controller)
      const timer = setTimeout(() => controller.abort(), REVIEW_TIMEOUT)
      try {
        const before = await tree(id)
        await Promise.race([
          Promise.all([...before].map(sessionID => ctx.session.wait({ sessionID }, { signal: controller.signal }))),
          new Promise<void>(resolve => controller.signal.addEventListener("abort", () => resolve(), { once: true })),
        ])
        const after = await tree(id)
        if (before.size !== after.size || [...after].some(sessionID => !before.has(sessionID))) return
        for (const sessionID of after) {
          const info = await ctx.session.get({ sessionID })
          if (info.time.busy && info.time.busy > (info.time.idle ?? 0)) return
        }
        await scopes()
        if (!controller.signal.aborted && !failed && version === value.version && !value.background && !value.inbox.size)
          value.verified = version
      } finally { clearTimeout(timer); controllers.delete(controller) }
    },
    dispose() { failed = true; for (const controller of controllers) controller.abort(); controllers.clear() },
  }
}
