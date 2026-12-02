import { execFile, spawn } from "node:child_process"
import { pathToFileURL } from "node:url"
import { existsSync, readdirSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { installed, summonPath } from "@/lib/adapters"
import { ApiError } from "@/lib/http"
import { agentState, currentProjectInfo } from "@/lib/store"

// Opening what a message points at (components/room/markdown.tsx): a file in
// the editor at its line, a commit's contents. Paths a seat writes are
// relative to its own folder, so that is tried first, then the project's.

function baseDirs(from: string | undefined) {
  const dirs: string[] = []
  const seat = from ? agentState(from)?.workdir : undefined
  if (seat) dirs.push(seat)
  const project = currentProjectInfo().dir
  if (project && !dirs.includes(project)) dirs.push(project)
  return dirs
}

const SKIP_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".cache",
  ".idea",
  "target",
])

const SEARCH_MAX_DEPTH = 6
const SEARCH_MAX_ENTRIES = 4000

function expandHome(value: string) {
  return value.trim().replace(/^~(?=\/|$)/, os.homedir())
}

function resolveHintDirs(bases: string[], hints?: string[]): string[] {
  if (!hints?.length) return []
  const seen = new Set<string>()
  const out: string[] = []
  const addDir = (candidate: string) => {
    try {
      if (!existsSync(candidate)) return
      const st = statSync(candidate)
      const dir = st.isDirectory() ? candidate : path.dirname(candidate)
      if (!seen.has(dir)) {
        seen.add(dir)
        out.push(dir)
      }
    } catch {}
  }
  for (const hint of hints.slice(0, 20)) {
    const clean = expandHome(hint)
    if (!clean || clean.includes("\0")) continue
    if (path.isAbsolute(clean)) {
      addDir(clean)
    } else {
      for (const base of bases) addDir(path.resolve(base, clean))
    }
  }
  return out
}

function searchInBases(bases: string[], raw: string): string | null {
  const needle = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
  if (!needle || needle.startsWith("..")) return null
  const wantBasenameOnly = !needle.includes("/")
  const suffix = `/${needle}`
  const matches: string[] = []

  for (const base of bases) {
    if (!existsSync(base)) continue
    let visited = 0
    const queue: { dir: string; rel: string; depth: number }[] = [{ dir: base, rel: "", depth: 0 }]
    while (queue.length > 0 && visited < SEARCH_MAX_ENTRIES) {
      const { dir, rel, depth } = queue.shift()!
      let entries: import("node:fs").Dirent[]
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        visited += 1
        if (visited > SEARCH_MAX_ENTRIES) break
        const name = entry.name
        const full = path.join(dir, name)
        const entryRel = rel ? `${rel}/${name}` : name
        if (wantBasenameOnly ? name === needle : entryRel === needle || entryRel.endsWith(suffix)) {
          matches.push(full)
        }
        if (entry.isDirectory() && depth < SEARCH_MAX_DEPTH && !SKIP_SEARCH_DIRS.has(name)) {
          queue.push({ dir: full, rel: entryRel, depth: depth + 1 })
        }
      }
    }
    if (matches.length > 0) break
  }

  if (matches.length === 0) return null
  if (matches.length === 1) return matches[0]
  // When multiple files share the same bare name (e.g. dist/release-0.1.0 vs 0.1.1),
  // prefer the most recently modified file.
  let best = matches[0]
  let bestMtime = -1
  for (const file of matches) {
    try {
      const mtime = statSync(file).mtimeMs
      if (mtime > bestMtime) {
        bestMtime = mtime
        best = file
      }
    } catch {}
  }
  return best
}

export function resolveFile(given: string, from?: string, hints?: string[]) {
  const raw = expandHome(given)
  if (!raw || raw.includes("\0")) throw new ApiError(400, "路径是空的")
  if (path.isAbsolute(raw)) {
    if (existsSync(raw)) return raw
    throw new ApiError(404, `这台电脑上没有 ${raw}`)
  }
  const bases = baseDirs(from)
  const direct = bases.map((dir) => path.resolve(dir, raw)).find((file) => existsSync(file))
  if (direct) return direct

  // Try directories mentioned in the same message first (e.g. `dist/release-0.1.1/` + `release-notes.md`).
  for (const dir of resolveHintDirs(bases, hints)) {
    const candidate = path.resolve(dir, raw)
    if (existsSync(candidate)) return candidate
  }

  // Fall back to a bounded search inside the seat/project folders.
  const searched = searchInBases(bases, raw)
  if (searched) return searched

  throw new ApiError(404, `在席位和项目的文件夹里都没找到 ${raw}`)
}

