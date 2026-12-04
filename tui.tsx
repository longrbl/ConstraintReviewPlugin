import { Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { PlanReview } from "./rpc.js"
import type { Catalog, InputState, ModelChoice, ModelOption, NamedConstraint, Proposal, ReviewMode, ReviewResult } from "./contracts.js"

type Draft = { id?: string; expectedVersion?: number; name: string; text: string }
const draftOf = (item: NamedConstraint): Draft => ({
  id: item.id, expectedVersion: item.version, name: item.name, text: item.text,
})
const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
const sameDirectory = (left: string, right: string) =>
  left.replaceAll("\\", "/").toLowerCase() === right.replaceAll("\\", "/").toLowerCase()
const labels: Record<ReviewResult["status"], string> = {
  running: "审查中", passed: "已通过", failed: "未通过", blocked: "暂不可审查", cancelled: "已取消",
}
const reviewerAgent = (mode: ReviewMode) => mode === "code" ? "apple-plan-reviewer" : "apple-context-reviewer"
// 同轮终态优先；服务端序号用于抵御同毫秒及跨传输的乱序快照。
const latestResult = (current: ReviewResult | undefined, next: ReviewResult): ReviewResult => {
  if (!current || current.runID !== next.runID) return next
  const review = (() => {
    if (current.status !== "running" && next.status === "running") return current
    if (current.status === "running" && next.status !== "running") return next
    if (current.status === "cancelled") return current
    if (current.progress && next.progress) {
      if (next.progress.sequence !== current.progress.sequence)
        return next.progress.sequence > current.progress.sequence ? next : current
      if (next.progress.updatedAt !== current.progress.updatedAt)
        return next.progress.updatedAt > current.progress.updatedAt ? next : current
    } else if (current.progress && !next.progress && next.status === "running") return current
    if (current.status !== "running" && next.finishedAt <= current.finishedAt) return current
    return next
  })()
  // 发送回执不随旧审查失效而丢失；尤其不能把 sent/uncertain 降回可重复发送。
  const order = { rejected: 0, sending: 1, uncertain: 2, sent: 3 }
  let handoff = current.handoff
  if (next.handoff && (!handoff || order[next.handoff.status] > order[handoff.status]
    || (next.handoff.status === handoff.status && next.handoff.updatedAt > handoff.updatedAt))) handoff = next.handoff
  return handoff === review.handoff ? review : { ...review, handoff }
}

export default Plugin.define({
  id: "plan-review.tui",
  setup(context) {
    const [result, setResult] = createSignal<ReviewResult>()
    const [pendingReview, setPendingReview] = createSignal<number>()
    const [opening, setOpening] = createSignal<number>()
    const [cancelling, setCancelling] = createSignal<number>()
    const [handoffPending, setHandoffPending] = createSignal<number>()
    const [expanded, setExpanded] = createSignal(true)
    const [hasError, setHasError] = createSignal(false)
    const [epoch, setEpoch] = createSignal(0)
    const [revision, setRevision] = createSignal(0)
    const [inputLock, setInputLock] = createSignal<InputState>({ locked: false })
    let inputVersion = 0 // 广播先于快照返回时，旧快照不能覆盖较新状态。
    const endedInputs = new Map<string, true>()
    const instanceID = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    let disposed = false
    let owner = 0
    let actionOwner = 0
    let popupScope = ""
    type Link = { reviewerID: string; targetID: string; runID: string; mode: ReviewMode; directory: string; epoch: number }
    const [link, setLink] = createSignal<Link>()
    const records = new Map<string, ReviewResult>()
    const latest = new Map<string, string>()
    const owned = new Set<string>() // 仅当前 TUI 的 review 响应能写入，导航/查询永不授予取消权。
    let popup: { dirty: () => boolean; close: () => void; restore: () => void; selecting: boolean } | undefined
    const routeID = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }
    const routeSession = () => {
      const id = routeID()
      return id ? context.data.session.get(id) : undefined
    }
    const isReviewer = () => {
      const session = routeSession()
      return Boolean(session && (["apple-plan-reviewer", "apple-context-reviewer"].includes(session.agent ?? "")
        || session.metadata?.source === "apple.plan-review"))
    }
    const directory = () => {
      return routeSession()?.location.directory ?? context.location?.directory ?? context.data.location.default().directory
    }
    const verifiedLink = () => {
      const value = link()
      const info = routeSession()
      if (!value || !info || value.reviewerID !== routeID() || value.epoch !== epoch()
        || !sameDirectory(value.directory, directory())
        || info.metadata?.source !== "apple.plan-review" || info.metadata?.targetSessionID !== value.targetID
        || info.metadata?.runID !== value.runID) return undefined
      return value
    }
    const linkedReviewer = (next: ReviewResult) => {
      const value = link()
      return Boolean(value && value.epoch === epoch() && sameDirectory(value.directory, directory())
        && value.reviewerID === next.reviewerID && value.targetID === next.sessionID
        && value.runID === next.runID && value.mode === next.mode)
    }
    const sessionID = () => isReviewer() ? verifiedLink()?.targetID : routeSession() ? routeID() : undefined
    const targetKey = (id: string, path = directory(), connection = epoch()) =>
      JSON.stringify([id, path.replaceAll("\\", "/").toLowerCase(), connection])
    const recordKey = (value: ReviewResult, path = directory(), connection = epoch()) =>
      JSON.stringify([targetKey(value.sessionID, path, connection), value.runID])
    const owns = (value: ReviewResult | undefined) => Boolean(value && owned.has(recordKey(value)))
    const busy = () => pendingReview() !== undefined || Boolean(result()?.status === "running" && owns(result()))
    const remember = (next: ReviewResult, path = directory(), connection = epoch(), select = true) => {
      const key = recordKey(next, path, connection)
      const current = latestResult(records.get(key), next)
      if (!records.has(key) && records.size >= 32) records.delete(records.keys().next().value!)
      records.set(key, current)
      const target = targetKey(next.sessionID, path, connection)
      if (select) {
        if (!latest.has(target) && latest.size >= 32) latest.delete(latest.keys().next().value!)
        latest.set(target, key)
      }
      if (sessionID() === next.sessionID && sameDirectory(directory(), path) && epoch() === connection
        && (verifiedLink()?.runID === next.runID || (!isReviewer() && latest.get(target) === key))) setResult(current)
      return current
    }
    const scope = () => {
      const id = sessionID()
      const route = routeID()
      const path = directory()
      const connection = epoch()
      return {
        sessionID: id, routeID: route, directory: path, epoch: connection,
        options: { location: { directory: path } },
        bound: () => !disposed && routeID() === route && sessionID() === id
          && epoch() === connection && sameDirectory(directory(), path),
      }
    }
    const reportError = (action: string, error: unknown, at: ReturnType<typeof scope>, message?: string) => {
      if (!at.bound()) return
      const type = error && typeof error === "object" && "type" in error && typeof error.type === "string"
        ? error.type : "unknown"
      // 不记录 RPC 错误正文，避免服务端错误夹带约束或路径以外的敏感内容。
      console.error(JSON.stringify({
        time: Date.now(), location: "apple.plan-review/tui", instanceID, action,
        scope: { sessionID: at.sessionID, directory: at.directory, epoch: at.epoch }, type,
      }))
      setHasError(true)
      context.ui.toast.show({
        message: message ?? (type === "rpc.unavailable" ? "审查服务尚未就绪，请 /reload 后重试。" : `${action}失败，请重新打开设置或检查插件日志。`),
        variant: "error",
      })
    }
    const clean = () => {
      if (!popup?.dirty()) return true
      context.ui.toast.show({ message: "有未保存的草稿，请先保存，或关闭设置丢弃草稿。", variant: "warning" })
      return false
    }
    // session.sync/status 的普通缓存更新不代表切路由，不能清空正在执行的取消/导航。
    const scopeKey = createMemo(() => JSON.stringify([routeID(), sessionID(), directory().replaceAll("\\", "/").toLowerCase(), epoch()]))
    const releaseInput = (runID: string) => {
      endedInputs.set(runID, true)
      if (endedInputs.size > 200) endedInputs.delete(endedInputs.keys().next().value!)
      if (inputLock().runID === runID) setInputLock({ locked: false })
    }
    const lockInput = (next: InputState) => {
      if (!next.runID || !next.until || next.until <= Date.now() || endedInputs.has(next.runID)) return
      const current = inputLock()
      if (current.runID !== next.runID && current.until && current.until > next.until) return
      setInputLock(next)
    }
    const applyInputResult = (next: ReviewResult) => {
      inputVersion++
      if (next.status !== "running") { releaseInput(next.runID); return }
      lockInput({ locked: true, runID: next.runID, until: next.lockUntil })
    }
    createEffect(() => {
      const lock = inputLock()
      if (!lock.locked || !lock.runID || !lock.until) return
      const timer = setTimeout(() => {
        inputVersion++
        releaseInput(lock.runID!)
      }, Math.max(0, lock.until - Date.now()))
      onCleanup(() => clearTimeout(timer))
    })
    const stopConnection = context.data.on("server.connected", () => {
      owned.clear()
      records.clear()
      latest.clear()
      setEpoch(value => value + 1)
    })
    createEffect(on(scopeKey, () => {
      owner++
      actionOwner++
      setPendingReview(undefined)
      setOpening(undefined)
      setCancelling(undefined)
      setHandoffPending(undefined)
      inputVersion++
      setInputLock({ locked: false })
      const id = sessionID()
      const selected = verifiedLink()
      const key = id ? selected ? JSON.stringify([targetKey(id), selected.runID]) : latest.get(targetKey(id)) : undefined
      const current = key ? records.get(key) : undefined
      setResult(current)
      if (current) applyInputResult(current)
      setHasError(false)
      const physical = JSON.stringify([routeID(), directory().replaceAll("\\", "/").toLowerCase(), epoch()])
      if (physical !== popupScope) popup?.close()
      popupScope = physical
    }))
    createEffect(on(epoch, () => {
      const rpc = context.client.rpc(PlanReview)
      const connection = epoch()
      const stopChanged = rpc.events.on("changed", event => {
        if (disposed || epoch() !== connection) return
        const next = event.data as unknown as { revision: number }
        setRevision(value => Math.max(value, next.revision))
      })
      const stopResult = rpc.events.on("result", event => {
        const next = event.data as unknown as ReviewResult
        if (disposed || epoch() !== connection || next.sessionID !== sessionID()
          || !event.location || !sameDirectory(event.location.directory, directory())) return
        // 提交保护接收其它窗口的广播，但只有 review 响应赋予本窗口取消权。
        applyInputResult(next)
        const current = result()
        const select = !isReviewer() && (!current || current.runID === next.runID
          || (current.status !== "running" && next.status === "running"
            && (!current.progress || !next.progress || next.progress.startedAt >= current.progress.startedAt)))
        remember(next, directory(), connection, select)
        setHasError(false)
      })
      onCleanup(() => { stopChanged(); stopResult() })
    }))
    // 先订阅再读：切回目标或重连只同步状态，绝不自动发起检查。
    createEffect(on(scopeKey, () => {
      const at = scope()
      if (!at.sessionID) return
      const version = inputVersion
      void context.client.rpc(PlanReview).inputState({ sessionID: at.sessionID }, at.options).then(value => {
        if (!at.bound() || version !== inputVersion) return
        const next = value as unknown as InputState
        if (next.locked) lockInput(next)
        else {
          const current = inputLock().runID
          if (current) releaseInput(current)
        }
      }).catch(() => {
        if (!at.bound()) return
        // 读取失败不锁其它会话、不弹启动错误、不无限重试。
        console.error(JSON.stringify({ time: Date.now(), location: "apple.plan-review/tui",
          instanceID, action: "input-state", sessionID: at.sessionID, epoch: at.epoch, type: "snapshot-failed" }))
      })
    }))

    const navigate = (id: string) => {
      if (!context.ui.tabs.enabled() || !context.ui.tabs.focus(id))
        context.ui.router.navigate({ type: "session", sessionID: id })
    }
    const lookup = async (at: ReturnType<typeof scope>, runID?: string) => {
      if (!at.sessionID) return null
      const previous = result()?.runID
      const response = await context.client.rpc(PlanReview).details({
        sessionID: at.sessionID, ...(runID ? { runID } : {}),
      }, at.options) as unknown as { result: ReviewResult | null }
      if (!at.bound()) return null
      const next = response.result
      if (!next) {
        context.ui.toast.show({ message: "当前会话暂无可用审查记录；服务重启后旧记录可能不可用。", variant: "info" })
        return null
      }
      if (next.sessionID !== at.sessionID || (runID && next.runID !== runID))
        throw new Error("审查记录关联不符")
      if (result() && result()?.runID !== next.runID && result()?.runID !== previous) return null
      remember(next, at.directory, at.epoch, !isReviewer())
      return next
    }
    const reviewerMatches = (next: ReviewResult, path: string, strictAgent = true) => {
      const reviewer = context.data.session.get(next.reviewerID)
      const target = context.data.session.get(next.sessionID)
      return Boolean(reviewer && target && !((strictAgent && reviewer.agent !== reviewerAgent(next.mode))
        || reviewer.metadata?.source !== "apple.plan-review" || reviewer.metadata?.targetSessionID !== next.sessionID
        || reviewer.metadata?.runID !== next.runID || !sameDirectory(reviewer.location.directory, path)
        || !sameDirectory(target.location.directory, path) || target.metadata?.source === "apple.plan-review"
        || ["apple-plan-reviewer", "apple-context-reviewer"].includes(target.agent ?? "")))
    }
    const validateReviewer = async (next: ReviewResult, path: string, bound: () => boolean, returning = false) => {
      await context.data.session.sync(next.reviewerID)
      if (!bound()) return false
      await context.data.session.sync(next.sessionID)
      if (!bound()) return false
      // 宿主污染输入可能改掉 reviewer.agent；既有核验回执仅允许离开/取消，不为重新进入放宽核验。
      if (!reviewerMatches(next, path, !(returning && linkedReviewer(next)))) throw new Error("审查会话关联核验失败")
      return true
    }
    const openReviewer = async (back = false) => {
      if (!clean() || opening()) return
      if (!sessionID()) {
        if (back) context.ui.toast.show({ message: "审查关联尚未核验或记录已失效，请从会话列表选择原开发会话。", variant: "info" })
        return
      }
      const at = scope()
      const selected = back ? verifiedLink() : undefined
      if (back && (!isReviewer() || !selected)) return
      const operation = ++actionOwner
      setOpening(operation)
      try {
        const trusted = result()?.status === "running" && owns(result()) ? result()?.runID : undefined
        const next = await lookup(at, selected?.runID ?? trusted)
        if (!next || !at.bound() || operation !== actionOwner) return
        if (!next.reviewerID) {
          context.ui.toast.show({
            message: next.status === "running" ? "审查会话正在准备中，请稍后再点打开。"
              : `本轮未创建可查看的审查会话：${next.reason}`, variant: "info",
          })
          return
        }
        if (back && next.reviewerID !== at.routeID) throw new Error("返回目标关联不符")
        const bound = () => at.bound() && operation === actionOwner
        if (!await validateReviewer(next, at.directory, bound, back) || !bound() || !clean()) return
        setLink({ reviewerID: next.reviewerID, targetID: next.sessionID, runID: next.runID,
          mode: next.mode, directory: at.directory, epoch: at.epoch })
        if (back) remember(next, at.directory, at.epoch)
        popup?.close()
        navigate(back ? next.sessionID : next.reviewerID)
      } catch (error) {
        if (operation === actionOwner) reportError(back ? "返回开发会话" : "打开审查会话", error, at)
      } finally {
        if (opening() === operation) setOpening(undefined)
      }
    }
    // 从历史列表直接进入 reviewer 也要经服务端记录核验；metadata 本身不是授权凭据。
    const reviewerKey = createMemo(() => JSON.stringify([routeID(), directory().replaceAll("\\", "/").toLowerCase(), epoch(),
      routeSession()?.agent, routeSession()?.metadata?.source, routeSession()?.metadata?.targetSessionID, routeSession()?.metadata?.runID]))
    createEffect(on(reviewerKey, () => {
      if (!isReviewer() || verifiedLink()) return
      const at = scope()
      const metadata = routeSession()?.metadata
      const target = metadata?.targetSessionID
      const runID = metadata?.runID
      if (typeof target !== "string" || !target || typeof runID !== "string" || !runID) return
      let active = true
      onCleanup(() => { active = false })
      const bound = () => active && at.bound()
      void (async () => {
        try {
          const response = await context.client.rpc(PlanReview).details({
            sessionID: target, runID,
          }, at.options) as unknown as { result: ReviewResult | null }
          const next = response.result
          if (!bound() || !next || next.sessionID !== target || next.runID !== runID || next.reviewerID !== at.routeID) return
          if (!await validateReviewer(next, at.directory, bound) || !bound()) return
          setLink({ reviewerID: next.reviewerID, targetID: target, runID, mode: next.mode,
            directory: at.directory, epoch: at.epoch })
          remember(next, at.directory, at.epoch, false)
        } catch (error) {
          if (bound()) reportError("核验审查会话", error, at)
        }
      })()
    }))
    const showExplanation = async () => {
      if (!clean() || !sessionID()) return
      const at = scope()
      const operation = ++actionOwner
      try {
        const pinned = verifiedLink()?.runID ?? (result()?.status === "running" && owns(result()) ? result()?.runID : undefined)
        const next = await lookup(at, pinned)
        if (!next || !at.bound() || operation !== actionOwner || !clean()) return
        const current = records.get(recordKey(next)) ?? next
        if (current.status === "running") {
          context.ui.toast.show({ message: `程序状态：${labels[current.status]}。${current.reason}`, variant: "info" })
          return
        }
        await context.ui.dialog.alert({ title: "验收说明",
          message: `程序状态：${labels[current.status]}\n${current.reason}\n${current.handoff?.message ?? ""}\n模型原始结论不等于程序验收；只有手动确认交修才会启动开发。` })
      } catch (error) {
        if (operation === actionOwner) reportError("读取验收说明", error, at)
      }
    }
    const canCancel = () => {
      const current = result()
      if (!current || pendingReview() !== undefined || !owns(current) || cancelling()
        || (isReviewer() && !verifiedLink())) return false
      return current.status === "running" || (current.status === "blocked" && Boolean(current.reviewerID)
        && reviewerMatches(current, directory(), !linkedReviewer(current))
        && context.data.session.status(current.reviewerID) === "running")
    }
    const canHandoff = () => !isReviewer() && !handoffPending() && result()?.mode === "code"
      && result()?.status === "failed" && (!result()?.handoff || result()?.handoff?.status === "rejected")
    const handoff = async () => {
      if (!clean() || !canHandoff()) return
      const at = scope()
      const selected = result()!
      if (selected.sessionID !== at.sessionID) return
      const operation = ++actionOwner
      setHandoffPending(operation)
      let submitted = false
      try {
        const confirmed = await context.ui.dialog.confirm({
          title: "交给原开发会话修复",
          message: `将此轮反馈发送到原开发会话，可能启动 Build 修改代码；不修改约束、不自动复审。\n目标会话：${selected.sessionID}\n约束：${selected.constraint?.name || "未提供"} · v${selected.constraint?.version ?? "未知"}`,
          label: { confirm: "交给开发修复", cancel: "取消" },
        })
        if (!confirmed || !at.bound() || operation !== actionOwner || !clean()
          || result()?.runID !== selected.runID || result()?.status !== "failed"
          || (result()?.handoff && result()?.handoff?.status !== "rejected")) return
        submitted = true
        const next = await context.client.rpc(PlanReview).handoff({
          sessionID: selected.sessionID, runID: selected.runID,
        }, at.options) as unknown as ReviewResult
        if (!at.bound() || operation !== actionOwner || result()?.runID !== selected.runID) return
        if (next.runID !== selected.runID || next.sessionID !== selected.sessionID || !next.handoff)
          throw new Error("交修回执未确认")
        if (next.handoff.status === "rejected") {
          if (result()?.handoff?.status !== "sent")
            context.ui.toast.show({ message: next.handoff.message, variant: "info" })
        } else remember(next, at.directory, at.epoch)
      } catch (error) {
        if (!at.bound() || operation !== actionOwner || result()?.runID !== selected.runID || result()?.handoff?.status === "sent") return
        const message = submitted ? "交修状态未确认，请到原开发会话核实，不要重复发送。" : "确认未完成，未发送交修请求。"
        if (submitted) remember({ ...result()!, handoff: { status: "uncertain", message, updatedAt: Date.now() } }, at.directory, at.epoch)
        reportError("交给开发修复", error, at, message)
      } finally {
        if (handoffPending() === operation) setHandoffPending(undefined)
      }
    }
    const manualReview = async (specified?: NamedConstraint) => {
      if (isReviewer() || !sessionID() || busy() || inputLock().locked || !clean()) return
      const at = scope()
      const operation = ++owner
      const settings = popup
      if (settings) settings.selecting = true
      let submitted = false
      setPendingReview(operation)
      try {
        const rpc = context.client.rpc(PlanReview)
        const mode = specified ? "code" : await context.ui.dialog.select<ReviewMode>({
          title: "选择审查模式",
          options: [
            { title: "偏离约束检查(code)", value: "code" },
            { title: "会话污染检测(context)", value: "context" },
          ],
        })
        if (!at.bound() || operation !== owner || !mode) return
        let constraint = specified
        if (mode === "code" && !constraint) {
          const catalog = await rpc.catalog({}, at.options) as unknown as Catalog
          if (!at.bound() || operation !== owner) return
          if (!catalog.constraints.length) {
            context.ui.toast.show({ message: "请先在设置中新增并保存命名约束。", variant: "info" })
            return
          }
          constraint = await context.ui.dialog.select({
            title: "选择已保存的命名约束（可搜索）",
            options: catalog.constraints.map(item => ({ title: item.name, description: item.summary, value: item })),
            search: (query, options) => options.filter(item =>
              `${item.title} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase())),
          })
          if (!at.bound() || operation !== owner || !constraint) return
        }
        if (!clean()) return
        submitted = true
        setResult(undefined)
        if (settings && popup === settings) {
          settings.selecting = false
          settings.close()
        }
        const next = await rpc.review({
          sessionID: at.sessionID!, mode,
          ...(constraint ? { constraintID: constraint.id, constraintsVersion: constraint.version } : {}),
        }, at.options) as unknown as ReviewResult
        if (!at.bound() || operation !== owner) return
        if (next.sessionID !== at.sessionID) throw new Error("审查响应目标不符")
        const key = recordKey(next, at.directory, at.epoch)
        if (!owned.has(key) && owned.size >= 32) owned.delete(owned.keys().next().value!)
        owned.add(key)
        const current = remember(next, at.directory, at.epoch)
        applyInputResult(current)
        setHasError(false)
        context.ui.toast.show({
          message: current.status === "running" ? "已开始独立审查，可点击“打开审查会话”查看原生工具调用与最终结论。"
            : `程序状态：${labels[current.status]}。${current.reason}`, variant: "info",
        })
      } catch (error) {
        if (at.bound() && operation === owner) {
          reportError("手动审查", error, at)
        }
      } finally {
        if (pendingReview() === operation) setPendingReview(undefined)
        if (settings) {
          settings.selecting = false
          if (!submitted && at.bound() && popup === settings) settings.restore()
        }
      }
    }
    const cancelReview = async () => {
      if (!canCancel()) return
      const run = result()!
      const at = scope()
      const operation = ++actionOwner
      setCancelling(operation)
      try {
        const next = await context.client.rpc(PlanReview).cancel({
          sessionID: run.sessionID, runID: run.runID,
        }, at.options) as unknown as ReviewResult
        if (!at.bound() || operation !== actionOwner || result()?.runID !== run.runID || !owns(run)) return
        if (next.runID !== run.runID || next.sessionID !== run.sessionID) throw new Error("取消响应关联不符")
        applyInputResult(next)
        remember(next, at.directory, at.epoch, !isReviewer())
      } catch (error) {
        if (operation === actionOwner) reportError("取消审查", error, at)
      } finally {
        if (cancelling() === operation) setCancelling(undefined)
      }
    }

    const openSettings = () => {
      if (!clean()) return
      actionOwner++
      popup?.close()
      const at = scope()
      const rpc = context.client.rpc(PlanReview)
      const [catalog, setCatalog] = createSignal<Catalog>()
      const [models, setModels] = createSignal<ModelOption[]>([])
      const [model, setModel] = createSignal<ModelChoice | null>(null)
      const [tab, setTab] = createSignal(0)
      const [draft, setDraft] = createSignal<Draft>()
      const [editing, setEditing] = createSignal(false)
      const [baseline, setBaseline] = createSignal<Draft>()
      const [notice, setNotice] = createSignal("")
      const [pending, setPending] = createSignal(false)
      const [editor, setEditor] = createSignal<TextareaRenderable>()
      const fields = ["name", "text"] as const
      const [activeField, setActiveField] = createSignal<typeof fields[number]>("name")
      const moveField = (offset: number) => setActiveField(field =>
        fields[(fields.indexOf(field) + offset + fields.length) % fields.length])
      const [source, setSource] = createSignal("")
      let scroll: ScrollBoxRenderable | undefined
      let scrollTop = 0
      let open = true
      let view = 0
      const bound = () => open && !disposed && routeID() === at.routeID && epoch() === at.epoch
        && sameDirectory(directory(), at.directory) && popup === binding
      const constraintDirty = () => !equal(draft(), baseline())
      const dirty = () => bound() && (!catalog() || pending() || constraintDirty() || !equal(model(), catalog()?.model))
      const binding = {
        dirty, selecting: false, restore: () => { if (bound()) showDialog() },
        close: () => {
          if (!open) return
          open = false
          // 旧弹窗的迟到清理不能解除新弹窗的草稿守卫。
          if (popup === binding) {
            popup = undefined
            context.ui.dialog.clear()
          }
        },
      }
      popup = binding
      const replaceDraft = (next: Draft | undefined) => {
        setDraft(next)
        editor()?.setText(next?.text ?? "")
      }
      const loadDraft = (next: NamedConstraint | undefined) => {
        if (!bound() || pending()) return
        if (draft() && draft()?.id === next?.id) {
          setActiveField("name")
          setEditing(true)
          return
        }
        if (constraintDirty()) {
          setNotice("当前约束有未保存的草稿，请先保存，或关闭设置丢弃。")
          return
        }
        const value = next ? draftOf(next) : { name: "", text: "" }
        setActiveField("name")
        setBaseline(next ? value : undefined)
        replaceDraft(value)
        setEditing(true)
        setSource("")
      }
      const run = async (action: string, work: () => Promise<void>) => {
        if (!bound() || pending() || !catalog()) return
        setPending(true)
        try { await work() } catch (error) {
          if (bound()) {
            reportError(action, error, at)
            setNotice("操作失败；如其他窗口已更新库，请关闭后重新打开核对，草稿未覆盖。")
          }
        } finally { if (bound()) setPending(false) }
      }
      const apply = (next: Catalog) => {
        if (!bound()) return false
        if (next.revision < (catalog()?.revision ?? 0) || next.revision < revision()) {
          setNotice("库已有更新，请重新打开核对；草稿未覆盖。")
          return false
        }
        setCatalog(next)
        setRevision(value => Math.max(value, next.revision))
        return true
      }
      const save = () => run("保存审查设置", async () => {
        const value = draft()
        const changed = constraintDirty()
        if (changed && value && (!value.name.trim() || value.name.trim().length > 100
          || value.text.trim().length < 10 || value.text.length > 24000)) {
          setNotice("名称必填且不超过100字符；正文需10～24000字符。")
          return
        }
        const selected = model()
        const next = await rpc.save({
          revision: catalog()!.revision, model: selected,
          ...(changed && value ? { constraint: { ...value, name: value.name.trim(), summary: "" } } : {}),
        }, at.options) as unknown as Catalog
        if (!apply(next)) return
        // 保存期间可继续输入，旧响应仅确认提交快照，不覆盖之后的输入。
        if (changed && value) {
          const saved = value.id ? next.constraints.find(item => item.id === value.id)
            : next.constraints.find(item => item.name === value.name.trim())
          if (saved) {
            const confirmed = draftOf(saved)
            setBaseline(confirmed)
            if (equal(draft(), value)) replaceDraft(confirmed)
            else setDraft(current => current ? { ...current, id: saved.id, expectedVersion: saved.version } : current)
          }
        }
        if (equal(model(), selected)) setModel(next.model)
        setNotice("已保存；不会自动启动审查。")
      })
      const native = async (work: () => Promise<void>) => {
        binding.selecting = true
        scrollTop = scroll?.scrollTop ?? scrollTop
        try { await work() } finally {
          binding.selecting = false
          if (bound()) showDialog()
        }
      }
      const selectedModel = () => models().find(item => item.id === model()?.id && item.providerID === model()?.providerID)
      const chooseModel = () => run("选择审查模型", () => native(async () => {
        const chosen = await context.ui.dialog.select({
          title: "选择审查模型（搜索名称 / provider / ID）",
          current: selectedModel(),
          options: models().map(item => ({ title: `${item.name} (${item.providerID}/${item.id})`, value: item })),
          search: (query, options) => options.filter(item => item.title.toLowerCase().includes(query.trim().toLowerCase())),
        })
        if (!bound() || !chosen) return
        // 只改插件草稿；切换模型时清除上一个模型的 variant。
        setModel({ providerID: chosen.providerID, id: chosen.id })
      }))
      const chooseVariant = () => run("选择审查强度", () => native(async () => {
        const chosen = model()
        if (!chosen) return
        const variant = await context.ui.dialog.select({
          title: "选择模型强度 / variant", current: chosen.variant ?? "",
          options: [{ title: "模型默认", value: "" }, ...(selectedModel()?.variants ?? []).map(value => ({ title: value, value }))],
          search: (query, options) => options.filter(item => item.title.toLowerCase().includes(query.trim().toLowerCase())),
        })
        if (!bound() || variant === undefined) return
        setModel({ providerID: chosen.providerID, id: chosen.id, ...(variant ? { variant } : {}) })
      }))
      const importFile = () => run("导入约束预览", () => native(async () => {
        const path = (await context.ui.dialog.prompt({ title: "按路径导入正文预览", placeholder: ".md / .txt 文件路径" }))?.trim()
        if (!bound() || !path) return
        const preview = await rpc.importConstraints({ path }, at.options) as unknown as { text: string; path: string; hash: string }
        if (!bound()) return
        setDraft(current => current ? { ...current, text: preview.text } : current)
        setSource(`${preview.path} · ${preview.hash}`)
        setNotice("仅导入预览；底部保存或 Ctrl+Enter 后生效。")
      }))
       const removeConstraint = (item: NamedConstraint) => {
         if (!clean()) return
         void run("删除约束", () => native(async () => {
           const confirmed = await context.ui.dialog.confirm({
             title: "删除共享约束",
             message: `确定删除“${item.name}”？所有项目都会移除此约束及其待确认建议，引用它的审查结果也会失效。`,
             label: { confirm: "删除", cancel: "取消" },
           })
           if (!bound() || !confirmed) return
           const next = await rpc.remove({
             revision: catalog()!.revision, constraintID: item.id, expectedVersion: item.version,
           }, at.options) as unknown as Catalog
           if (!apply(next)) return
           if (draft()?.id === item.id) {
             replaceDraft(undefined)
             setBaseline(undefined)
             setEditing(false)
             setSource("")
           }
           setNotice("已删除共享约束；未启动审查。")
         }))
       }
       const decide = (proposal: Proposal, accept: boolean) => {
        if (!clean()) return
        void run("确认约束建议", async () => {
          const id = draft()?.id
          if (!id) return
          const next = await rpc.decideProposal({
            revision: catalog()!.revision, constraintID: id, proposalID: proposal.id, accept,
          }, at.options) as unknown as Catalog
          if (!apply(next)) return
          const item = next.constraints.find(item => item.id === id)
          if (item) {
            setBaseline(draftOf(item))
            replaceDraft(draftOf(item))
          }
          setNotice(accept ? "已接受建议并更新该约束；不会自动审查。" : "已拒绝建议，已确认正文不变。")
        })
      }
      const showDialog = () => {
        const currentView = ++view
        context.ui.dialog.show(() => {
          onCleanup(() => {
            if (currentView === view) {
              scrollTop = scroll?.scrollTop ?? scrollTop
              setEditor(undefined)
              scroll = undefined
            }
          })
          context.keymap.layer(() => ({
            mode: "modal", priority: 1,
            commands: [
              { bind: "ctrl+right", title: "切换设置 Tab", run: () => { setTab(value => 1 - value) } },
              { bind: "ctrl+left", title: "切换设置 Tab", run: () => { setTab(value => 1 - value) } },
              { bind: "ctrl+return", title: "保存全部审查设置", run: () => save() },
              { bind: "escape", title: "关闭并丢弃草稿", run: () => binding.close() },
              { bind: "tab", title: "下一个输入区", enabled: () => tab() === 0 && editing(), run: () => { moveField(1) } },
              { bind: "shift+tab", title: "上一个输入区", enabled: () => tab() === 0 && editing(), run: () => { moveField(-1) } },
            ],
          }))
          context.keymap.layer(() => ({
            mode: "modal", target: editor, enabled: () => tab() === 0 && activeField() === "text" && Boolean(editor()), priority: 1,
            commands: [{ bind: "return", title: "换行", run: () => { editor()?.newLine() } }],
          }))
          return (
            <box paddingX={2} paddingY={1} gap={1}>
              <text><b>审查者设置</b></text>
              <box flexDirection="row" gap={3}>
                <For each={["约束列表", "模型"]}>{(name, index) =>
                  <box onMouseUp={() => setTab(index())}><text fg={tab() === index() ? context.theme.text.feedback.info.base : context.theme.text.muted}>
                    {tab() === index() ? `【${name}】` : `[${name}]`}
                  </text></box>
                }</For>
              </box>
              <Show when={notice()}><text fg={context.theme.text.feedback.warning.base}>{notice()}</text></Show>
              <Show when={!catalog()}><text>正在读取约束库…</text></Show>
              <Show when={pending()}><text>处理中…</text></Show>
              <Show when={catalog() && revision() > catalog()!.revision}><text fg={context.theme.text.feedback.warning.base}>库已在其他窗口更新，请关闭后重新打开核对。</text></Show>
              <scrollbox maxHeight={26} ref={value => { scroll = value; value.scrollTop = scrollTop }}>
                <Show when={tab() === 0 && catalog()}>
                  <Show when={!editing()} fallback={
                    <box gap={1}>
                      <box onMouseUp={() => {
                        setEditing(false)
                      }}><text>[返回约束列表]</text></box>
                      <text>名称（必填，最多100字符）</text>
                       <input value={draft()?.name ?? ""} focused={activeField() === "name"}
                         onMouseUp={() => setActiveField("name")} width="100%" flexShrink={0}
                         backgroundColor={context.theme.background.raised.base}
                         focusedBackgroundColor={context.theme.background.raised.high}
                         textColor={context.theme.text.base} focusedTextColor={context.theme.text.base}
                         placeholderColor={context.theme.text.muted} placeholder="请输入约束名称"
                         onInput={value => setDraft(current => current ? { ...current, name: value } : current)} />
                      <text>正文（10～24000字符）</text>
                      <textarea ref={value => {
                        setEditor(value)
                        onCleanup(() => { if (editor() === value) setEditor(undefined) })
                       }} focused={activeField() === "text"} onMouseUp={() => setActiveField("text")}
                         height={12} flexShrink={0} width="100%" wrapMode="word"
                        initialValue={draft()?.text ?? ""} placeholder="完整约束与验收要求"
                        textColor={context.theme.text.base} focusedTextColor={context.theme.text.base}
                         placeholderColor={context.theme.text.muted}
                         backgroundColor={context.theme.background.raised.base}
                         focusedBackgroundColor={context.theme.background.raised.high}
                        onContentChange={() => {
                          const field = editor()
                          if (field) setDraft(current => current ? { ...current, text: field.plainText } : current)
                        }}
                      />
                      <Show when={source()}><text fg={context.theme.text.muted}>预览来源：{source()}</text></Show>
                      <box onMouseUp={() => void importFile()}><text>[按路径导入正文预览]</text></box>
                      <For each={catalog()?.constraints.find(item => item.id === draft()?.id)?.pending ?? []}>{proposal =>
                        <box gap={1}>
                          <text fg={context.theme.text.feedback.warning.base}>Build 建议（基于 v{proposal.baseVersion}）：{proposal.reason}</text>
                          <text>{proposal.text}</text>
                          <box flexDirection="row" gap={3}>
                            <box onMouseUp={() => decide(proposal, true)}><text>[接受建议]</text></box>
                            <box onMouseUp={() => decide(proposal, false)}><text>[拒绝建议]</text></box>
                          </box>
                        </box>
                      }</For>
                    </box>
                  }>
                     <box gap={1}>
                       <box flexDirection="row" gap={2} height={1}>
                         <text width="25%" fg={context.theme.text.muted}>名称</text>
                         <text flexGrow={1} flexBasis={0} fg={context.theme.text.muted}>摘要</text>
                         <text width={16} fg={context.theme.text.muted}>操作</text>
                       </box>
                       <For each={catalog()?.constraints ?? []}>{item =>
                         <box flexDirection="row" gap={2} height={1}>
                           <text width="25%" height={1} wrapMode="none"><b>{item.name}</b></text>
                           <text flexGrow={1} flexBasis={0} height={1} wrapMode="none" truncate fg={context.theme.text.muted}>{item.summary}</text>
                           <box flexDirection="row" gap={2} width={16} flexShrink={0}>
                            <box onMouseUp={() => loadDraft(item)}><text>[编辑]</text></box>
                             <box onMouseUp={() => removeConstraint(item)}><text fg={context.theme.text.feedback.error.base}>[删除]</text></box>
                          </box>
                        </box>
                      }</For>
                      <box onMouseUp={() => loadDraft(undefined)}><text>[新增约束]</text></box>
                    </box>
                  </Show>
                </Show>
                <Show when={tab() === 1 && catalog()}>
                  <box gap={1}>
                    <text fg={context.theme.text.muted}>只修改独立审查模型，不改变 Build 模型。</text>
                    <box onMouseUp={() => { if (bound() && !pending()) setModel(null) }}><text>{model() === null ? "●" : "○"} 跟随 Build</text></box>
                    <box onMouseUp={() => void chooseModel()}><text>[选择模型] {model() ? `${selectedModel()?.name ?? model()!.id} (${model()!.providerID}/${model()!.id})` : "跟随 Build"}</text></box>
                    <Show when={model()}>
                      <box onMouseUp={() => void chooseVariant()}><text>[选择强度] {model()?.variant ?? "模型默认"}</text></box>
                      <Show when={!selectedModel()?.variants.length}><text fg={context.theme.text.muted}>此模型没有可选 variant。</text></Show>
                    </Show>
                  </box>
                </Show>
              </scrollbox>
              <box flexDirection="row" gap={2}>
                <box onMouseUp={() => void save()}><text>[保存]</text></box>
                <box onMouseUp={() => binding.close()}><text>[关闭]</text></box>
              </box>
            </box>
          )
        }, () => {
          if (currentView !== view || binding.selecting) return
          open = false
          if (popup === binding) popup = undefined
        })
        context.ui.dialog.set({ size: "large", centered: true })
      }
      showDialog()
      void (async () => {
        try {
          const [config, available] = await Promise.all([rpc.catalog({}, at.options), rpc.models({}, at.options)])
          if (!bound()) return
          const next = config as unknown as Catalog
          if (!apply(next)) return
          setModel(next.model)
          setModels((available as unknown as { models: ModelOption[] }).models)
        } catch (error) {
          if (bound()) { reportError("读取审查设置", error, at); setNotice("读取失败，请关闭后重试。") }
        }
      })()
    }

    const header = () => {
      const feedback = context.theme.text.feedback
      const current = result()
      if (hasError()) return { label: "异常", color: feedback.error.base }
      if (busy()) return { label: current?.status === "running" ? "审查中" : "处理中", color: feedback.info.base }
      if (!current) return { label: "待手动", color: context.theme.text.muted }
      const colors = { running: feedback.info.base, passed: feedback.success.base, failed: feedback.error.base, blocked: feedback.warning.base, cancelled: context.theme.text.muted }
      return { label: labels[current.status], color: colors[current.status] }
    }
    context.keymap.layer(() => ({
      mode: "base", priority: 100,
      enabled: Boolean(routeID()) && (!routeSession() || isReviewer() || inputLock().locked),
      // v2.4.4 的原始配置绑定仍由宿主解析；只覆盖发送命令，不误拦真正的换行或 modal。
      commands: ["input.submit", "prompt.submit", "prompt.queue"].map(id => ({
        id, bind: false,
        run: () => context.ui.toast.show({
          message: isReviewer() ? "审查会话仅供查看，勿追加输入；请返回开发会话操作。"
            : "审查中暂不能提交，请等待或先取消；可继续编辑草稿。", variant: "warning",
        }),
      })),
    }))
    context.keymap.layer(() => ({
      mode: "global", priority: 100,
      enabled: Boolean(routeID()) && (!routeSession() || isReviewer()),
      // 只补命令面板/全局队列防误触，不覆盖 modal Enter；宿主直接提交路径仍需后端作废污染结果。
      commands: ["prompt.submit", "prompt.queue"].map(id => ({
        id, bind: false,
        run: () => context.ui.toast.show({ message: "审查会话仅供查看；插件防误触保护，勿追加输入。", variant: "warning" }),
      })),
    }))
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        { id: "plan-review.manual", title: "手动审查当前会话", group: "审查者", palette: true,
          enabled: () => !isReviewer() && Boolean(sessionID()) && !busy() && !inputLock().locked, run: () => manualReview() },
        { id: "plan-review.toggle", title: "打开全局审查者设置", group: "审查者", palette: true, run: openSettings },
        { id: "plan-review.details", title: "打开原生审查会话", group: "审查者", palette: true,
          enabled: () => !isReviewer() && Boolean(sessionID()) && !opening(), run: () => openReviewer() },
        { id: "plan-review.back", title: "返回原开发会话", group: "审查者", palette: true,
          enabled: () => Boolean(verifiedLink()) && !opening(), run: () => openReviewer(true) },
        { id: "plan-review.explain", title: "查看程序验收说明", group: "审查者", palette: true,
          enabled: () => Boolean(sessionID()), run: showExplanation },
        { id: "plan-review.cancel", title: "取消本窗口发起的审查", group: "审查者", palette: true,
          enabled: canCancel, run: cancelReview },
        { id: "plan-review.handoff", title: "交给原开发会话修复", group: "审查者", palette: true,
          enabled: canHandoff, run: handoff },
        { id: "plan-review.fold", title: "展开或折叠审查者侧栏", group: "审查者", palette: true,
          enabled: () => Boolean(routeID()), run: () => { setExpanded(value => !value) } },
      ],
    }))
    const stopComposer = context.ui.slot({
      append: "session.composer.top",
      render: props => (
        <Show when={routeID() === props.sessionID}>
          <Show when={isReviewer()} fallback={
            <Show when={inputLock().locked}>
              <text fg={context.theme.text.feedback.warning.base}>审查中：暂不能发送新需求，可继续编辑草稿。等待结束或在发起窗口取消。</text>
            </Show>
          }>
            <text fg={context.theme.text.feedback.warning.base}>审查会话仅供查看；插件防误触保护，勿追加输入。模型原始结论不等于程序验收。程序状态：{result() ? labels[result()!.status] : "待核验"}</text>
          </Show>
        </Show>
      ),
    })
    const stopSlot = context.ui.slot({
      append: "sidebar.content",
      render: props => (
        <Show when={Boolean(routeID()) && routeID() === props.sessionID}>
          <box gap={1}>
            <box flexDirection="row" gap={1}>
              <text onMouseUp={() => setExpanded(value => !value)}><b>{expanded() ? "▼ 审查者" : "▶ 审查者"}</b></text>
              <text fg={header().color} onMouseUp={() => void showExplanation()}>● {header().label}</text>
            </box>
            <Show when={expanded()}>
              <box gap={1}>
                <Show when={isReviewer()} fallback={
                  <box flexDirection="row" gap={2}>
                    <box onMouseUp={() => void manualReview()}><text>[手动审查]</text></box>
                    <box onMouseUp={() => void openReviewer()}><text>[打开审查会话]</text></box>
                    <box onMouseUp={openSettings}><text>[设置]</text></box>
                  </box>
                }>
                  <box onMouseUp={() => void openReviewer(true)}><text>[返回开发会话]</text></box>
                </Show>
                <box flexDirection="row" gap={2}>
                  <Show when={result() && result()?.status !== "running"}>
                    <box onMouseUp={() => void showExplanation()}><text>[验收说明]</text></box>
                  </Show>
                  <Show when={canCancel()}><box onMouseUp={() => void cancelReview()}><text>[取消]</text></box></Show>
                  <Show when={canHandoff()}><box onMouseUp={() => void handoff()}><text>[交给开发修复]</text></box></Show>
                </box>
                <Show when={handoffPending()}><text fg={context.theme.text.muted}>正在确认或提交交修请求…</text></Show>
                <Show when={result()?.handoff && result()?.handoff?.status !== "rejected"}>
                  <text fg={context.theme.text.muted}>{result()?.handoff?.status === "sent"
                    ? "已交给开发，请开发完成后手动复审。" : result()?.handoff?.status === "uncertain"
                      ? "交修状态不确定，请到原开发会话核实；不要重复发送。" : "正在交给开发处理，请勿重复发送。"}</text>
                </Show>
              </box>
            </Show>
          </box>
        </Show>
      ),
    })
    return () => {
      disposed = true
      owner++
      popup?.close()
      stopConnection()
      stopSlot()
      stopComposer()
    }
  },
})
