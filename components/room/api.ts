// The project the page has open. Every request carries it: a ?project= on
// reads, a `project` field in JSON bodies (unless the call names one itself).
let openProject: string | null = null

export function setOpenProject(id: string | null) {
  openProject = id
}

export function inOpenProject(path: string, project = openProject) {
  if (!project || new URLSearchParams(path.split("?")[1]).has("project")) return path
  return `${path}${path.includes("?") ? "&" : "?"}project=${encodeURIComponent(project)}`
}

function withProject(body: BodyInit | null | undefined, project: string | null) {
  if (!project || typeof body !== "string") return body
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && !("project" in parsed)) {
      return JSON.stringify({ ...parsed, project })
    }
  } catch {}
  return body
}

// The key that makes a request the user's own (lib/human.ts). The page never
// carries it: it comes in once as ?key=… on the link the launchers open
// (scripts/open-room.mjs), is kept in this browser, and is taken out of the
// address bar. Sent on every request; the room only checks it where the body
// says as:"human".
const KEY_STORE = "bench-human-key"
let humanKey: string | undefined
export function storedHumanKey(): string {
  if (humanKey !== undefined) return humanKey
  if (typeof window === "undefined") return ""
  const url = new URL(window.location.href)
  const given = url.searchParams.get("key")
  if (given) {
    try {
      localStorage.setItem(KEY_STORE, given)
    } catch {}
    url.searchParams.delete("key")
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash)
    humanKey = given
    return humanKey
  }
  try {
    humanKey = localStorage.getItem(KEY_STORE) ?? ""
  } catch {
    humanKey = ""
  }
  return humanKey
}
export function human(): Record<string, string> {
  const key = storedHumanKey()
  return key ? { "x-bench-human": key } : {}
}

export class ApiResponseError extends Error {
  status: number
  fallback?: boolean

  constructor(message: string, status: number, fallback?: boolean) {
    super(message)
    this.status = status
    this.fallback = fallback
  }
}

export async function api<T>(path: string, options?: RequestInit & { project?: string | null }): Promise<T> {
  const { project = openProject, ...init } = options ?? {}
  const read = !init?.method || init.method === "GET"
  const res = await fetch(read ? inOpenProject(path, project) : path, {
    ...init,
    body: withProject(init.body, project),
    cache: "no-store",
    headers: {
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...human(),
      ...init?.headers,
    },
  })
  const data: unknown = await res.json().catch(() => ({}))
  if (!res.ok) {
    const record = typeof data === "object" && data !== null ? (data as { error?: unknown; fallback?: unknown }) : null
    const message = typeof record?.error === "string" ? record.error : "房间没有接住这次请求"
    const fallback = record?.fallback === true
    throw new ApiResponseError(message, res.status, fallback)
  }
  return data as T
}

export type AdapterInfo = {
  name: string
  command: string
  reply: "stdout" | "none"
  installed: boolean
  // The model a wake runs on, when the command or the client's config says.
  model: string | null
}
