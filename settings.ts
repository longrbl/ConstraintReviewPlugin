import type { Plugin } from "@opencode/plugin"
import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path"
import { homedir } from "node:os"
import { digest } from "./core.js"
import { CatalogError, catalogPath, textValue } from "./storage.js"
import { isSensitivePath } from "./snapshot.js"
import type { ModelChoice, ModelOption } from "./contracts.js"

const inside = (root: string, path: string) => {
  const local = relative(root, path)
  return !local || (!isAbsolute(local) && local !== ".." && !local.startsWith(".." + sep))
}
// 即使当前项目是用户主目录，也不能借只读权限取走其它约束、会话或全局配置。
export function protectedPaths(): string[] {
  return [
    dirname(dirname(catalogPath())),
    resolve(process.env.OPENCODE_CONFIG_DIR
      || resolve(process.env.XDG_CONFIG_HOME || resolve(homedir(), ".config"), "opencode")),
  ]
}
export function isPrivatePath(path: string, recursive = false): boolean {
  return protectedPaths().some(root => inside(root, path) || (recursive && inside(path, root)))
}

// 模型目录仍来自当前 location 的 SDK；全局选择在不同项目不可用时明确报错。
export function createSettings(ctx: Plugin.Context) {
  const root = resolve(ctx.location.directory)
  const models = async (): Promise<ModelOption[]> => {
    const { data } = await ctx.model.list()
    if (data.length > 1000) throw new CatalogError("模型目录超过 1000 项")
    return data.filter(model => model.enabled && model.capabilities.tools).map(model => ({
      providerID: model.providerID, id: model.id, name: model.name, variants: model.variants.map(variant => variant.id),
    }))
  }
  const validateModel = async (model: ModelChoice | null) => {
    if (model === null) return
    const available = await models()
    const found = available.find(item => item.providerID === model.providerID && item.id === model.id)
    if (!found || (model.variant !== undefined && !found.variants.includes(model.variant)))
      throw new CatalogError("全局所选审查模型或变体在当前项目不可用，请重新选择；未自动替换模型")
  }
  const guard = async (absolute: string): Promise<string> => {
    for (let current = absolute; ; current = dirname(current)) {
      if ((await lstat(current)).isSymbolicLink()) throw new CatalogError("导入路径不能经过符号链接")
      if (dirname(current) === current) break
    }
    const base = await realpath(root), actual = await realpath(absolute)
    const local = relative(base, actual)
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)
      || isSensitivePath(local.split(sep).join("/")) || isPrivatePath(actual)) throw new CatalogError("仅允许导入当前项目内非敏感文件")
    return local.split(sep).join("/")
  }
  return {
    models, validateModel,
    async importFile(path: string): Promise<{ text: string; path: string; hash: string }> {
      textValue(path, 1, 1000, "导入路径")
      const absolute = resolve(root, path), local = relative(root, absolute)
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep)
        || local.split(sep).some(part => part.includes(":") || part.endsWith(".") || part.endsWith(" "))
        || isSensitivePath(local.split(sep).join("/"))
        || ![".md", ".txt", ".markdown"].includes(extname(absolute).toLowerCase()))
        throw new CatalogError("仅支持项目内非敏感 Markdown 或 TXT 文件")
      const canonical = await guard(absolute)
      const disk = await lstat(absolute)
      if (!disk.isFile() || disk.nlink !== 1) throw new CatalogError("导入文件必须是无硬链接的普通文件")
      const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
      try {
        const before = await handle.stat()
        if (!before.isFile() || before.nlink !== 1 || before.size > 64 * 1024 || before.dev !== disk.dev || before.ino !== disk.ino)
          throw new CatalogError("导入文件必须是稳定的 64 KiB 以内普通文件")
        const buffer = Buffer.alloc(64 * 1024 + 1)
        let size = 0
        while (size < buffer.length) {
          const part = await handle.read(buffer, size, buffer.length - size, null)
          if (!part.bytesRead) break
          size += part.bytesRead
        }
        const after = await handle.stat(), current = await lstat(absolute)
        if (size > 64 * 1024 || before.size !== size || before.size !== after.size
          || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
          || after.dev !== current.dev || after.ino !== current.ino || await guard(absolute) !== canonical)
          throw new CatalogError("读取期间导入文件发生变化，请重新导入")
        const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size))
        return { text: textValue(raw, 10, 24000, "导入约束"), path: canonical, hash: digest(raw) }
      } finally { await handle.close() }
    },
  }
}
