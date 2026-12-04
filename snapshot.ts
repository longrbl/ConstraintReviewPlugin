import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, open, readdir, realpath } from "node:fs/promises"
import { devNull } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

const excluded = new Set([
  ".opencode", ".git", ".codegraph", "node_modules", "target", "dist",
  "build", ".cache", ".next", ".nuxt", "coverage", ".venv", "venv",
])
const maxDiffBytes = 300 * 1024
const maxReadBytes = 64 * 1024 * 1024
const maxFiles = 5000
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")

export function isSensitivePath(path: string): boolean {
  const parts = path.toLowerCase().replaceAll("\\", "/").split("/")
  // 旧版项目记录仍可能包含其他约束，不能作为源码转交给审查模型。
  if (parts.some((part, index) => part === ".opencode" && parts[index + 1] === "plan-review")) return true
  return parts.some(part =>
    part.startsWith(".env") || part.includes("credential") ||
    part.includes("secret") || part.includes("private") ||
    [".git", ".ssh", ".aws", ".npmrc", ".netrc", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"].includes(part) ||
    [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"].some(suffix => part.endsWith(suffix)),
  )
}

// 只读 Git 仍可能启动过滤器；除禁用 diff 扩展外，也关闭所有配置的过滤器。
function gitRunner(directory: string) {
  // Windows Git 不接受 Node 的 \\.\nul 写法。
  const gitNull = process.platform === "win32" ? "NUL" : devNull
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_"))
      env[key] = value
  }
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: gitNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitNull,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_PAGER: "cat",
    LC_ALL: "C",
  })
  const config = [
    "-c", `core.hooksPath=${gitNull}`,
    "-c", "core.fsmonitor=false",
    "-c", `core.attributesFile=${gitNull}`,
    "-c", "core.untrackedCache=false",
    "-c", "core.preloadIndex=false",
    "-c", "credential.interactive=false",
    "-c", "diff.external=",
    "-c", "diff.submodule=short",
    "-c", "core.quotePath=true",
  ]
  async function run(args: string[], maxBuffer = 1024 * 1024, allowNoMatch = false): Promise<Buffer> {
    return new Promise((accept, reject) => {
      execFile("git", ["--no-pager", "--no-optional-locks", ...config, ...args], {
        cwd: directory, env, shell: false, windowsHide: true,
        timeout: 20_000, maxBuffer, encoding: "buffer",
      }, (error, stdout) => {
        if (error) {
          if (allowNoMatch && error.code === 1) {
            accept(Buffer.alloc(0))
            return
          }
          // 不把 Git 的 stdout/stderr 附在异常里，避免敏感 diff 泄漏。
          reject(new Error(`快照 Git ${args[0]} 失败或超限 (${String(error.code)}): ${directory}`))
          return
        }
        accept(stdout)
      })
    })
  }
  return {
    run,
    async disableFilters() {
      const keys = await run(["config", "--null", "--name-only", "--get-regexp", "^filter\\."], undefined, true)
      const names = new Set(keys.toString("utf8").split("\0").filter(Boolean).map(key => key.slice(0, key.lastIndexOf("."))))
      for (const name of names) {
        config.push("-c", `${name}.clean=`, "-c", `${name}.smudge=`, "-c", `${name}.process=`, "-c", `${name}.required=false`)
      }
    },
  }
}