// The room runs from a terminal or a start script; the editor still needs the
// desktop session to show its window.
function desktopEnv(): NodeJS.ProcessEnv {
  const uid = os.userInfo().uid
  const xauth = path.join(os.homedir(), ".Xauthority")
  return {
    ...process.env,
    PATH: summonPath(),
    DISPLAY: process.env.DISPLAY || ":0",
    ...(process.env.XAUTHORITY || !existsSync(xauth) ? {} : { XAUTHORITY: xauth }),
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${uid}/bus`,
  }
}

// Which editor: BENCH_EDITOR if set, else VS Code, else Cursor, else the
// desktop's default app for the file. VS Code-like ones jump to the line.
function editor(): { command: string; jumps: boolean; name: string } {
  const chosen = process.env.BENCH_EDITOR?.trim()
  if (chosen) return { command: chosen, jumps: /(^|\/)(code|cursor|codium|windsurf|code-insiders)(\.exe|\.cmd)?$/i.test(chosen) || process.env.BENCH_EDITOR_JUMPS === "1", name: path.basename(chosen) }
  if (installed("code")) return { command: "code", jumps: true, name: "VS Code" }
  if (installed("cursor")) return { command: "cursor", jumps: true, name: "Cursor" }
  if (process.platform === "darwin") return { command: "open", jumps: false, name: "默认程序" }
  if (process.platform === "win32") return { command: "explorer", jumps: false, name: "默认程序" }
  return { command: "xdg-open", jumps: false, name: "默认程序" }
}

export async function openFile(given: string, line: number | undefined, from?: string, hints?: string[]) {
  const file = resolveFile(given, from, hints)
  const isDir = statSync(file).isDirectory()
  const tool = editor()
  const where = tool.jumps && line && !isDir ? `${file}:${line}` : file
  const args = tool.jumps && !isDir && line ? ["-g", where] : [file]
  await new Promise<void>((resolve, reject) => {
    const child = spawn(tool.command, args, { detached: true, stdio: "ignore", env: desktopEnv() })
    child.once("error", (error) => reject(new ApiError(500, `打不开编辑器（${tool.command}）：${error.message}`)))
    // It either fails to start right away or it's off on its own.
    setTimeout(() => {
      child.unref()
      resolve()
    }, 300)
  })
  return { file, line: tool.jumps && !isDir ? (line ?? null) : null, editor: tool.name }
}

function launch(command: string, args: string[], what: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", env: desktopEnv() })
    child.once("error", (error) => reject(new ApiError(500, `打不开${what}（${command}）：${error.message}`)))
    // It either fails to start right away or it's off on its own.
    setTimeout(() => {
      child.unref()
      resolve()
    }, 300)
  })
}

function run(command: string, args: string[]) {
  return new Promise<void>((resolve, reject) =>
    execFile(command, args, { timeout: 5_000, env: desktopEnv() }, (error) => (error ? reject(error) : resolve())),
  )
}

// The default for a path in a message (m_494f8d51): the file manager, at the
// file's folder with the file selected; a folder opens as itself. Linux asks
// whatever file manager owns org.freedesktop.FileManager1 (deepin's, Nautilus,
// Dolphin, Nemo…) to show it, and falls back to opening the folder with the
// desktop's default; macOS and Windows have their own "reveal".
export async function revealFile(given: string, from?: string, hints?: string[]) {
  const file = resolveFile(given, from, hints)
  const isDir = statSync(file).isDirectory()
  if (process.platform === "darwin") {
    await launch("open", isDir ? [file] : ["-R", file], "访达")
  } else if (process.platform === "win32") {
    await launch("explorer", isDir ? [file] : [`/select,${file}`], "资源管理器")
  } else {
    const uri = pathToFileURL(file).href
    try {
      await run("dbus-send", [
        "--session",
        "--print-reply",
        "--dest=org.freedesktop.FileManager1",
        "--type=method_call",
        "/org/freedesktop/FileManager1",
        `org.freedesktop.FileManager1.${isDir ? "ShowFolders" : "ShowItems"}`,
        `array:string:${uri}`,
        "string:",
      ])
    } catch {
      await launch("xdg-open", [isDir ? file : path.dirname(file)], "文件管理器")
    }
  }
  return { file, line: null, editor: "文件管理器" }
}

function git(dir: string, args: string[], maxBuffer = 8 * 1024 * 1024) {
  return new Promise<string>((resolve, reject) =>
    execFile("git", ["-C", dir, ...args], { timeout: 15_000, maxBuffer, env: { ...process.env, PATH: summonPath(), GIT_PAGER: "cat" } }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    ),
  )
}

const PATCH_LIMIT = 150_000

export async function showCommit(hash: string, from?: string) {
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) throw new ApiError(400, "不是提交号")
  for (const dir of baseDirs(from)) {
    if (!existsSync(dir)) continue
    try {
      await git(dir, ["rev-parse", "--verify", "--quiet", `${hash}^{commit}`])
    } catch {
      continue
    }
    const head = await git(dir, ["show", "-s", "--no-color", "--format=%H%x00%an%x00%aI%x00%s%x00%b", hash])
    const [full, author, date, subject, body] = head.split("\0")
    const stat = await git(dir, ["show", "--no-color", "--stat=120", "--format=", hash])
    let patch = await git(dir, ["show", "--no-color", "--format=", hash], 32 * 1024 * 1024)
    const truncated = patch.length > PATCH_LIMIT
    if (truncated) patch = patch.slice(0, PATCH_LIMIT)
    return { hash: full.trim(), author, date, subject, body: body.trim(), dir, stat: stat.trim(), patch, truncated }
  }
  throw new ApiError(404, `在席位和项目的仓库里都没找到提交 ${hash}`)
}
