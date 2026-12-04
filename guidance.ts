import type { SystemPart } from "@opencode/ai/effect"
import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

const MAX_BYTES = 64 * 1024 // 全局指令原文最多 64 KiB，不含快照说明。
const blocked = new Set(["core/instructions", "core/cwd-instructions"])
type Source = { key: string; text: string }

// 结构型参数兼容 SDK 的 context、compaction、generate，不依赖消息角色。
type ReviewRequest = {
  system: SystemPart[]
  messages: { readonly metadata?: Record<string, unknown> }[]
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function validText(text: string): void {
  if (text.includes("\0") || Buffer.byteLength(text, "utf8") > MAX_BYTES
    || Buffer.from(text, "utf8").toString("utf8") !== text) {
    throw new Error("全局指令快照必须是 64 KiB 以内、无 NUL 的有效 UTF-8")
  }
}


// 只允许明确的指令文件；拒绝链接、非普通文件和读取期间变化，不读取任何配置正文。
async function readInstruction(path: string): Promise<string | undefined> {
  try {
    for (let current = path; ; current = dirname(current)) {
      if ((await lstat(current)).isSymbolicLink()) throw new Error("instruction-link")
      if (dirname(current) === current) break
    }
  } catch (error) {
    if (object(error) && error.code === "ENOENT") return undefined
    throw new Error("无法安全检查全局指令文件")
  }

  try {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.size > MAX_BYTES) throw new Error("instruction-size")
      const buffer = Buffer.alloc(MAX_BYTES + 1)
      let size = 0
      while (size < buffer.length) {
        const read = await handle.read(buffer, size, buffer.length - size, null)
        if (!read.bytesRead) break
        size += read.bytesRead
      }
      if (size > MAX_BYTES) throw new Error("instruction-size")
      const after = await handle.stat()
      const disk = await lstat(path)
      if (!disk.isFile() || before.size !== after.size || size !== after.size
        || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
        || after.dev !== disk.dev || after.ino !== disk.ino
        || after.size !== disk.size || after.mtimeMs !== disk.mtimeMs
        || after.ctimeMs !== disk.ctimeMs) throw new Error("instruction-changed")
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(buffer.subarray(0, size))
      validText(text)
      if (!text.length) throw new Error("instruction-empty")
      return text
    } finally {
      await handle.close()
    }
  } catch {
    // 不携带底层错误，避免绝对路径或文件正文进入客户端错误响应。
    throw new Error("全局指令读取失败：需为非空、稳定、无链接、64 KiB 以内的有效 UTF-8 普通文件")
  }
}

export async function globalText(): Promise<string> {
  const home = homedir()
  // v2.4.4: util/global.ts 与 global-roots.ts；显式配置目录替换 XDG 默认目录。
  const config = process.env.OPENCODE_CONFIG_DIR
    ?? join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "opencode")
  if (!isAbsolute(config) || !isAbsolute(home)) {
    throw new Error("全局指令目录必须是绝对路径，禁止从项目相对位置捕获规则")
  }
  const agents = await readInstruction(join(config, "AGENTS.md"))
  if (agents !== undefined) return agents
  return ""
}

// 每轮只注入内存冻结的全局 AGENTS 和本次选中约束，不存储项目指令。
export function isolateReviewRequest(event: ReviewRequest, trustedText: string): void {
  if (typeof trustedText !== "string" || !trustedText.trim() || trustedText.includes("\0")) {
    throw new Error("审查可信约束不能为空或包含 NUL")
  }
  // 步骤1：保留宿主 system 和其它来源；来源正文必须仍是官方双换行连接的前缀。
  const system = event.system.map(part => {
    const experimental = part.metadata?.experimental
    if (!object(experimental) || experimental.instructions === undefined) return part
    const raw = experimental.instructions
    if (!Array.isArray(raw) || !raw.length) throw new Error("审查指令来源格式变化，停止请求")
    const sources: Source[] = raw.map((source: unknown) => {
      if (!object(source) || typeof source.key !== "string" || !source.key
        || typeof source.text !== "string" || !source.text) {
        throw new Error("审查指令来源无效，停止请求")
      }
      return { key: source.key, text: source.text }
    })
    const original = sources.map(source => source.text).join("\n\n")
    if (!part.text.startsWith(original)) throw new Error("审查指令正文已被其它 hook 改写，无法安全隔离")
    const kept = sources.filter(source => !blocked.has(source.key))
    return {
      ...part,
      text: kept.map(source => source.text).join("\n\n") + part.text.slice(original.length),
      metadata: { ...part.metadata, experimental: { ...experimental, instructions: kept } },
    }
  })

  // 步骤2：自动嵌套指令可删除；混有 agent/安全等其它来源的更新必须停止，不能整条删掉。
  const messages = event.messages.filter(message => {
    const metadata = message.metadata
    if (!metadata) return true
    if (metadata.notice === "instructions") {
      const sources = metadata.instructionSources
      if (!Array.isArray(sources) || !sources.length
        || !sources.every((source: unknown) => typeof source === "string" && source.length > 0)) {
        throw new Error("审查指令更新缺少可靠来源，停止请求")
      }
      if (sources.some(source => blocked.has(source))) {
        if (sources.some(source => !blocked.has(source))) {
          throw new Error("实时项目指令与其它必须规则混合，无法安全隔离")
        }
        return false
      }
    }
    if (object(metadata.instruction) && metadata.instruction.paths !== undefined) {
      const paths = metadata.instruction.paths
      if (!Array.isArray(paths) || !paths.length
        || !paths.every((path: unknown) => typeof path === "string" && path.length > 0)) {
        throw new Error("自动发现的审查指令来源无效，停止请求")
      }
      if (metadata.notice === "instructions") throw new Error("自动指令与其它规则混合，停止请求")
      return false
    }
    return true
  })

  // 步骤3：每次请求独立注入冻结标准，不依赖聊天历史或 DCP 摘要保存原规则。
  system.push({ type: "text", text: trustedText })
  event.system = system
  event.messages = messages
}