// 所有进入文件内容的路径逐段检查，不沿符号链接或目录联接越界读取。
async function checkPath(root: string, path: string): Promise<string> {
  const absolute = resolve(root, path)
  const local = relative(root, absolute)
  if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`))
    throw new Error(`快照路径越界: ${JSON.stringify(path)}`)
  let current = root
  for (const part of local.split(sep)) {
    current = join(current, part)
    const stat = await lstat(current)
    if (stat.isSymbolicLink())
      throw new Error(`快照不支持符号链接: ${JSON.stringify(path)}`)
  }
  const actual = await realpath(absolute)
  if (relative(absolute, actual) !== "")
    throw new Error(`快照路径发生重定向: ${JSON.stringify(path)}`)
  return absolute
}

export async function snapshot(
  directory: string,
  privatePath: (absolute: string) => boolean = () => false,
): Promise<{ fingerprint: string, report: string }> {
  const root = resolve(directory)
  if (privatePath(root)) throw new Error("审查目录属于受保护的用户配置或数据")
  // 根路径的祖先也不能是链接，避免绕过扫描边界。
  for (let current = root; ; current = dirname(current)) {
    if ((await lstat(current)).isSymbolicLink())
      throw new Error(`快照根路径不能经过符号链接: ${current}`)
    if (dirname(current) === current)
      break
  }
  if (!(await lstat(root)).isDirectory())
    throw new Error("快照目录不是文件夹")
  const repos: string[] = []
  let directories = 0
  async function discover(path: string, depth: number): Promise<void> {
    if (privatePath(path) || isSensitivePath(relative(root, path))) return
    if (++directories > 1000)
      throw new Error("快照扫描超过 1000 个目录，请缩小审查工作目录")
    const entries = await readdir(path, { withFileTypes: true })
    const marker = entries.find(entry => entry.name === ".git")
    if (marker) {
      if (marker.isSymbolicLink())
        throw new Error(`快照拒绝 .git 符号链接: ${path}`)
      repos.push(path)
      if (repos.length > 20)
        throw new Error("快照超过 20 个 Git 仓库，请缩小审查工作目录")
    }
    if (depth === 3)
      return
    for (const entry of entries.sort((a, b) => order(a.name, b.name))) {
      if (!excluded.has(entry.name.toLowerCase()) && entry.isDirectory() && !entry.isSymbolicLink())
        await discover(join(path, entry.name), depth + 1)
    }
  }
  await discover(root, 0)
  if (!repos.length)
    throw new Error("根目录及三层子目录没有 Git 仓库，无法采集当前代码证据")

  let readBytes = 0
  let files = 0
  let diffBytes = 0
  async function fileHash(repo: string, path: string): Promise<string> {
    if (++files > maxFiles)
      throw new Error(`快照读取超过 ${maxFiles} 个变更/未跟踪文件，请缩小审查工作目录`)
    const absolute = await checkPath(repo, path)
    const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.nlink !== 1)
        throw new Error(`快照不支持非普通文件或硬链接: ${JSON.stringify(path)}`)
      if (readBytes + before.size > maxReadBytes)
        throw new Error("快照文件读取超过 64 MiB，无法完整采集审查证据")
      const hash = createHash("sha256")
      const buffer = Buffer.alloc(64 * 1024)
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
        if (!bytesRead)
          break
        readBytes += bytesRead
        if (readBytes > maxReadBytes)
          throw new Error("快照文件读取超过 64 MiB，无法完整采集审查证据")
        hash.update(buffer.subarray(0, bytesRead))
      }
      const after = await handle.stat()
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
        throw new Error(`采集期间文件发生变化，请重试: ${JSON.stringify(path)}`)
      return hash.digest("hex")
    }
    finally {
      await handle.close()
    }
  }

  const records: unknown[] = []
  const report = [
    "当前工作区证据：记录仓库、HEAD、路径与 SHA256，用于检查本次审查期间的代码变化；不是开发前基线，不证明历史任务范围。",
    "范围：根目录及最多三层子目录中的 Git 仓库；忽略生成目录和用户私有目录。未跟踪文件仅报告路径与哈希，敏感路径不展示 diff。",
  ]
  for (const repo of repos.sort(order)) {
    const git = gitRunner(repo)
    await git.disableFilters()
    const head = (await git.run(["rev-parse", "--verify", "HEAD"])).toString("utf8").trim()
    const label = relative(root, repo).split(sep).join("/") || "."
    report.push(`\n仓库 ${JSON.stringify(label)} HEAD ${head}`)
    const base = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=dirty"]
    function paths(buffer: Buffer): string[] {
      const text = buffer.toString("utf8")
      if (!Buffer.from(text).equals(buffer))
        throw new Error("快照不支持非 UTF-8 Git 路径")
      return text.split("\0").filter(Boolean)
    }
    const dirty = new Set([
      ...paths(await git.run([...base, "--name-only", "-z", "HEAD", "--"])),
      ...paths(await git.run([...base, "--cached", "--name-only", "-z", "HEAD", "--"])),
    ].filter(path => !privatePath(resolve(repo, path))))
    const untracked = paths(await git.run(["ls-files", "--others", "--exclude-standard", "-z", "--"]))
      .filter(path => !privatePath(resolve(repo, path)))
    if (dirty.size + untracked.length > maxFiles - files)
      throw new Error(`快照超过 ${maxFiles} 个变更/未跟踪文件，请缩小审查工作目录`)
    const changes: unknown[] = []
    for (const path of [...dirty].sort(order)) {
      const diff = await git.run([...base, "--binary", "--no-color", "HEAD", "--", path], maxDiffBytes)
      const staged = await git.run([...base, "--cached", "--binary", "--no-color", "HEAD", "--", path], maxDiffBytes)
      diffBytes += diff.length + staged.length
      if (diffBytes > maxDiffBytes)
        throw new Error("快照 diff 总输出超过 300 KiB，无法完整采集审查证据")
      let content: string
      try {
        content = await fileHash(repo, path)
      }
      catch (error) {
        // 仅 Git 已列出的删除文件可以没有工作树内容，其他读取错误必须上抛。
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT")
          throw error
        content = "deleted"
      }
      const record = { path, content, diff: digest(diff), staged: digest(staged) }
      changes.push(record)
      report.push(`tracked ${JSON.stringify(record)}${isSensitivePath(relative(root, join(repo, path))) ? " [敏感内容已隐藏]" : `\n${diff.toString("utf8")}`}`)
    }
    for (const path of untracked.sort(order)) {
      const record = { path, sha256: await fileHash(repo, path) }
      changes.push(record)
      report.push(`untracked ${JSON.stringify(record)}`)
    }
    // HEAD 在采集期间变化时不接受混合快照。
    if ((await git.run(["rev-parse", "--verify", "HEAD"])).toString("utf8").trim() !== head)
      throw new Error(`采集期间 HEAD 发生变化，请重试: ${label}`)
    records.push({ repo: label, head, changes })
  }
  return { fingerprint: digest(JSON.stringify(records)), report: report.join("\n") }
}
