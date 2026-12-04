import { createHash } from "node:crypto"

export const REVIEW_TIMEOUT = 10 * 60_000 // 单轮审查十分钟后停止。

export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}


export interface Verdict {
  verdict: "pass" | "fail" | "blocked"
  taskID: string
  fingerprint: string
  reason: string
  checklist: { requirement: string; status: "met" | "unmet" | "unknown"; evidence: string }[]
  findings: { requirement: string; location: string; problem: string; fix: string; verification: string }[]
}

// 模型结论是外部输入：缺字段、空证据和身份不符都不能放行。
export function parseVerdict(text: string, taskID: string, fingerprint: string): Verdict {
  if (text.length > 32000) throw new Error("审查结论超过长度限制")
  const value = JSON.parse(text.trim()) as Verdict
  if (!value || !["pass", "fail", "blocked"].includes(value.verdict)
    || value.taskID !== taskID || value.fingerprint !== fingerprint
    || typeof value.reason !== "string" || !value.reason.trim() || value.reason.length > 4000
    || !Array.isArray(value.checklist) || !value.checklist.length || value.checklist.length > 100
    || !Array.isArray(value.findings) || value.findings.length > 30) {
    throw new Error("审查结论格式或任务身份无效")
  }
  for (const item of value.checklist) {
    if (!item || !["met", "unmet", "unknown"].includes(item.status)
      || typeof item.requirement !== "string" || !item.requirement.trim() || item.requirement.length > 2000
      || typeof item.evidence !== "string" || !item.evidence.trim() || item.evidence.length > 2000) {
      throw new Error("逐项验收清单缺少依据")
    }
  }
  if (value.verdict === "pass" && value.checklist.some(item => item.status !== "met")) {
    throw new Error("仍有不满足或未核验的验收项目")
  }
  for (const finding of value.findings) {
    if (!finding || ["requirement", "location", "problem", "fix", "verification"]
      .some(key => typeof finding[key as keyof typeof finding] !== "string"
        || !finding[key as keyof typeof finding].trim()
        || finding[key as keyof typeof finding].length > 2000)) {
      throw new Error("审查问题缺少需求、代码位置或验证依据")
    }
  }
  if (value.verdict === "pass" && value.findings.length) throw new Error("通过结论仍包含未解决问题")
  if (value.verdict === "fail" && !value.findings.length) throw new Error("不通过结论没有具体问题")
  return value
}

// 保留一个可独立执行的自检，不生成或遗留临时测试文件。
export function selfCheck(): void {
  const ok = {
    verdict: "pass", taskID: "task", fingerprint: "fp", reason: "逐项代码与测试证据已核对", findings: [],
    checklist: [{ requirement: "原计划", status: "met", evidence: "源文件位置及实际验证结果" }],
  }
  if (parseVerdict(JSON.stringify(ok), "task", "fp").verdict !== "pass") throw new Error("通过结论自检失败")
  for (const invalid of [
    { ...ok, fingerprint: "old" }, { ...ok, taskID: "other" },
    { ...ok, verdict: "fail" }, { ...ok, reason: "" }, { ...ok, findings: [{}] },
    { ...ok, checklist: [] },
    { ...ok, checklist: [{ requirement: "原计划", status: "unknown", evidence: "尚未测试" }] },
  ]) {
    let rejected = false
    try { parseVerdict(JSON.stringify(invalid), "task", "fp") } catch { rejected = true }
    if (!rejected) throw new Error("非法结论被错误放行")
  }
}
