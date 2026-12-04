import { constants } from "node:fs"
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"
import { digest } from "./core.js"
import type { Catalog, ModelChoice, NamedConstraint, Proposal } from "./contracts.js"

const MAX_BYTES = 32 * 1024 * 1024 // 长期库硬上限，不执行过期清理。
export class CatalogError extends Error {}
export type SaveCatalog = {
  revision: number
  model: ModelChoice | null
  constraint?: { id?: string; expectedVersion?: number; name: string; summary?: string; text: string }
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const missing = (error: unknown) => object(error) && error.code === "ENOENT"
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

export function textValue(value: unknown, min: number, max: number, label: string): string {
  if (typeof value !== "string") throw new CatalogError(`${label}格式无效`)
  const text = value.trim()
  if (text.length < min || value.length > max || text.includes("\0")
    || Buffer.from(text, "utf8").toString("utf8") !== text) throw new CatalogError(`${label}长度或编码无效`)
  return text
}

function modelValue(value: unknown): asserts value is ModelChoice | null {
  if (value === null) return
  if (!object(value)) throw new CatalogError("模型选择格式无效")
  textValue(value.providerID, 1, 200, "模型提供者")
  textValue(value.id, 1, 200, "模型")
  if (value.variant !== undefined) textValue(value.variant, 1, 100, "模型变体")
}

function checkCatalog(value: unknown): asserts value is Catalog {
  if (!object(value) || !integer(value.revision) || !Array.isArray(value.constraints)
    || value.constraints.length > 1000) throw new CatalogError("全局约束库格式或容量无效")
  modelValue(value.model)
  const ids = new Set<string>(), names = new Set<string>()
  for (const raw of value.constraints) {
    if (!object(raw) || !integer(raw.version) || raw.version < 1 || !integer(raw.updatedAt)
      || !integer(raw.confirmedAt) || !Array.isArray(raw.pending) || raw.pending.length > 10)
      throw new CatalogError("命名约束版本或建议格式无效")
    const id = textValue(raw.id, 1, 100, "约束标识")
    const name = textValue(raw.name, 1, 100, "约束名称")
    const text = textValue(raw.text, 10, 24000, "约束正文")
    textValue(raw.summary, 0, 300, "约束摘要")
    textValue(raw.source, 1, 4096, "约束来源")
    if (text !== raw.text || raw.hash !== digest(text) || ids.has(id) || names.has(name.toLowerCase()))
      throw new CatalogError("约束哈希或唯一性校验失败")
    ids.add(id); names.add(name.toLowerCase())
    const proposals = new Set<string>()
    for (const proposal of raw.pending) {
      if (!object(proposal) || !integer(proposal.baseVersion) || !integer(proposal.createdAt))
        throw new CatalogError("约束建议格式无效")
      const key = textValue(proposal.id, 1, 100, "建议标识")
      textValue(proposal.text, 10, 6000, "建议正文")
      textValue(proposal.reason, 1, 1000, "建议理由")
      if (proposals.has(key)) throw new CatalogError("建议标识重复")
      proposals.add(key)
    }
  }
}

// 固定全局路径；测试可显式传 path，不使用项目目录或会话键。
export function catalogPath(): string {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  if (!isAbsolute(base)) throw new CatalogError("用户数据目录必须是绝对路径")
  return join(base, "opencode", "plan-review", "constraints.json")
}

export function createCatalogStore(options: {
  path?: string
  validateModel?: (model: ModelChoice | null) => Promise<void>
} = {}) {
  const path = options.path ?? catalogPath()
  if (!isAbsolute(path)) throw new CatalogError("约束库路径必须是绝对路径")
  const folder = dirname(path), lockPath = path + ".lock"
  let identity: { dev: number; ino: number } | undefined
  const guard = async (create = true) => {
    const paths: string[] = []
    for (let current = folder; ; current = dirname(current)) {
      paths.unshift(current)
      if (dirname(current) === current) break
    }
    for (const current of paths) {
      try { await lstat(current) } catch (error) {
        if (!create || !missing(error)) throw error
        try { await mkdir(current, { mode: 0o700 }) } catch (created) {
          if (!object(created) || created.code !== "EEXIST") throw created
        }
      }
      const info = await lstat(current)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new CatalogError("约束库目录不允许经过链接")
    }
    const info = await lstat(folder)
    if (identity && (identity.dev !== info.dev || identity.ino !== info.ino))
      throw new CatalogError("约束库目录身份变化，停止访问")
    identity ??= { dev: info.dev, ino: info.ino }
  }
  const removeOwned = async (filename: string, expected: { dev: number; ino: number }) => {
    await guard(false)
    let disk
    try { disk = await lstat(filename) } catch (error) { if (missing(error)) return; throw error }
    if (!disk.isFile() || disk.isSymbolicLink() || disk.nlink !== 1
      || disk.dev !== expected.dev || disk.ino !== expected.ino)
      throw new CatalogError("清理文件身份变化，未删除非本轮文件")
    // Node 无跨平台 unlinkat；已核对目录及文件身份，仍不声称消除恶意 TOCTOU。
    await unlink(filename)
  }
  const read = async (): Promise<Catalog> => {
    await guard()
    let handle
    try {
      const disk = await lstat(path)
      if (!disk.isFile() || disk.isSymbolicLink() || disk.nlink !== 1 || disk.size > MAX_BYTES)
        throw new CatalogError("约束库文件类型或大小无效")
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
      const before = await handle.stat()
      if (!before.isFile() || before.nlink !== 1 || before.dev !== disk.dev || before.ino !== disk.ino || before.size > MAX_BYTES)
        throw new CatalogError("约束库读取期间身份变化")
      const buffer = Buffer.alloc(before.size + 1)
      let size = 0
      while (size < buffer.length) {
        const part = await handle.read(buffer, size, buffer.length - size, null)
        if (!part.bytesRead) break
        size += part.bytesRead
      }
      const after = await handle.stat()
      if (size !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs
        || before.ctimeMs !== after.ctimeMs) throw new CatalogError("约束库读取期间内容变化")
      const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)))
      checkCatalog(value)
      return value
    } catch (error) {
      if (missing(error) && !handle) return { revision: 0, model: null, constraints: [] }
      throw error
    } finally { await handle?.close() }
  }
  const update = async (revision: number | undefined, change: (catalog: Catalog) => void): Promise<Catalog> => {
    await guard()
    let lock
    // 不抢占“超时锁”：慢进程仍可能持锁，自动删锁会破坏跨进程 CAS。
    const deadline = Date.now() + 3000
    for (;;) {
      try { lock = await open(lockPath, "wx", 0o600); break } catch (error) {
        if (!object(error) || error.code !== "EEXIST") throw error
        if (Date.now() >= deadline) throw new CatalogError("约束库写锁忙或上次进程异常退出，请确认无写入进程后处理锁文件")
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    const temporary = join(folder, `.constraints-${randomUUID()}.tmp`)
    let created = false
    let lockIdentity: { dev: number; ino: number } | undefined
    let temporaryIdentity: { dev: number; ino: number } | undefined
    try {
      lockIdentity = await lock.stat()
      const current = await read()
      if (revision !== undefined && (!integer(revision) || revision !== current.revision))
        throw new CatalogError("约束库已变化，请刷新后保存；未覆盖其他窗口的修改")
      change(current)
      current.revision++
      checkCatalog(current)
      const data = JSON.stringify(current)
      if (Buffer.byteLength(data) > MAX_BYTES) throw new CatalogError("约束库超过 32 MiB 上限")
      const file = await open(temporary, "wx", 0o600)
      created = true
      try {
        temporaryIdentity = await file.stat()
        await file.writeFile(data, "utf8")
        await file.sync()
      } finally { await file.close() }
      await guard()
      await rename(temporary, path)
      created = false
      return current
    } finally {
      try { if (created && temporaryIdentity) await removeOwned(temporary, temporaryIdentity) } finally {
        try { await lock.close() } finally { if (lockIdentity) await removeOwned(lockPath, lockIdentity) }
      }
    }
  }
  const find = (catalog: Catalog, id: string): NamedConstraint => {
    const value = catalog.constraints.find(item => item.id === id)
    if (!value) throw new CatalogError("命名约束不存在，请刷新后选择")
    return value
  }
  return {
    read,
    async save(input: SaveCatalog): Promise<Catalog> {
      if (!integer(input.revision)) throw new CatalogError("保存必须携带当前约束库 revision")
      modelValue(input.model)
      await options.validateModel?.(input.model)
      return update(input.revision, current => {
        if (input.constraint) {
          const draft = input.constraint
          const name = textValue(draft.name, 1, 100, "约束名称")
          const text = textValue(draft.text, 10, 24000, "约束正文")
          const summary = textValue(draft.summary ?? "", 0, 300, "约束摘要")
            || Array.from(text.replace(/\s+/g, " ")).slice(0, 120).join("")
          const prior = draft.id === undefined ? undefined : find(current, draft.id)
          if (prior && draft.expectedVersion !== prior.version) throw new CatalogError("约束版本已变化，请重新打开编辑")
          if (!prior && draft.expectedVersion !== undefined) throw new CatalogError("新增约束不能指定旧版本")
          if (current.constraints.some(item => item.id !== prior?.id && item.name.toLowerCase() === name.toLowerCase()))
            throw new CatalogError("约束名称已存在，请使用不同名称")
          if (!prior && current.constraints.length >= 1000) throw new CatalogError("约束库最多保存 1000 条")
          const now = Date.now()
          const value: NamedConstraint = {
            id: prior?.id ?? randomUUID(), name, summary, text, hash: digest(text),
            version: (prior?.version ?? 0) + 1, source: "用户手动确认", confirmedAt: now, updatedAt: now,
            pending: prior?.pending ?? [],
          }
          if (prior) current.constraints[current.constraints.indexOf(prior)] = value
          else current.constraints.push(value)
        }
        current.model = input.model === null ? null : {
          providerID: input.model.providerID, id: input.model.id,
          ...(input.model.variant === undefined ? {} : { variant: input.model.variant }),
        }
      })
    },
    async remove(input: { revision: number; constraintID: string; expectedVersion: number }): Promise<Catalog> {
      if (!integer(input.revision) || !integer(input.expectedVersion))
        throw new CatalogError("删除必须携带当前约束库和约束版本")
      return update(input.revision, current => {
        const value = find(current, input.constraintID)
        if (value.version !== input.expectedVersion)
          throw new CatalogError("约束已修改，请刷新并重新确认删除")
        current.constraints.splice(current.constraints.indexOf(value), 1)
      })
    },
    async propose(constraintID: string, baseVersion: number, text: string, reason: string): Promise<Catalog> {
      const body = textValue(text, 10, 6000, "建议正文")
      const explanation = textValue(reason, 1, 1000, "建议理由")
      return update(undefined, current => {
        const value = find(current, constraintID)
        if (value.version !== baseVersion) throw new CatalogError("约束版本已变化，请基于当前版本提出建议")
        if (value.pending.some(item => item.baseVersion === baseVersion && item.text === body)) return
        if (value.pending.length >= 10) throw new CatalogError("待确认建议最多 10 条，请先处理")
        const proposal: Proposal = { id: randomUUID(), baseVersion, text: body, reason: explanation, createdAt: Date.now() }
        value.pending.push(proposal)
      })
    },
    async decide(input: { revision: number; constraintID: string; proposalID: string; accept: boolean }): Promise<Catalog> {
      if (!integer(input.revision) || typeof input.accept !== "boolean") throw new CatalogError("建议处理参数无效")
      return update(input.revision, current => {
        const value = find(current, input.constraintID)
        const proposal = value.pending.find(item => item.id === input.proposalID)
        if (!proposal) throw new CatalogError("建议不存在，请刷新")
        if (input.accept) {
          if (proposal.baseVersion !== value.version) throw new CatalogError("建议依据的约束版本已过期")
          value.text = textValue(value.text + "\n\n" + proposal.text, 10, 24000, "追加后的约束正文")
          value.version++
          value.hash = digest(value.text)
          value.confirmedAt = value.updatedAt = Date.now()
        }
        value.pending = value.pending.filter(item => item.id !== proposal.id)
      })
    },
  }
}
