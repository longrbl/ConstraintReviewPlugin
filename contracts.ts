// 全局约束库不绑定项目或会话；审查会话不能修改用户已确认标准。
export interface ModelChoice { providerID: string; id: string; variant?: string }
export interface ConstraintSnapshot {
  text: string
  version: number
  hash: string
  source: string
  confirmedAt: number
}
export interface Proposal {
  id: string
  baseVersion: number
  text: string
  reason: string
  createdAt: number
}
export interface ContextFinding { messageID: string; claim: string; evidence: string }
export interface ContextCheck {
  status: "clear" | "suspected" | "insufficient"
  reason: string
  findings: ContextFinding[]
  checkedAt: number
  reviewerID: string
}
export interface ModelOption { providerID: string; id: string; name: string; variants: string[] }

// 用户级约束库跨项目共享；仅单次审查临时指定目标会话。
export interface NamedConstraint extends ConstraintSnapshot {
  id: string
  name: string
  summary: string
  updatedAt: number
  pending: Proposal[]
}
export interface Catalog {
  revision: number
  model: ModelChoice | null
  constraints: NamedConstraint[]
}
export type ReviewMode = "code" | "context"
// 只读提交保护状态，不授予当前窗口取消其它窗口任务的权限。
export interface InputState { locked: boolean; runID?: string; until?: number }
export interface ReviewProgress {
  stage: "preparing" | "collecting" | "reviewing" | "verifying" | "finished"
  startedAt: number
  updatedAt: number
  sequence: number
  entries: { time: number; message: string }[]
  model?: ModelChoice
}
export interface ReviewResult {
  runID: string
  sessionID: string
  mode: ReviewMode
  status: "running" | "passed" | "failed" | "blocked" | "cancelled"
  reason: string
  reviewerID: string
  constraint?: { id: string; name: string; version: number; hash: string }
  finishedAt: number
  lockUntil?: number // 仅 running 携带，本地到期解除提交保护。
  progress?: ReviewProgress
  handoff?: {
    status: "rejected" | "sending" | "sent" | "uncertain"
    message: string
    updatedAt: number
  }
}
