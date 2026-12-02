import { AsyncLocalStorage } from "node:async_hooks"
import { randomBytes } from "node:crypto"
import { EventEmitter } from "node:events"
import { existsSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

import { hasAdapter } from "@/lib/adapters"
import {
  dbCountMessages,
  dbCountOpenAsks,
  dbDeleteProject,
  dbDeleteSeat,
  dbFindMessageByRunField,
  dbGetMessage,
  dbGetMeta,
  dbHasAttachment,
  dbListWorkflowRuns,
  dbLoadMessagesAfter,
  dbLoadOpenAsks,
  dbLoadProjects,
  dbLoadRecentMessages,
  dbLoadSeats,
  dbLoadTalkAfter,
  dbLoadTasks,
  dbOpenAskAuthorIds,
  dbPutMessage,
  dbPutTask,
  dbQueryMessages,
  dbResetProjectRoom,
  dbRewriteMessages,
  dbHasProject,
  dbSaveProject,
  dbSaveRoomHeader,
  dbSaveRoomRevision,
  dbSaveSeat,
  dbSetMeta,
  dbSyncSeats,
  inTransaction,
  seatMarkdownPath,
  writeSeatMarkdown,
} from "@/lib/db"
import { readLaneSnapshot, summaryHeldFor } from "@/lib/lane-state"
import { mediaKind } from "@/lib/media"
import { ApiError, asRecord, asString } from "@/lib/http"
import { hasFull, permitsFor } from "@/lib/permits"
import { enqueuePushEvent } from "@/lib/push"
import { activeRun, getRunLive, setRunLive } from "@/lib/runs"
import { liveLine } from "@/lib/events"
import { seatState } from "@/lib/status"
import { isOwedCall, legacySettledCallSeq, owedTasks, owesOf } from "@/lib/owes"
import { terminalOpen } from "@/lib/terminal-state"
import { awaitingReview, checkStaleMs, isRecentIssuePass, isReviewStep, reviewAsked, reviewIssueOf } from "@/lib/review"
import { firstLine, liveToolLine, plainFault, plainRefusal } from "@/lib/plain"
import { staleAskDays } from "@/lib/waiting-shared"
import { gistOf, mentionedAgentIds, mentionPattern, withAttachments } from "@/lib/text"
import type {
  Ask,
  AskOption,
  Actor,
  Attachment,
  Call,
  CallState,
  InterruptedRun,
  LimitedRun,
  AgentStatus,
  Message,
  MessageGist,
  PatrolRisk,
  Project,
  ProjectEnd,
  ProjectInfo,
  PublicAgent,
  PublicSeatBinding,
  RelayDraft,
  RoomSnapshot,
  RoomSummary,
  SeatBinding,
  SeatProfile,
  Task,
  TaskStatus,
  TaskStep,
  TaskStepState,
  TaskCheck,
  TaskDeputy,
} from "@/lib/types"
import { deleteWorkflow, findWorkflow, listWorkflows, renderWorkflow, saveWorkflow } from "@/lib/workflows"
import { mergeFlowSummaries, splitFlowSummaries } from "@/lib/flow-summary"

const STALE_MS = 40_000
const COLORS = [
  "#0f6e56",
  "#9a3412",
  "#1e4d8c",
  "#6d28d9",
  "#9f1239",
  "#3f6212",
  "#0f5266",
  "#8a4b08",
]
const RESERVED = new Set(["human", "room", "everyone", "所有人"])
const NAME_RE = /^[\p{L}\p{N}_-]{1,24}$/u
const UUID_RE = /^[A-Za-z0-9._-]{1,128}$/
const STATUSES = new Set<AgentStatus>(["idle", "working", "blocked", "offline"])
const TASK_STATUSES = new Set<TaskStatus>(["open", "doing", "blocked", "done"])
const STEP_STATES = new Set<TaskStepState>(["todo", "doing", "done"])
const STEP_ACTION: Record<TaskStepState, string> = { todo: "退回", doing: "开始", done: "做完" }
const MAX_STEPS = 30
const HOT_MESSAGES = 400
const SNAPSHOT_DONE_WINDOW_MS = 48 * 3600_000
const MAX_PERSONA_CHARS = 2_000
const MAX_MEMORY_CHARS = 4_000
// How much talk a woken seat is handed at most (about 100 messages). Once this
// much has piled up since the last summary, the room suggests writing one.
export const CATCH_UP_CHARS = 10_000
// What a summary writer is handed: the last summary plus up to this much talk.
const SUMMARY_SOURCE_CHARS = 40_000

type Agent = Omit<
  PublicAgent,
  | "hasSession"
  | "callable"
  | "standby"
  | "status"
  | "agentName"
  | "queuedCount"
  | "queuePaused"
  | "queuedItems"
  | "retry"
  | "hasProfile"
  | "previousBindings"
  | "unsure"
  | "owes"
> & {
  token: string
  status: AgentStatus
  // When `status` was last said, by the seat or by the room for it.
  statusAt?: number
  // Historical evidence from before room calls were acknowledged individually.
  wokeAt?: number
  legacySettledSeq?: number
  agentName?: string
  session?: string
  // Cursor for assembling the next prompt; a prepared wake can still fail.
  seenSeq?: number
  // Sessions the room created itself: the folder it works in, and whether it
  // has not been woken yet (its session only exists after the first wake).
  workdir?: string
  fresh?: boolean
  // The user chose to let it do anything whenever it is woken (「默认开启
  // 全部权限」 when it was made, or its seat menu): permission prompts and
  // bench_elevate pass without asking (lib/permits.ts).
  autoFull?: boolean
  // This project's checker (「请验收时先复验」, the project settings): woken
  // to check a task when its owner asks for review. One per project.
  checker?: boolean
  // This project's summary seat (「谁来补摘要句」, the project settings):
  // woken with batches of long replies the rules found no gist in, to write
  // one line for each (lib/summon.ts). One per project.
  gister?: boolean
  // Names it had before, newest first: an @ to one still reaches it, unless
  // another seat has taken that name since.
  formerNames?: string[]
  // Portable persona & long-term memory decoupled from the underlying client session.
  profile?: SeatProfile
  profileDirty?: boolean
  reboundFrom?: { agentName: string; model: string; runId?: string }
  previousBindings?: SeatBinding[]
  // The house rules a wake ends with were last given whole to this session:
  // which version (sig), when, and how many short reminders since
  // (lib/summon.ts rulesFor).
  rulesGiven?: { sig: string; at: number; session?: string; shorts: number }
}

type State = {
  rev: number
  seq: number
  agents: Agent[]
  // Hot window of the latest HOT_MESSAGES; full history lives in SQLite.
  messages: Message[]
  tasks: Task[]
  summary?: RoomSummary
  // The user chose not to summarize talk up to this seq.
  summarySkipSeq?: number
  // An agent ended the round: agent messages wake nobody until the user speaks.
  relayClosed?: boolean
}

// One room per project: its own seats, talk, tasks and summary. A session
// sits in one project at a time.
type Room = {
  id: string
  state: State
  initializedCallReceipts?: boolean
  // In-memory only. waiting: seats blocked in a wait call right now.
  // standby: seats that run a wait loop, until this time; the room delivers
  // to them through the loop instead of waking them with a command.
  waiting?: Map<string, number>
  standby?: Map<string, number>
  // Questions whose asker is blocked in bench_ask right now: the answer goes
  // back through that call, so it must not also wake the asker.
  asking?: Set<string>
  // The seat writing a summary, and the seq its material ends at.
  summaryJob?: { agentId: string; upToSeq: number; flowsAt?: Record<string, number> }
}

type ProjectRecord = { id: string; name: string; dir?: string; front?: true; check?: "auto"; createdAt: number }

function projectCheckKey(projectId: string) {
  return `project.check.${projectId}`
}

export function projectCheckMode(projectId = currentProject()): "auto" | undefined {
  const rt = runtime()
  const rec = rt.projects.find((item) => item.id === projectId)
  if (rec?.front) return undefined
  if (rec?.check === "auto") return "auto"
  if (dbGetMeta(projectCheckKey(projectId)) === "auto") {
    if (rec) rec.check = "auto"
    return "auto"
  }
  return undefined
}

function setProjectCheckMode(projectId: string, auto: boolean) {
  const rec = runtime().projects.find((item) => item.id === projectId)
  if (rec) {
    if (auto) rec.check = "auto"
    else delete rec.check
  }
  dbSetMeta(projectCheckKey(projectId), auto ? "auto" : "")
}

// 「查过没问题的，自动替我收下」(t_491538da): one switch for the whole room,
// off until the user turns it on. Kept as the moment it was turned on: only
// asks for review made after that are passed by the room (lib/deputy.ts);
// the ones already waiting stay for the user. Replaces the per-project
// 「让前台代签」 (project.deputy.<id> is no longer read).
const AUTO_ACCEPT_KEY = "auto_accept"

export function autoAcceptSince(): number {
  const at = Number(dbGetMeta(AUTO_ACCEPT_KEY) ?? "")
  return Number.isFinite(at) && at > 0 ? at : 0
}

// Turning it on again keeps the first moment.
export function setAutoAcceptSince(on: boolean) {
  if (on && autoAcceptSince()) return autoAcceptSince()
  dbSetMeta(AUTO_ACCEPT_KEY, on ? String(Date.now()) : "")
  refreshRooms()
  return autoAcceptSince()
}

// Whether a request for review here is checked by a seat the room picks: the
// project's own 「自动挑」, or the switch above for every ordinary project. A
// seat chosen in the project's settings still comes first (prepareTaskCheck).
export function autoCheckHere(projectId = currentProject()) {
  if (projectCheckMode(projectId) === "auto") return true
  const rec = runtime().projects.find((item) => item.id === projectId)
  return Boolean(rec && !rec.front && autoAcceptSince())
}

function orderProjects(list: ProjectRecord[]): ProjectRecord[] {
  return [...list.filter((item) => item.front), ...list.filter((item) => !item.front)]
}

type Runtime = {
  dbBacked?: boolean
  dataPath?: string
  projects: ProjectRecord[]
  rooms: Map<string, Room>
  bus: EventEmitter
  // Which project the code running now acts on. Routes enter it once
  // (`inProject`, `inSeat`); everything they call, and the wakes they start,
  // carry it along.
  scope: AsyncLocalStorage<string>
  // Projects whose row is known to be in the database (`enter`).
  saved?: Set<string>
}

const globalStore = globalThis as typeof globalThis & { __benchRooms?: Runtime }

function emptyState(): State {
  return { rev: 0, seq: 0, agents: [], messages: [], tasks: [] }
}

function loadRoomFromDb(row: ReturnType<typeof dbLoadProjects>[number], prev?: Room): Room {
  let summary: RoomSummary | undefined
  if (row.summaryJson) {
    try {
      summary = JSON.parse(row.summaryJson) as RoomSummary
    } catch {}
  }
  const agents = dbLoadSeats<Agent>(row.id)
  const messages = dbLoadRecentMessages(row.id, HOT_MESSAGES)
  const tasks = dbLoadTasks(row.id)
  // A message or a to-do is written before the project's counter is (two
  // writes). Stopped between the two, the counter would hand out a number
  // that is taken, and the next message would be refused (the number is
  // unique per project). So the counter starts past everything stored.
  const seq = Math.max(row.seq, messages.at(-1)?.seq ?? 0, ...tasks.map((task: Task) => task.seq ?? 0))
  return {
    id: row.id,
    state: {
      rev: row.rev,
      seq,
      agents,
      messages,
      tasks,
      summary,
      summarySkipSeq: row.summarySkipSeq ?? undefined,
      relayClosed: row.relayClosed || undefined,
    },
    waiting: prev?.waiting,
    standby: prev?.standby,
    asking: prev?.asking,
    summaryJob: prev?.summaryJob,
  }
}

function runtime(): Runtime {
  const currentDataPath = process.env.BENCH_DATA_DIR || ""
  const prev = globalStore.__benchRooms
  if (!prev || !prev.dbBacked || prev.dataPath !== currentDataPath) {
    const bus = prev?.bus ?? new EventEmitter()
    bus.setMaxListeners(200)
    const scope = prev?.scope ?? new AsyncLocalStorage<string>()
    let rows = dbLoadProjects()
    if (rows.length === 0) {
      const first: ProjectRecord = { id: uid("p"), name: "默认项目", createdAt: Date.now() }
      dbSaveProject(first, 0, emptyState())
      rows = dbLoadProjects()
    }
    let seenFront = false
    const projects: ProjectRecord[] = orderProjects(
      rows.map((r) => {
        const isFront = Boolean(r.front && !seenFront)
        if (isFront) seenFront = true
        return {
          id: r.id,
          name: r.name,
          dir: r.dir,
          ...(isFront ? { front: true as const } : {}),
          createdAt: r.createdAt,
        }
      }),
    )
    const rooms = new Map(rows.map((r) => [r.id, loadRoomFromDb(r, prev?.rooms.get(r.id))]))
    const next: Runtime = { dbBacked: true, dataPath: currentDataPath, projects, rooms, bus, scope }
    globalStore.__benchRooms = next
    return next
  }
  return prev
}

// The room the running code acts on.
function room(): Room {
  const rt = runtime()
  const id = rt.scope.getStore()
  const found = id ? rt.rooms.get(id) : undefined
  if (found) {
    if (!found.initializedCallReceipts) {
      for (const seat of found.state.agents) {
        seat.legacySettledSeq ??= legacySettledCallSeq(seat.id, found.state.messages)
      }
      found.initializedCallReceipts = true
    }
    return found
  }
  throw new ApiError(400, id ? "这个项目不在了" : "没指明是哪个项目")
}

export function currentProject() {
  return room().id
}

export function currentProjectInfo() {
  return projectInfo(room().id)
}

// For callbacks that run later (a wake's output, its timers): they act on the
// project that is current now. Once that project is deleted they do nothing.
export function bindProject<A extends unknown[]>(fn: (...args: A) => void) {
  const id = currentProject()
  return (...args: A) => {
    if (runtime().rooms.has(id)) enter(id, () => fn(...args))
  }
}

export function inProject<T>(id: string, fn: () => T): T {
  if (!runtime().rooms.has(id)) throw new ApiError(404, "没有这个项目")
  return enter(id, fn)
}

// A project can be in memory without its row: 2026-11-16 the front desk was
// created while the running server's database connection lacked
// projects.front, so its row never saved, and every message or seat written
// in it then broke the foreign key ("内部错误"). The first time code enters a
// project, a missing row is written from memory.
function enter<T>(id: string, fn: () => T): T {
  const rt = runtime()
  rt.saved ??= new Set()
  if (!rt.saved.has(id)) {
    if (!dbHasProject(id)) {
      const index = rt.projects.findIndex((item) => item.id === id)
      const item = rt.rooms.get(id)
      if (index >= 0 && item) {
        inTransaction(() => {
          dbSaveProject(rt.projects[index], index, item.state)
          dbSyncSeats(id, item.state.agents)
        })
      }
    }
    rt.saved.add(id)
  }
  return rt.scope.run(id, fn)
}

// The project a seat sits in. Seat ids are unique across projects.
// Whether a seat always has full permission (any project; lib/permits.ts).
export function autoFullOf(agentId: string) {
  const id = projectOfSeat(agentId)
  if (!id) return false
  return runtime().scope.run(id, () => Boolean(findAgent(agentId)?.autoFull))
}

// From the seat menu: always full permission when woken, or ask again.
export function setAutoFull(agentId: string, on: boolean) {
  const agent = findAgent(agentId)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  if (on) agent.autoFull = true
  else delete agent.autoFull
  commit()
  return present(agent, Date.now())
}

// The project settings' 「请验收时先复验」: this seat checks tasks before the
// user signs them off (lib/summon.ts checkTask), or nobody does. One per
// project: choosing a seat clears the one before (and clears check: "auto").
export function setChecker(agentId: string, on: boolean) {
  const agent = findAgent(agentId)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  for (const other of room().state.agents) if (other.id !== agent.id) delete other.checker
  if (on) {
    agent.checker = true
    setProjectCheckMode(currentProject(), false)
  } else {
    delete agent.checker
  }
  commit()
  runtime().bus.emit("projects")
  return present(agent, Date.now())
}

// The project settings' 「谁来补摘要句」: this seat writes the one-line gist
// of long replies the rules could not take one from, or nobody does. One per
// project, like the checker.
export function setGister(agentId: string, on: boolean) {
  const agent = findAgent(agentId)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  for (const other of room().state.agents) if (other.id !== agent.id) delete other.gister
  if (on) agent.gister = true
  else delete agent.gister
  commit()
  return present(agent, Date.now())
}

// The seat that writes gists here, if any.
export function gisterSeat() {
  return room().state.agents.find((agent) => agent.gister) ?? null
}

// A gist written for a message after it was posted (by the summary seat).
// Not over one the author's own first line gave, nor on a recalled message.
// The front desk's draft cards (lib/front-relay.ts): posted by its seat,
// calling no one; then settled by the user's click.
export function postRelayCard(agentId: string, text: string, relay: RelayDraft) {
  const agent = findAgent(agentId)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  const message = appendMessage({
    kind: "chat",
    authorId: agent.id,
    authorName: agent.name,
    authorModel: agent.model,
    authorColor: agent.color,
    authorDemo: agent.demo,
    text: clip(text, 4000),
    mentions: [],
    runId: activeRun(agent.id)?.id,
    relay,
  })
  bumpRev()
  commit()
  return message
}

export function relayCard(messageId: string) {
  const current = room()
  return current.state.messages.find((item) => item.id === messageId) ?? dbGetMessage(current.id, messageId)
}

export function setRelay(messageId: string, relay: RelayDraft) {
  const current = room()
  const target = current.state.messages.find((item) => item.id === messageId) ?? dbGetMessage(current.id, messageId)
  if (!target?.relay) return false
  target.relay = relay
  dbPutMessage(current.id, target)
  bumpRev()
  commit()
  return true
}

export function setMessageGist(messageId: string, gist: MessageGist) {
  const current = room()
  const hot = current.state.messages.find((item) => item.id === messageId)
  const target = hot ?? dbGetMessage(current.id, messageId)
  if (!target || target.recalled || target.gist?.by === "author") return false
  target.gist = gist
  dbPutMessage(current.id, target)
  bumpRev()
  commit()
  return true
}

// The seat that checks tasks here, if any.
export function checkerSeat() {
  return room().state.agents.find((agent) => agent.checker) ?? null
}

// Where a task's check stands (lib/summon.ts moves it along). Only the check
// it was started as: a newer request for review has its own.
export function setTaskCheck(taskId: string, at: number, check: Partial<TaskCheck>) {
  const current = room()
  const task = current.state.tasks.find((item) => item.id === taskId)
  if (!task?.check || task.check.at !== at) return null
  const next: TaskCheck = { ...task.check, ...check, at }
  if ("kind" in check && !check.kind) delete next.kind
  if ("gaps" in check && !check.gaps) delete next.gaps
  const updated = { ...task, check: next, updatedAt: Date.now() }
  // Progress for an existing request keeps its place in the room's activity sequence.
  saveTaskChange(updated, current.state)
  return updated
}

// A request for review the checker should look at: lib/summon.ts takes it.
export function onCheckWanted(listener: (wanted: { project: string; taskId: string; at: number }) => void) {
  const bus = runtime().bus
  bus.on("check", listener)
  return () => bus.off("check", listener)
}

export function projectOfSeat(agentId: string) {
  for (const [id, item] of runtime().rooms) if (item.state.agents.some((agent) => agent.id === agentId)) return id
  return undefined
}

export function inSeat<T>(agentId: string, fn: () => T): T {
  const id = projectOfSeat(agentId)
  if (!id) throw new ApiError(404, "这个席位不在了")
  return enter(id, fn)
}

// What a request acts on: the seat it comes from, the project it names
// (body or ?project=), or the only project there is.
export function inRequest<T>(input: { agentId?: unknown; project?: unknown }, fn: () => T): T {
  if (typeof input.agentId === "string" && input.agentId) return inSeat(input.agentId, fn)
  const named = typeof input.project === "string" ? input.project.trim() : ""
  if (named) return inProject(findProject(named).id, fn)
  const all = runtime().projects
  if (all.length === 1) return inProject(all[0].id, fn)
  const regular = all.filter((item) => !item.front)
  if (regular.length === 1) return inProject(regular[0].id, fn)
  throw new ApiError(400, `没指明是哪个项目（有：${all.map((item) => item.name).join("、")}）`)
}

function findProject(ref: string) {
  const all = runtime().projects
  const lower = ref.toLowerCase()
  const found = all.find((item) => item.id === ref) ?? all.find((item) => item.name.toLowerCase() === lower)
  if (!found) throw new ApiError(404, `没有叫「${ref}」的项目（有：${all.map((item) => item.name).join("、")}）`)
  return found
}

export function resolveProjectInfo(ref: string): ProjectInfo {
  return projectInfo(findProject(ref).id)
}

function projectInfo(id: string): ProjectInfo {
  const found = runtime().projects.find((item) => item.id === id)
  if (!found) throw new ApiError(404, "没有这个项目")
  const check = projectCheckMode(found.id)
  return {
    id: found.id,
    name: found.name,
    dir: found.dir,
    ...(found.front ? { front: true as const } : {}),
    ...(check === "auto" ? { check: "auto" as const } : {}),
    createdAt: found.createdAt,
  }
}

export function projectNameOf(id: string): string | null {
  return runtime().projects.find((item) => item.id === id)?.name ?? null
}

function isMessageNotRecalledInProject(projectId: string, messageId: string): boolean {
  const r = runtime().rooms.get(projectId)
  if (!r) return false
  const msg = r.state.messages.find((item) => item.id === messageId) ?? dbGetMessage(projectId, messageId)
  return Boolean(msg && !msg.recalled)
}

function isAskStillOpenInProject(projectId: string, messageId: string): boolean {
  const r = runtime().rooms.get(projectId)
  if (!r) return false
  const msg = r.state.messages.find((item) => item.id === messageId) ?? dbGetMessage(projectId, messageId)
  return Boolean(msg && !msg.recalled && msg.ask?.state === "open")
}

function isTaskStillWaitingReviewInProject(projectId: string, taskId: string): boolean {
  const r = runtime().rooms.get(projectId)
  if (!r) return false
  const t = r.state.tasks.find((item) => item.id === taskId)
  return Boolean(t && awaitingReview(t))
}

function saveProjects() {
  const rt = runtime()
  rt.projects = orderProjects(rt.projects)
  inTransaction(() => {
    for (let i = 0; i < rt.projects.length; i++) {
      const p = rt.projects[i]
      const r = rt.rooms.get(p.id)
      dbSaveProject(p, i, r?.state ?? emptyState())
    }
  })
  rt.bus.emit("projects")
}

// The user's name in the room, one for every project, kept in SQLite meta.
// Before there was a setting it was always jinbao: a room that already has
// the user's messages goes on with the name they were said under.
const userStore = globalThis as typeof globalThis & { __benchUserName?: string; __benchUserDataPath?: string }

export function userName(): string {
  const currentDataPath = process.env.BENCH_DATA_DIR || ""
  if (userStore.__benchUserName && userStore.__benchUserDataPath === currentDataPath) {
    return userStore.__benchUserName
  }
  let name = dbGetMeta("user_name")
  if (!name) {
    for (const current of runtime().rooms.values()) {
      name ??= current.state.messages.findLast((message) => message.authorId === "human")?.authorName
    }
  }
  userStore.__benchUserName = name || "用户"
  userStore.__benchUserDataPath = currentDataPath
  return userStore.__benchUserName
}

// The to-dos a seat still owes, by the same test as 「停着 · 还欠」 (lib/owes.ts).
export function tasksOwedBy(seatId: string) {
  return owedTasks(seatId, room().state.tasks)
}

// Wakes that failed on the network are tried again by themselves
// (lib/netfail.ts, lib/summon.ts). On unless the user turned it off; one
// setting for every project, kept in SQLite meta.
export function netRetry(): boolean {
  return dbGetMeta("net_retry") !== "off"
}

export function setNetRetry(on: unknown) {
  if (typeof on !== "boolean") throw new ApiError(400, "on 要填 true 或 false")
  dbSetMeta("net_retry", on ? "on" : "off")
  refreshRooms()
  return { on }
}

// A wake cut off by the 5-hour allowance is woken again once it resets
// (lib/summon.ts autoResumeAt). On unless the user turned it off.
export function limitResume(): boolean {
  return dbGetMeta("limit_resume") !== "off"
}

export function setLimitResume(on: unknown) {
  if (typeof on !== "boolean") throw new ApiError(400, "limit 要填 true 或 false")
  dbSetMeta("limit_resume", on ? "on" : "off")
  refreshRooms()
  return { limit: on }
}

// A new name for the user. What they said, the tasks they own and what they
// did on tasks now read with it, in every project (including full SQLite history).
export function setUserName(input: unknown) {
  const name = asString(input)?.trim()
  checkName(name)
  const old = userName()
  if (name === old) return { name }
  const rt = runtime()
  for (const current of rt.rooms.values()) {
    if (current.state.agents.some((agent) => agent.name === name)) {
      throw new ApiError(409, `「${name}」已经是一个 AI 席位的名字，换一个，免得 @ 分不清`)
    }
  }
  inTransaction(() => {
    for (const current of rt.rooms.values()) {
      const state = current.state
      let touched = false
      for (const message of state.messages) {
        if (message.authorId === "human" && message.authorName !== name) {
          message.authorName = name
          touched = true
        }
      }
      dbRewriteMessages(current.id, (message) => {
        if (message.authorId === "human" && message.authorName !== name) {
          message.authorName = name
          touched = true
          return true
        }
        return false
      })
      for (const task of state.tasks) {
        let taskTouched = false
        if (task.ownerId === "human") {
          task.ownerName = name
          taskTouched = true
        }
        if (task.review?.by === old) {
          task.review.by = name
          taskTouched = true
        }
        for (const item of [...task.history, ...(task.steps ?? [])]) {
          if ("actor" in item && item.actor === old) item.actor = name
          else if ("by" in item && item.by === old) item.by = name
          else continue
          taskTouched = true
        }
        if (taskTouched) {
          touched = true
          dbPutTask(current.id, task)
        }
      }
      if (touched) {
        state.rev += 1
        dbSaveRoomHeader(current.id, state)
        rt.bus.emit("room", current.id)
      }
    }
    dbSetMeta("user_name", name)
  })
  userStore.__benchUserName = name
  userStore.__benchUserDataPath = process.env.BENCH_DATA_DIR || ""
  return { name }
}

export function listProjects(): Project[] {
  const now = Date.now()
  return orderProjects(runtime().projects).map((item) =>
    inProject(item.id, () => {
      const state = room().state
      const seats = state.agents.map((agent) => present(agent, now))
      const asking = new Set([
        ...permitsFor(item.id).map((permit) => permit.agentId),
        ...dbOpenAskAuthorIds(item.id),
      ])
      const review = new Set(state.tasks.filter(awaitingReview).flatMap((task) => (task.ownerId ? [task.ownerId] : [])))
      const spoke = new Map<string, number>()
      for (const message of state.messages) if (message.kind !== "system") spoke.set(message.authorId, message.createdAt)
      const rank = (agent: PublicAgent) => (agent.status === "working" ? 0 : asking.has(agent.id) ? 1 : 2)
      const bench = [...seats]
        .sort((a, b) => rank(a) - rank(b) || (spoke.get(b.id) ?? b.createdAt) - (spoke.get(a.id) ?? a.createdAt))
        .slice(0, 3)
        // Who gets a place goes by what they're doing; where they sit goes by
        // when they joined, so seats don't swap places as statuses change.
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((agent) => ({
          id: agent.id,
          name: agent.name,
          color: agent.color,
          agentName: agent.agentName,
          model: agent.model,
          demo: agent.demo,
          status: agent.status,
          waiting: asking.has(agent.id),
          review: review.has(agent.id),
          saidAt: spoke.get(agent.id),
        }))
      return {
        ...projectInfo(item.id),
        seats: seats.length,
        online: seats.filter((agent) => agent.status !== "offline").length,
        working: seats.filter((agent) => agent.status === "working").length,
        // The patrol's notes to the desk's AI (Message.risk) are not shown, so they are no news.
        lastAt: Math.max(item.createdAt, state.messages.findLast((message) => !message.risk)?.createdAt ?? 0),
        lastOtherAt:
          state.messages.findLast((message) => message.kind !== "system" && message.authorId !== "human" && !message.risk)?.createdAt ?? 0,
        waiting: permitsFor(item.id).length + dbCountOpenAsks(item.id) + state.tasks.filter(awaitingReview).length,
        bench,
        names: seats.map((agent) => agent.name),
        lastEnd: lastEndOf(state.messages),
        ...(item.front ? { notice: readFrontNotice() } : {}),
      }
    }),
  )
}

// The newest 「【本轮结束】」 a seat posted: the page turns a new one in a
// project the user isn't looking at into a desktop notification.
// The desk's latest notice to the user (lib/front.ts frontNotify), on the front
// project in the list for the page to show (components/room/notify.ts).
export const FRONT_NOTICE_KEY = "front.notice"
export function readFrontNotice(): { id: string; at: number; text: string } | undefined {
  try {
    const parsed = JSON.parse(dbGetMeta(FRONT_NOTICE_KEY) ?? "")
    return parsed && typeof parsed.id === "string" ? parsed : undefined
  } catch {
    return undefined
  }
}

function lastEndOf(messages: Message[]): ProjectEnd | undefined {
  const found = messages.findLast((message) => message.end && !message.recalled && message.authorId !== "human")
  if (!found) return undefined
  const text = found.text.replace(END_MARK, "").replace(/\s+/g, " ").trim()
  return { id: found.id, at: found.createdAt, name: found.authorName, color: found.authorColor, text: text.length > 140 ? `${text.slice(0, 139)}…` : text }
}

function resolveProjectDir(rawInput: unknown, fallback?: string): string | undefined {
  if (rawInput === undefined) return fallback
  const raw = (asString(rawInput) ?? "").replace(/^~(?=\/|$)/, homedir())
  if (!raw) return undefined
  if (!path.isAbsolute(raw)) throw new ApiError(400, "目录要填完整路径，比如 /home/you/project 或 C:\\work\\project")
  const resolved = path.resolve(raw)
  if (!existsSync(resolved)) throw new ApiError(400, `${resolved} 不存在`)
  return resolved
}

function projectFields(body: Record<string, unknown>, current?: ProjectRecord) {
  const isFront = Boolean(current?.front)
  const name = body.name === undefined && current ? current.name : clip(asString(body.name) ?? "", 24)
  if (!name) throw new ApiError(400, "给项目起个名字")
  if (/[「」"\n]/.test(name)) throw new ApiError(400, "项目名里不要有引号、「」或换行")
  if (isFront && name !== "前台") throw new ApiError(400, "前台项目的名字固定为「前台」")
  if (!isFront && name === "前台") throw new ApiError(400, "「前台」是保留名字；开启前台请传 front: true")
  const taken = runtime().projects.find((item) => item.name.toLowerCase() === name.toLowerCase() && item.id !== current?.id)
  if (taken) throw new ApiError(409, `已经有叫「${name}」的项目了`)
  const dir = resolveProjectDir(body.dir, current?.dir)
  return { name, dir }
}

export function createProject(input: unknown): { project: ProjectInfo; existed?: true } {
  const body = asRecord(input)
  const rt = runtime()
  if (body.front === true) {
    const existing = rt.projects.find((item) => item.front)
    if (existing) return { project: projectInfo(existing.id), existed: true }
    const nameTaken = rt.projects.find((item) => item.name === "前台")
    if (nameTaken) throw new ApiError(409, "已经有叫「前台」的普通项目了，先给它改个名再开启前台")
    const dir = resolveProjectDir(body.dir)
    const record: ProjectRecord = {
      id: uid("p"),
      name: "前台",
      ...(dir ? { dir } : {}),
      front: true,
      createdAt: Date.now(),
    }
    rt.projects.unshift(record)
    rt.rooms.set(record.id, { id: record.id, state: emptyState() })
    saveProjects()
    return { project: projectInfo(record.id) }
  }
  if (body.front !== undefined && body.front !== false) {
    throw new ApiError(400, "front 只能填 true")
  }
  const fields = projectFields(body)
  const record: ProjectRecord = { id: uid("p"), ...fields, createdAt: Date.now() }
  rt.projects.push(record)
  rt.rooms.set(record.id, { id: record.id, state: emptyState() })
  if (body.check === "auto") setProjectCheckMode(record.id, true)
  saveProjects()
  return { project: projectInfo(record.id) }
}

export function updateProject(id: string, input: unknown) {
  const record = runtime().projects.find((item) => item.id === id)
  if (!record) throw new ApiError(404, "没有这个项目")
  const body = asRecord(input)
  if (!record.front && body.front === true) throw new ApiError(400, "普通项目不能改成前台")
  if (record.front && body.front === false) throw new ApiError(400, "前台标记不能去掉")
  if (!record.front && body.check !== undefined) {
    if (body.check === "auto") {
      setProjectCheckMode(id, true)
    } else if (body.check === null || body.check === "" || body.check === "none" || body.check === false) {
      setProjectCheckMode(id, false)
    } else {
      throw new ApiError(400, "check 只能是 auto 或空")
    }
  }
  Object.assign(record, projectFields(body, record))
  saveProjects()
  inProject(id, () => {
    if (body.check === "auto") {
      for (const agent of room().state.agents) delete agent.checker
    }
    bumpRev()
    commit()
  })
  return { project: projectInfo(id) }
}

// Deletes a project and everything in its room. The seats' sessions are left
// alone; they can join another project.
export function deleteProject(id: string) {
  const rt = runtime()
  const target = rt.projects.find((item) => item.id === id)
  if (!target || !rt.rooms.has(id)) throw new ApiError(404, "没有这个项目")
  if (rt.projects.length === 1) throw new ApiError(400, "至少要留一个项目")
  if (!target.front && rt.projects.filter((item) => !item.front && item.id !== id).length === 0) {
    throw new ApiError(400, "至少要留一个项目")
  }
  rt.projects = rt.projects.filter((item) => item.id !== id)
  rt.rooms.delete(id)
  setProjectCheckMode(id, false)
  dbDeleteProject(id)
  saveProjects()
  rt.bus.emit("room", id)
  return { deleted: id }
}

// Which project a joining seat goes into: the one it names; else the one this
// session already sits in; else the one whose folder holds its working
// directory (the deepest such folder); else the only project there is.
export function pickProject(input: unknown): ProjectInfo {
  const body = asRecord(input)
  const named = asString(body.project)
  if (named) return projectInfo(findProject(named).id)
  const agentName = asString(body.agentName ?? body.agent_name ?? body.agent)
  const uuid = asString(body.uuid ?? body.session)
  if (agentName && uuid) {
    for (const [id, item] of runtime().rooms) {
      if (item.state.agents.some((agent) => agent.agentName === agentName && agent.session === uuid)) return projectInfo(id)
    }
  }
  const cwd = asString(body.cwd)
  if (cwd && path.isAbsolute(cwd)) {
    const inside = runtime()
      .projects.filter((item) => item.dir && (cwd === item.dir || cwd.startsWith(`${item.dir}${path.sep}`)))
      .sort((a, b) => (b.dir?.length ?? 0) - (a.dir?.length ?? 0))
    if (inside[0]) return projectInfo(inside[0].id)
  }
  const all = runtime().projects
  if (all.length === 1) return projectInfo(all[0].id)
  const regular = all.filter((item) => !item.front)
  if (regular.length === 1) return projectInfo(regular[0].id)
  const list = all.map((item) => `「${item.name}」${item.dir ? `（${item.dir}）` : ""}`).join("、")
  // Not 409: bridges from before projects read any 409 on join as "name taken".
  throw new ApiError(
    400,
    `房间里有几个项目：${list}。问用户进哪个，再调用 bench_join 并填 project。bench_join 没有 project 参数的话，你的 bench 工具是分项目之前的旧版，请用户重开这个会话再接入。`,
  )
}

function persist() {
  const current = room()
  inTransaction(() => {
    dbSaveRoomHeader(current.id, current.state)
    dbSyncSeats(current.id, current.state.agents)
  })
}

function emit() {
  runtime().bus.emit("room", room().id)
}

// Changes to one project's room.
export function subscribe(project: string, listener: () => void) {
  const bus = runtime().bus
  const on = (id: string) => id === project && listener()
  bus.on("room", on)
  return () => bus.off("room", on)
}

// Changes to the project list, or to what it shows of each project.
export function subscribeProjects(listener: () => void) {
  const bus = runtime().bus
  bus.on("projects", listener)
  bus.on("room", listener)
  return () => {
    bus.off("projects", listener)
    bus.off("room", listener)
  }
}

// Called inside the message's project, so the listener acts on it too.
export function onMessage(listener: (message: Message) => void) {
  const bus = runtime().bus
  bus.on("message", listener)
  return () => bus.off("message", listener)
}

function uid(prefix: string) {
  return `${prefix}_${randomBytes(4).toString("hex")}`
}

function colorFor(name: string) {
  let hash = 0
  for (const char of name) hash = (hash * 33 + char.charCodeAt(0)) >>> 0
  return COLORS[hash % COLORS.length] ?? COLORS[0]
}

function publicBindings(list: SeatBinding[] | undefined): PublicSeatBinding[] | undefined {
  if (!list || list.length === 0) return undefined
  return list.map(({ session: _session, ...rest }, index) => {
    void _session
    return { ...rest, index }
  })
}

function latestStepLine(run: NonNullable<ReturnType<typeof activeRun>>): string | undefined {
  for (let i = run.steps.length - 1; i >= 0; i -= 1) {
    const step = run.steps[i]
    const line = liveLine(step)
    if (line) return clip(line, 120)
    if (step.kind === "tool" && step.title) {
      return clip(liveToolLine(step) ?? `正在${step.title}`, 120)
    }
  }
  return undefined
}

function present(agent: Agent, now = Date.now()): PublicAgent {
  // A seat the room has woken is working until that run ends, even through a
  // quiet stretch (a client queueing, a long command) longer than STALE_MS.
  const run = activeRun(agent.id)
  const liveStep = run ? (getRunLive(run.id) ?? latestStepLine(run)) : undefined
  const laneView = readLaneSnapshot(agent.id)
  const hasProfile = Boolean(agent.profile && (agent.profile.persona.trim() || agent.profile.memory.trim()))
  const waitingNow = (waitingOf().get(agent.id) ?? 0) > 0
  const state = seatState(
    {
      status: agent.status,
      statusAt: agent.statusAt,
      lastSeenAt: waitingNow ? Math.max(agent.lastSeenAt, now) : agent.lastSeenAt,
      running: Boolean(run),
      ranUntil: agent.ranUntil,
    },
    now,
  )
  return {
    id: agent.id,
    name: agent.name,
    model: agent.model,
    modelPick: agent.modelPick,
    effortPick: agent.effortPick,
    speedPick: agent.speedPick,
    windowPick: agent.windowPick,
    compactPct: agent.compactPct,
    role: agent.role,
    strengths: agent.strengths,
    status: state.status,
    unsure: state.unsure,
    ranUntil: agent.ranUntil,
    doing: agent.doing,
    color: agent.color,
    demo: agent.demo,
    agentName: agent.agentName ?? "",
    hasSession: Boolean(agent.agentName && agent.session),
    callable: Boolean(!agent.pullOnly && agent.agentName && agent.session) && hasAdapter(agent.agentName ?? ""),
    pullOnly: agent.pullOnly || undefined,
    standby: waitingNow,
    runId: run?.id,
    liveStep,
    runStartedAt: run?.startedAt,
    stepAt: run ? (run.steps.at(-1)?.at ?? run.startedAt) : undefined,
    fullAccess: hasFull(agent.id) || undefined,
    autoFull: agent.autoFull || undefined,
    checker: agent.checker || undefined,
    gister: agent.gister || undefined,
    terminal: terminalOpen(agent.id) || undefined,
    queuedCount: laneView?.queuedCount || undefined,
    queuePaused: laneView?.paused || undefined,
    queuedItems: laneView && laneView.queuedItems.length > 0 ? laneView.queuedItems.slice(0, 20) : undefined,
    retry: laneView?.retry,
    hasProfile: hasProfile || undefined,
    previousBindings: publicBindings(agent.previousBindings),
    createdAt: agent.createdAt,
    lastSeenAt: agent.lastSeenAt,
  }
}

function sortAgents(agents: PublicAgent[]) {
  const rank: Record<AgentStatus, number> = {
    working: 0,
    blocked: 1,
    idle: 2,
    offline: 3,
  }
  // Offline seats: the one seen last comes first. Seats that are online keep
  // their seating order: by last-seen they swapped places with every pulse.
  return [...agents].sort(
    (a, b) => rank[a.status] - rank[b.status] || (a.status === "offline" ? b.lastSeenAt - a.lastSeenAt : 0),
  )
}

function sortTasks(tasks: Task[]) {
  const rank: Record<TaskStatus, number> = { doing: 0, blocked: 1, open: 2, done: 3 }
  return [...tasks].sort(
    (a, b) => rank[a.status] - rank[b.status] || b.updatedAt - a.updatedAt,
  )
}

function snapshotTasks(tasks: Task[], now = Date.now()): Task[] {
  const sorted = sortTasks(tasks)
  const active = sorted.filter((t) => t.status !== "done")
  const cutoff = now - SNAPSHOT_DONE_WINDOW_MS
  const done = sorted.filter((t) => t.status === "done" && t.updatedAt >= cutoff)
  return [...active, ...done]
}

export function queryDoneTasks(opts: { before?: string | number; limit?: number } = {}) {
  const allDone = sortTasks(room().state.tasks.filter((t) => t.status === "done"))
  const doneTotal = allDone.length
  const cap = Math.max(1, Math.min(100, Number(opts.limit) || 30))
  let rest = allDone
  const rawBefore = opts.before
  if (typeof rawBefore === "string" && rawBefore.trim().startsWith("t_")) {
    const idx = allDone.findIndex((t) => t.id === rawBefore.trim())
    rest = idx >= 0 ? allDone.slice(idx + 1) : []
  } else if (rawBefore !== undefined && rawBefore !== "") {
    const ts = Number(rawBefore)
    if (Number.isFinite(ts) && ts > 0) {
      rest = allDone.filter((t) => t.updatedAt < ts)
    }
  }
  const tasks = rest.slice(0, cap)
  return {
    tasks,
    doneTotal,
    hasMore: rest.length > tasks.length,
  }
}

// Read-only lookup across all tasks in the current room (bypassing snapshotTasks'
// 48h done-task cutoff) for tasks signed off despite check issues since `since`.
export function queryRecentIssueTasks(since: number): Task[] {
  return room().state.tasks.filter((t) => isRecentIssuePass(t, since))
}

// Cross-project sign-off history uses the review date, independent of the room's display window.
export function* passedTasksSince(since: number) {
  const { projects, rooms } = runtime()
  for (const project of projects) {
    if (project.front) continue
    for (const task of rooms.get(project.id)?.state.tasks ?? []) {
      const review = task.review
      if (review?.state === "passed" && review.at >= since) yield { project, task, review }
    }
  }
}

export function findTaskById(taskId: string): Task | undefined {
  const clean = taskId.trim()
  return room().state.tasks.find((task) => task.id === clean)
}

export function getTaskById(taskId: string): Task {
  const found = findTaskById(taskId)
  if (!found) throw new ApiError(404, "这个项目里没有这条待办")
  return found
}

export function snapshot(): RoomSnapshot {
  const current = room()
  const state = current.state
  const talk = talkSince(summaryBase())
  const chars = talk.reduce((sum, message) => sum + withAttachments(message.text, message.attachments).length, 0)
  const firstHotSeq = state.messages[0]?.seq
  const openAsks = firstHotSeq !== undefined && firstHotSeq > 1 ? dbLoadOpenAsks(current.id, firstHotSeq) : undefined
  const totalMessages = dbCountMessages(current.id)
  const seats = state.agents.map((agent) => present(agent))
  const owed = owesOf(
    seats.map((seat) => ({ seat, legacy: findAgent(seat.id) })),
    state.tasks,
    state.messages,
    openAsks,
  )
  for (const seat of seats) seat.owes = owed.get(seat.id)
  const helpSeatIds = new Set<string>([
    ...permitsFor(current.id).map((p) => p.agentId),
    ...[...(openAsks ?? []), ...state.messages]
      .filter((m) => m.ask?.state === "open")
      .map((m) => m.authorId),
  ])
  const workflowRuns = dbListWorkflowRuns(current.id).map((wfRun) => {
    if (wfRun.status !== "running") return wfRun
    let needsHelp = false
    const stages = wfRun.stages.map((st, idx) => {
      if (idx !== wfRun.currentStage) return st
      const nodes = st.nodes.map((node) => {
        if (node.status === "running" && node.seatId && helpSeatIds.has(node.seatId)) {
          needsHelp = true
          return { ...node, status: "waiting_help" as const }
        }
        return node
      })
      return { ...st, nodes }
    })
    return needsHelp ? { ...wfRun, status: "waiting_help" as const, stages } : wfRun
  })
  return {
    project: projectInfo(current.id),
    workflows: listWorkflows(current.id),
    workflowRuns,
    agents: sortAgents(seats),
    messages: state.messages,
    tasks: snapshotTasks(state.tasks),
    doneTotal: state.tasks.filter((t) => t.status === "done").length,
    openAsks: openAsks && openAsks.length > 0 ? openAsks : undefined,
    totalMessages,
    seq: state.seq,
    rev: state.rev,
    summary: state.summary ?? null,
    sinceSummary: { count: talk.length, chars },
    summaryDue: chars >= CATCH_UP_CHARS,
    summaryHeld: chars >= CATCH_UP_CHARS && summaryHeldFor(current.id, summaryBase()),
    summaryWriter: current.summaryJob?.agentId ?? null,
    relayClosed: state.relayClosed === true,
    permits: permitsFor(current.id),
    userName: userName(),
    netRetry: netRetry(),
    limitResume: limitResume(),
    autoAccept: autoAcceptSince() > 0,
  }
}

// Where the talk a summary would cover starts: the last summary or skip.
export function summaryBaseSeq() {
  return summaryBase()
}

function summaryBase() {
  const state = room().state
  return Math.max(state.summary?.upToSeq ?? 0, state.summarySkipSeq ?? 0)
}

function talkSince(after: number) {
  const current = room()
  const firstHotSeq = current.state.messages[0]?.seq
  if (firstHotSeq !== undefined && after < firstHotSeq - 1) {
    return dbLoadTalkAfter(current.id, after)
  }
  return current.state.messages.filter((message) => message.seq > after && message.kind !== "system" && !message.recalled)
}

// A message as an agent reads it: its id, so it can answer that one, and
// what it was answering. The summary writer gets them without ids.
// `viewer`: the seat the line is for, which a verdict on its own task names as 你.
export function talkLine(message: Message, ids = true, viewer?: string) {
  const time = new Date(message.createdAt).toTimeString().slice(0, 5)
  const head = ids ? `${time} [${message.id}] ${message.authorName}` : `${time} ${message.authorName}`
  const answer = replyOf(message)
  const hint = answer ? `（回复${ids ? ` [${answer.id}]` : ""} ${answer.authorName}：${answer.gist}）` : ""
  const text = ids && message.wakeText ? message.wakeText : message.text
  return `${head}${hint}：${withAttachments(text, message.attachments)}${verdictNote(message, ids, viewer)}`
}

function verdictNote(message: Message, ids: boolean, viewer?: string) {
  const owner = message.verdict?.ownerId
  if (!owner) return ""
  const name = owner === viewer ? "你" : (findAgent(owner)?.name ?? "已离开的席位")
  return ids ? `（负责人：${name}，席位 ${owner}，待办 ${message.verdict?.taskId}）` : `（负责人：${name}）`
}

// One line of a message, enough to tell which one is meant.
function gist(message: Message) {
  const line = message.text.replace(/\s+/g, " ").trim()
  if (!line) return message.attachments?.length ? `[附件 ${message.attachments.length} 个]` : ""
  return line.length > 30 ? `${line.slice(0, 30)}…` : line
}

function findMessageAny(id: string | undefined): Message | undefined {
  if (!id) return undefined
  const current = room()
  return current.state.messages.find((item) => item.id === id) ?? dbGetMessage(current.id, id) ?? undefined
}

export function readInInbox(messageId: string, seatId: string) {
  return findMessageAny(messageId)?.inboxReadBy?.includes(seatId) === true
}

// The message this one answers, if it is still in the room.
function replyOf(message: Message) {
  if (!message.replyTo) return undefined
  const target = findMessageAny(message.replyTo)
  return target ? { id: target.id, authorName: target.authorName, gist: gist(target) } : undefined
}

function withReply(message: Message) {
  const reply = replyOf(message)
  return reply ? { ...message, reply } : message
}

// A message as data, for an agent that wants the whole thread the way the
// page shows it: who said it (a person, an agent or the room), whom it calls,
// what it answers, what it carries.
function structured(message: Message) {
  const names = (ids: string[]) => ids.map((id) => findAgent(id)?.name ?? id)
  return {
    id: message.id,
    seq: message.seq,
    kind: message.kind,
    at: new Date(message.createdAt).toISOString(),
    author: {
      id: message.authorId,
      name: message.authorName,
      type: message.authorId === "human" ? "human" : message.authorId === "room" ? "room" : "agent",
    },
    text: message.text,
    mentions: names(message.mentions),
    replyTo: message.replyTo,
    reply: replyOf(message),
    attachments: message.attachments,
    ask: message.ask,
    recalled: message.recalled ? true : undefined,
    taskId: message.taskId,
    verdict: message.verdict && {
      taskId: message.verdict.taskId,
      state: message.verdict.state,
      owner: message.verdict.ownerId
        ? { id: message.verdict.ownerId, name: findAgent(message.verdict.ownerId)?.name ?? null }
        : null,
    },
    handoff: message.handoff,
    end: message.end,
  }
}

const MESSAGES_LIMIT = 200

// The room's talk as data, backed by full SQLite history.
// `chain`: every message of the reply chain that message is in.
// `about`: what a seat said, was called in, or handed on.
// `q`: full-text / substring search across messages.
// `before`: only messages older than that seq, to page back. Newest `limit` kept.
export function messagesFor(input: unknown) {
  const body = asRecord(input)
  actorFrom(body)
  const current = room()
  const singleId = asString(body.id)
  if (singleId) {
    const found = findMessageAny(singleId)
    if (!found) throw new ApiError(404, "这条消息不在房间里了")
    return { messages: [structured(found)], raw: [found], hasMore: false, roomSeq: current.state.seq }
  }
  const chain = asString(body.chain)
  if (chain && !findMessageAny(chain)) {
    throw new ApiError(404, "这条消息不在房间里了")
  }
  const about = asString(body.about)
  let seatId: string | undefined
  if (about) {
    const seat = resolveAgent(about)
    if (!seat) throw new ApiError(404, `没有叫 ${about} 的席位`)
    seatId = seat.id
  }
  const query = asString(body.q ?? body.query)?.trim() || undefined
  const before = Number(body.before ?? 0)
  const beforeSeq = Number.isFinite(before) && before > 0 ? before : undefined
  const asked = Number(body.limit ?? 50)
  const limit = Math.min(MESSAGES_LIMIT, Math.max(1, Number.isFinite(asked) ? Math.floor(asked) : 50))
  const { messages: page, hasMore } = dbQueryMessages(current.id, {
    chainId: chain || undefined,
    seatId,
    query,
    beforeSeq,
    limit,
  })
  return {
    messages: page.map(structured),
    raw: body.raw === true ? page : undefined,
    hasMore,
    roomSeq: current.state.seq,
  }
}

function bumpRev() {
  room().state.rev += 1
}

// Every project's room, when something they all show changed (the wake commands).
export function refreshRooms() {
  for (const id of runtime().rooms.keys()) {
    inProject(id, () => {
      bumpRev()
      commit()
    })
  }
}

// The patrol's note at the front desk (lib/patrol.ts, t_8c888d57): for the
// desk's AI only, the page doesn't show it (the user sees one desk, AverageJoe
// 2026-11-16 m_2dab84ab). Said by 「巡查」, which is no seat; with `wake` it
// calls the desk's AI, otherwise the AI reads it the next time it is woken.
// Call it inside the desk's project.
export function postRisk(risk: PatrolRisk, text: string, wake: boolean) {
  const desk = room().state.agents.find((agent) => !agent.demo)
  const message = appendMessage({
    kind: "chat",
    authorId: "patrol",
    authorName: "巡查",
    authorColor: "#b45309",
    authorDemo: false,
    text: clip(text, 4000),
    mentions: wake && desk ? [desk.id] : [],
    risk,
  })
  commit()
  runtime().bus.emit("message", message)
  return message
}

// These messages were handed to a seat in the middle of its run.
export function markReached(ids: string[], agentId: string) {
  const agent = findAgent(agentId)
  if (!agent) return
  const current = room()
  const at = Date.now()
  inTransaction(() => {
    for (const id of ids) {
      const hot = current.state.messages.find((m) => m.id === id)
      const target = hot ?? dbGetMessage(current.id, id)
      if (!target) continue
      const list = (target.reached ?? []).filter((item) => item.id !== agent.id)
      target.reached = [...list, { id: agent.id, name: agent.name, at }]
      dbPutMessage(current.id, target)
    }
  })
  bumpRev()
  commit()
}

// What became of these messages' call to a seat (Message.calls). `from`: only
// where the call is now in one of these states, so a late note never
// overwrites an outcome; `run`: only the calls that wake made.
export function markCalls(
  ids: string[],
  agentId: string,
  state: CallState,
  extra: { runId?: string; note?: string; from?: CallState[]; run?: string } = {},
) {
  if (ids.length === 0) return
  const agent = findAgent(agentId)
  const current = room()
  const at = Date.now()
  let changed = false
  inTransaction(() => {
    for (const id of new Set(ids)) {
      const hot = current.state.messages.find((m) => m.id === id)
      const target = hot ?? dbGetMessage(current.id, id)
      if (!target || target.recalled) continue
      const before = target.calls?.find((item) => item.id === agentId)
      if (extra.from && !(before && extra.from.includes(before.state))) continue
      if (extra.run && before?.runId !== extra.run) continue
      if (before?.state === state && before.note === extra.note) continue
      const name = agent?.name ?? before?.name
      if (!name) continue
      const call: Call = { id: agentId, name, state, at }
      // A direct pickup (terminal or wait loop) belongs to no old CLI attempt.
      const runId = extra.runId ?? (state === "picked" && !extra.run ? undefined : before?.runId)
      if (runId) call.runId = runId
      if (extra.note) call.note = clip(extra.note, 160)
      target.calls = [...(target.calls ?? []).filter((item) => item.id !== agentId), call]
      dbPutMessage(current.id, target)
      changed = true
    }
  })
  if (!changed) return
  bumpRev()
  commit()
}

// Calls still on their way, as the hot window has them: after a restart the
// room checks each against what it really holds (lib/summon.ts).
export function openCalls() {
  const list: { messageId: string; seq: number; call: Call }[] = []
  for (const message of room().state.messages) {
    for (const call of message.calls ?? []) {
      if (["queued", "held", "started", "picked", "retrying"].includes(call.state)) list.push({ messageId: message.id, seq: message.seq, call })
    }
  }
  return list
}

// The messages a wake was answering.
export function callsOfRun(runId: string) {
  return room().state.messages.filter((message) => message.calls?.some((call) => call.runId === runId)).map((message) => message.id)
}

// Whether the seat said anything in the room during that wake.
export function saidInRun(agentId: string, runId: string) {
  return room().state.messages.some((message) => message.runId === runId && message.authorId === agentId && message.kind !== "system")
}

// A seat spoke outside any wake of the room's (its own wait loop, its terminal,
// its own window): the calls it took there count as answered.
export function settleCalls(agentId: string) {
  const ids = room().state.messages
    .filter((message) => message.calls?.some((call) => call.id === agentId && !call.runId && call.state === "picked"))
    .map((message) => message.id)
  markCalls(ids, agentId, "answered", { from: ["picked"] })
}

// A wake of the room's ended for this seat, however it went.
export function ranUntilNow(agentId: string) {
  const agent = findAgent(agentId)
  if (!agent) return
  agent.ranUntil = Date.now()
  bumpRev()
  commit()
}

// Something the snapshot shows changed outside the room's own state.
export function roomChanged() {
  const current = room()
  const rev = current.state.rev + 1
  // A reconnecting page ignores snapshots older than the last one it saw.
  dbSaveRoomRevision(current.id, rev)
  current.state.rev = rev
  emit()
}

function nextSeq() {
  const state = room().state
  state.seq += 1
  state.rev += 1
  return state.seq
}

function commit() {
  persist()
  emit()
}

function findAgent(id: string) {
  return room().state.agents.find((agent) => agent.id === id)
}

function resolveAgent(ref: string) {
  const agents = room().state.agents
  return (
    agents.find((agent) => agent.id === ref || agent.name === ref) ??
    agents.find((agent) => agent.formerNames?.includes(ref))
  )
}

function checkName(name: string | undefined): asserts name is string {
  if (!name || !NAME_RE.test(name) || RESERVED.has(name.toLowerCase()) || RESERVED.has(name)) {
    throw new ApiError(400, "名字用 1 到 24 个字母、数字或中文，不要空格，方便别人 @你")
  }
}

// Mentions are kept as seat ids; the name is only how they read. A message
// is said in current names: an @ to a seat's former name becomes its name
// now, so who it reaches is settled when it is sent.
// The front desk seats one AI (AverageJoe 2026-11-16, t_31cd7f9e): a second
// one, joined or opened from the page, is turned away.
export function checkFrontSeat() {
  if (!projectInfo(room().id).front) return
  const sitting = room().state.agents.find((agent) => !agent.demo)
  if (sitting) throw new ApiError(409, `前台只坐一个 AI，现在是 ${sitting.name}。要换人先把它移出，或在它的菜单里换客户端`)
}

// The AI that last said something in this room and still has a seat here.
function lastSpeaker() {
  const { agents, messages } = room().state
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.kind === "system" || message.authorId === "human") continue
    const agent = agents.find((item) => item.id === message.authorId)
    if (agent && !agent.demo) return agent
  }
  return undefined
}

function lockMentions(text: string) {
  const agents = room().state.agents
  const current = new Set(agents.map((agent) => agent.name))
  let out = text
  for (const agent of agents) {
    for (const old of agent.formerNames ?? []) {
      if (!current.has(old)) out = out.replace(mentionPattern(old), `@${agent.name}`)
    }
  }
  return { text: out, mentions: mentionedAgentIds(out, agents) }
}

// A new name for a seat, by the user from the page or by the seat itself
// (bench_join with another name). Everything that points at the seat holds
// its id, so the old messages follow: what it said and the @s to it now read
// with the new name.
export function renameAgent(id: string, input: unknown) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  const name = asString(input)?.trim()
  checkName(name)
  const old = agent.name
  if (name === old) return { agent: present(agent) }
  const current = room()
  if (current.state.agents.some((other) => other.id !== id && other.name === name)) {
    throw new ApiError(409, `已经有人叫 ${name}，换个名字`)
  }
  agent.name = name
  agent.formerNames = [old, ...(agent.formerNames ?? []).filter((item) => item !== name && item !== old)].slice(0, 5)
  const pattern = mentionPattern(old)
  inTransaction(() => {
    for (const message of current.state.messages) {
      if (message.authorId === id) message.authorName = name
      if (message.mentions.includes(id)) message.text = message.text.replace(pattern, `@${name}`)
    }
    dbRewriteMessages(current.id, (message) => {
      let changed = false
      if (message.authorId === id && message.authorName !== name) {
        message.authorName = name
        changed = true
      }
      if (message.mentions.includes(id)) {
        const replaced = message.text.replace(pattern, `@${name}`)
        if (replaced !== message.text) {
          message.text = replaced
          changed = true
        }
      }
      return changed
    })
    for (const task of current.state.tasks) {
      if (task.ownerId === id) {
        task.ownerName = name
        dbPutTask(current.id, task)
      }
    }
  })
  if (agent.profile) writeSeatMarkdown(agent.id, agent.name, agent.role, agent.profile)
  postSystem(clip(`${old} 改名为 ${name}（@${old} 仍有效）`, 30))
  return { agent: present(agent) }
}

// ---- Seat profile (persona & long-term memory) and cross-vendor rebinding ----

export function getSeatProfile(id: string) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  return {
    agent: present(agent),
    profile: agent.profile ?? { persona: "", memory: "", updatedAt: 0 },
    markdownPath: seatMarkdownPath(agent.id),
  }
}

export function setSeatProfile(
  id: string,
  input: { persona?: string; memory?: string },
  byAgentSelf = false,
) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  const persona =
    input.persona !== undefined
      ? clip(input.persona.trim(), MAX_PERSONA_CHARS)
      : (agent.profile?.persona ?? "")
  const memory =
    input.memory !== undefined
      ? clip(input.memory.trim(), MAX_MEMORY_CHARS)
      : (agent.profile?.memory ?? "")
  const updatedAt = Date.now()
  if (!persona && !memory) {
    delete agent.profile
  } else {
    agent.profile = { persona, memory, updatedAt }
  }
  if (!byAgentSelf) agent.profileDirty = true
  writeSeatMarkdown(agent.id, agent.name, agent.role, agent.profile)
  bumpRev()
  commit()
  return {
    agent: present(agent),
    profile: agent.profile ?? { persona: "", memory: "", updatedAt },
    markdownPath: seatMarkdownPath(agent.id),
  }
}

function appendMemoryEntry(existing: string, note: string) {
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ")
  const formatted = note.startsWith("- ") || note.startsWith("* ") ? note : `- [${stamp}] ${note}`
  const combined = existing.trim() ? `${existing.trim()}\n${formatted}` : formatted
  if (combined.length <= MAX_MEMORY_CHARS) return combined
  // Trim oldest lines when full so new lessons always land cleanly.
  const lines = combined.split("\n")
  while (lines.length > 1 && lines.join("\n").length > MAX_MEMORY_CHARS) {
    lines.shift()
  }
  return lines.join("\n").slice(-MAX_MEMORY_CHARS)
}

export function memoryAction(input: unknown) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  let target: Agent | undefined
  if (actor.type === "agent") {
    const named = asString(body.seat)
    target = named ? resolveAgent(named) : findAgent(actor.id)
    if (!target) throw new ApiError(404, "没有找到对应席位")
    const action = asString(body.action) ?? "read"
    if (action !== "read" && target.id !== actor.id) {
      throw new ApiError(403, "只能修改自己席位的长期记忆；看队友档案可用 action: read")
    }
  } else {
    const ref = asString(body.targetId ?? body.seat)
    if (!ref) throw new ApiError(400, "请指明席位 targetId 或 seat")
    target = resolveAgent(ref)
    if (!target) throw new ApiError(404, `没有叫 ${ref} 的席位`)
  }

  const action = asString(body.action) ?? "read"
  if (action === "read") {
    return getSeatProfile(target.id)
  }
  if (action === "append") {
    const note = clip((asString(body.note ?? body.text ?? body.memory ?? body.content) ?? "").trim(), 1500)
    if (!note) throw new ApiError(400, "要追加的记忆 note 不能为空")
    const nextMemory = appendMemoryEntry(target.profile?.memory ?? "", note)
    return setSeatProfile(target.id, { memory: nextMemory }, actor.type === "agent")
  }
  if (action === "replace") {
    const memory = body.memory !== undefined ? (asString(body.memory) ?? "") : undefined
    const persona =
      actor.type === "human" && body.persona !== undefined ? (asString(body.persona) ?? "") : undefined
    if (memory === undefined && persona === undefined) {
      throw new ApiError(400, "replace 需要提供 memory（或由用户提供 persona）")
    }
    return setSeatProfile(target.id, { persona, memory }, actor.type === "agent")
  }
  throw new ApiError(400, "action 只能是 read、append 或 replace")
}

// Compact seat briefing injected when a session is fresh, rebound across AI
// vendors, or after its persona/memory was edited.
export function seatBriefing(id: string): string {
  const agent = findAgent(id)
  if (!agent) return ""
  const blocks: string[] = []
  if (agent.reboundFrom) {
    blocks.push(
      `【跨客户端接力说明】你正在接手席位「${agent.name}」（分工：${agent.role}）。此前该席位运行在 ${agent.reboundFrom.agentName}（${agent.reboundFrom.model}），现已切换到当前客户端继续工作，你的席位身份、待办归属和工作目录保持不变。需要查看更早的房间讨论时，可用 bench_messages（支持 q 关键词搜索或 chain 回复链）按需翻阅。`,
    )
  }
  if (agent.profile?.persona?.trim()) {
    blocks.push(`【席位职责与规范】\n${agent.profile.persona.trim()}`)
  }
  if (agent.profile?.memory?.trim()) {
    blocks.push(`【席位长期记忆与备忘】（发现新的关键约定或踩坑结论时，可用 bench_memory 记录）\n${agent.profile.memory.trim()}`)
  }
  const ownedTasks = room().state.tasks.filter((t) => t.ownerId === id && t.status !== "done")
  if (ownedTasks.length > 0 && (agent.reboundFrom || agent.fresh)) {
    const taskLines = ownedTasks.map((t) => {
      const steps = (t.steps ?? [])
        .map((s, idx) => `  ${idx + 1}. [${s.state}] ${s.text}${s.note ? `（${s.note}）` : ""}`)
        .join("\n")
      const brief = t.brief ? `\n  交接记录：已完成 ${t.brief.done}；剩余 ${t.brief.left}；注意 ${t.brief.caveats}` : ""
      return `- [${t.id}] ${t.title}（状态：${t.status}）${t.detail ? `\n  说明：${clip(t.detail, 240)}` : ""}${brief}${steps ? `\n${steps}` : ""}`
    })
    blocks.push(`【当前由你负责的待办】\n${taskLines.join("\n")}`)
  }
  return blocks.join("\n\n")
}

// Internal seat credentials & metadata for `lib/spawn.ts` when rebinding a seat
// to another AI client while keeping the exact same seat id and token.
export function seatCredentials(id: string) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  return {
    id: agent.id,
    token: agent.token,
    name: agent.name,
    role: agent.role,
    workdir: agent.workdir,
    agentName: agent.agentName,
    session: agent.session,
    model: agent.model,
    modelPick: agent.modelPick,
    effortPick: agent.effortPick,
    speedPick: agent.speedPick,
    windowPick: agent.windowPick,
    compactPct: agent.compactPct,
    previousBindings: agent.previousBindings ? [...agent.previousBindings] : [],
  }
}

export function rebindAgent(
  id: string,
  input: {
    agentName: string
    session: string
    model: string
    modelPick?: string | null
    effortPick?: string | null
    speedPick?: string | null
    workdir?: string
    fromRunId?: string
  },
) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  const prevClient = agent.agentName || "未绑定"
  const prevModel = agent.model
  if (agent.agentName && agent.session && (agent.agentName !== input.agentName || agent.session !== input.session)) {
    const entry: SeatBinding = {
      agentName: agent.agentName,
      session: agent.session,
      model: agent.model,
      modelPick: agent.modelPick,
      effortPick: agent.effortPick,
      speedPick: agent.speedPick,
      workdir: agent.workdir,
      switchedAt: Date.now(),
    }
    const rest = (agent.previousBindings ?? []).filter(
      (b) => !(b.agentName === entry.agentName && b.session === entry.session),
    )
    agent.previousBindings = [entry, ...rest].slice(0, 5)
  }
  agent.agentName = input.agentName
  agent.session = input.session
  agent.token = randomBytes(18).toString("hex")
  agent.model = clip(input.model || "默认模型", 48)
  if (input.modelPick) agent.modelPick = input.modelPick
  else delete agent.modelPick
  if (input.effortPick) agent.effortPick = input.effortPick
  else delete agent.effortPick
  if (input.speedPick) agent.speedPick = input.speedPick
  else delete agent.speedPick
  if (input.workdir) agent.workdir = input.workdir
  delete agent.pullOnly
  agent.fresh = true
  agent.reboundFrom = { agentName: prevClient, model: prevModel, runId: input.fromRunId }
  agent.lastSeenAt = Date.now()
  if (agent.status === "offline") agent.status = "idle"
  standbyOf().delete(agent.id)
  postSystem(clip(`${agent.name} 切到 ${input.agentName}（${clip(agent.model, 12)}）`, 30))
  leaveOtherProjects({ agentName: input.agentName, uuid: input.session }, agent.id)
  return { agent: present(agent), token: agent.token }
}

// Replace a lazy `pending-*` placeholder session with the real id returned on
// the seat's first wake (e.g. Antigravity's conversation_id).
export function adoptPendingSession(id: string, realSession: string) {
  const clean = realSession.trim()
  if (!clean || clean.startsWith("pending-")) return null
  const agent = findAgent(id)
  if (!agent || !agent.session?.startsWith("pending-")) return null
  const oldSession = agent.session
  agent.session = clean
  roomChanged()
  return {
    agentName: agent.agentName ?? "",
    oldSession,
    session: clean,
    token: agent.token,
    name: agent.name,
    project: currentProject(),
  }
}

export function restoreAgentBinding(id: string, index: number) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  const list = agent.previousBindings ?? []
  const target = list[index]
  if (!target) throw new ApiError(404, "没有找到这条历史会话记录")
  const prevClient = agent.agentName || "未绑定"
  const prevModel = agent.model
  const nextList = list.filter((_, i) => i !== index)
  if (agent.agentName && agent.session && (agent.agentName !== target.agentName || agent.session !== target.session)) {
    nextList.unshift({
      agentName: agent.agentName,
      session: agent.session,
      model: agent.model,
      modelPick: agent.modelPick,
      effortPick: agent.effortPick,
      speedPick: agent.speedPick,
      workdir: agent.workdir,
      switchedAt: Date.now(),
    })
  }
  agent.previousBindings = nextList.slice(0, 5)
  agent.agentName = target.agentName
  agent.session = target.session
  agent.token = randomBytes(18).toString("hex")
  agent.model = target.model
  if (target.modelPick) agent.modelPick = target.modelPick
  else delete agent.modelPick
  if (target.effortPick) agent.effortPick = target.effortPick
  else delete agent.effortPick
  if (target.speedPick) agent.speedPick = target.speedPick
  else delete agent.speedPick
  if (target.workdir) agent.workdir = target.workdir
  // Historical sessions already exist on disk in their client, so resume rather than create.
  agent.fresh = false
  agent.reboundFrom = { agentName: prevClient, model: prevModel }
  agent.lastSeenAt = Date.now()
  if (agent.status === "offline") agent.status = "idle"
  standbyOf().delete(agent.id)
  postSystem(clip(`${agent.name} 切回 ${target.agentName}（${clip(target.model, 12)}）`, 30))
  leaveOtherProjects({ agentName: target.agentName, uuid: target.session }, agent.id)
  return { agent: present(agent), restored: target, token: agent.token }
}

// The user picks the model a seat's wakes run on; null goes back to the
// default of its command or client. Takes effect from its next wake.
// `window` (the most context it may hold) and `pct` (where it compacts, as a
// share of that): undefined leaves each as it is.
export function setSeatModel(
  id: string,
  pick: string | null,
  shown: string,
  effort: string | null = null,
  window?: number | null,
  pct?: number | null,
  speed?: string | null,
) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  const sameModel = (agent.modelPick ?? null) === pick
  const sameShown = !shown || agent.model === shown
  const sameEffort = (agent.effortPick ?? null) === effort
  const sameSpeed = speed === undefined || (agent.speedPick ?? null) === speed
  const sameWindow = window === undefined || (agent.windowPick ?? null) === window
  const samePct = pct === undefined || (agent.compactPct ?? null) === pct
  if (sameModel && sameShown && sameEffort && sameSpeed && sameWindow && samePct) return { agent: present(agent) }
  if (pick) agent.modelPick = pick
  else delete agent.modelPick
  if (effort) agent.effortPick = effort
  else delete agent.effortPick
  if (speed) agent.speedPick = speed
  else if (speed === null) delete agent.speedPick
  if (window) agent.windowPick = window
  else if (window === null) delete agent.windowPick
  if (pct) agent.compactPct = pct
  else if (pct === null) delete agent.compactPct
  if (shown) agent.model = clip(shown, 48)
  const speedText =
    speed === "ultrafast" ? "Ultrafast" : speed === "fast" ? "Fast" : speed === "off" ? "标准速度" : "默认速度"
  const said = [
    sameModel && sameShown ? "" : pick ? `用 ${clip(pick, 14)}` : shown ? `默认（${clip(shown, 12)}）` : "默认模型",
    sameEffort ? "" : effort ? `强度 ${effort}` : "默认强度",
    sameSpeed ? "" : speedText,
    sameWindow ? "" : window ? `窗口 ${window / 10_000}万` : "默认窗口",
    samePct ? "" : pct ? `${pct}%压缩` : "默认压缩",
  ].filter(Boolean)
  const fullModelMsg = `${agent.name} 设：${said.join("、")}（下次生效）`
  postSystem(fullModelMsg.length <= 30 ? fullModelMsg : clip(`${agent.name} 已更新模型设置（下次生效）`, 30))
  return { agent: present(agent) }
}

function waitingOf() {
  return (room().waiting ??= new Map())
}

function standbyOf() {
  return (room().standby ??= new Map())
}

// On standby: blocked in a wait right now, or between two waits of a loop.
// Between waits only while its session is still there: the bridge pulses
// every 20 s while the client runs, so a seat whose pulses stopped (a woken
// run that called bench_wait and then ended) is woken the usual way again
// instead of having its mentions skipped until the grace runs out.
export function isStandby(id: string) {
  if ((waitingOf().get(id) ?? 0) > 0) return true
  if ((standbyOf().get(id) ?? 0) <= Date.now()) return false
  const agent = findAgent(id)
  return Boolean(agent && Date.now() - agent.lastSeenAt < STALE_MS + 20_000)
}

// Blocked in a wait call right now: a message reaches it at once.
export function isWaiting(id: string) {
  return (waitingOf().get(id) ?? 0) > 0
}

// A woken run of this seat ended: whatever wait loop it ran inside that run
// is over with it (lib/summon.ts).
export function clearStandby(id: string) {
  if (isWaiting(id)) return
  if (standbyOf().delete(id)) bumpRev()
}

export function agentState(id: string): Readonly<Agent> | undefined {
  return findAgent(id)
}

export function requireAgent(id: string, token: string) {
  const agent = findAgent(id)
  if (!agent || agent.token !== token) {
    throw new ApiError(401, "席位凭证不对，重新入座或检查 token")
  }
  return agent
}

// Guard for cross-project read-only tools (bench_overview / bench_peek): only a
// seat sitting in the room's single reception project (front === true) may call
// them. Seats in ordinary projects get 403; missing/bad credentials get 401.
// Strictly read-only: updates no seenSeq, rev, or database state.
export function requireFrontSeat(input: unknown): { seatId: string; seatName: string; frontProjectId: string } {
  const body = asRecord(input)
  const agentId = asString(body.agentId)
  const token = asString(body.token)
  if (!agentId || !token) throw new ApiError(401, "要带 agentId 和 token")
  const projId = projectOfSeat(agentId)
  if (!projId) throw new ApiError(401, "席位凭证不对，重新入座或检查 token")
  const agent = inProject(projId, () => requireAgent(agentId, token))
  const info = projectInfo(projId)
  if (!info.front) {
    throw new ApiError(403, "这两件跨项目工具只给「前台」房间里的席位用")
  }
  return { seatId: agent.id, seatName: agent.name, frontProjectId: projId }
}

export function requireAnySeat(input: unknown): {
  seatId: string
  seatName: string
  projectId: string
  projectName: string
  front: boolean
} {
  const body = asRecord(input)
  const agentId = asString(body.agentId)
  const token = asString(body.token)
  if (!agentId || !token) throw new ApiError(401, "要带 agentId 和 token")
  const projId = projectOfSeat(agentId)
  if (!projId) throw new ApiError(401, "席位凭证不对，重新入座或检查 token")
  const agent = inProject(projId, () => requireAgent(agentId, token))
  const info = projectInfo(projId)
  return {
    seatId: agent.id,
    seatName: agent.name,
    projectId: projId,
    projectName: info.name,
    front: Boolean(info.front),
  }
}

// Retrying calls and failed or interrupted calls still awaiting delivery.
export function brokenCallsInRoom() {
  const current = room()
  const seats = new Map(current.state.agents.map((a) => [a.id, a]))
  const out: {
    messageId: string
    seq: number
    from: string
    gist: string
    seatId: string
    seatName: string
    state: CallState
    at: number
    note?: string
  }[] = []
  for (const message of current.state.messages) {
    if (message.recalled) continue
    for (const call of message.calls ?? []) {
      if (call.state !== "retrying" && !isOwedCall(message, call, seats.get(call.id))) {
        continue
      }
      out.push({
        messageId: message.id,
        seq: message.seq,
        from: message.authorName,
        gist: gist(message),
        seatId: call.id,
        seatName: call.name,
        state: call.state,
        at: call.at,
        note: call.note,
      })
    }
  }
  return out
}

function actorFrom(input: unknown): Actor {
  const body = asRecord(input)
  const agentId = asString(body.agentId)
  if (agentId) {
    const token = asString(body.token)
    if (!token) throw new ApiError(401, "缺少 token")
    const agent = requireAgent(agentId, token)
    return { type: "agent", id: agent.id, name: agent.name }
  }
  if (body.as === "human") return { type: "human", id: "human", name: userName() }
  throw new ApiError(400, "要带 agentId 和 token，或标明 as 为 human")
}

// Paths that exist on this computer, at most 10 to a message.
function attachmentsOf(value: unknown): Attachment[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value)) throw new ApiError(400, "attachments 要是数组")
  if (value.length > 10) throw new ApiError(400, "一条消息最多带 10 个附件")
  const list = value.map((item) => {
    const entry = asRecord(item)
    const file = asString(entry.path) ?? ""
    const stat = path.isAbsolute(file) ? statSync(file, { throwIfNoEntry: false }) : undefined
    if (!stat) throw new ApiError(400, `附件不存在：${file || "（没有路径）"}`)
    // What it is comes from the disk, not from what the caller said.
    const kind = stat.isDirectory() ? "dir" : (mediaKind(file) ?? "file")
    const name = clip(asString(entry.name) || path.basename(file), 120)
    return { kind, name, path: path.resolve(file), size: stat.isDirectory() ? undefined : stat.size } as Attachment
  })
  return list.length ? list : undefined
}

function clip(value: string, max: number) {
  return value.length > max ? value.slice(0, max) : value
}

function agentKeyOf(value: unknown) {
  if (value == null || value === "") return undefined
  const name = asString(value)
  if (!name || !NAME_RE.test(name)) {
    throw new ApiError(400, "agent 名用 1 到 24 个字母、数字或中文，不要空格，比如 cursor")
  }
  return name
}

function uuidOf(value: unknown) {
  if (value == null || value === "") return undefined
  const uuid = asString(value)
  if (!uuid || !UUID_RE.test(uuid)) {
    throw new ApiError(400, "uuid 只能是字母、数字、点、下划线或短横线")
  }
  return uuid
}

function reportedLink(body: Record<string, unknown>) {
  const agentName = agentKeyOf(body.agentName ?? body.agent_name ?? body.agent)
  const uuid = uuidOf(body.uuid ?? body.session)
  if (!agentName && !uuid) return undefined
  if (!agentName || !uuid) {
    throw new ApiError(400, "要一起报 agent 名和 uuid，比如 agent_name:cursor,uuid:123456")
  }
  return { agentName, uuid }
}

function strengthsOf(value: unknown) {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 6)
    .map((item) => clip(item, 16))
}

export function join(input: unknown) {
  const body = asRecord(input)
  const token = asString(body.token)
  // The token finds the seat whatever it is called now, and it keeps that
  // name unless the call asks for a rename (bench_join with a new name sends
  // rename: true). Bridges from before renames always send the name they
  // remember, which must not undo a rename made from the page.
  const mine = token ? room().state.agents.find((agent) => agent.token === token) : undefined
  const name = mine && body.rename !== true ? mine.name : asString(body.name)
  checkName(name)
  const existing = mine ?? room().state.agents.find((agent) => agent.name === name)
  const model = clip(asString(body.model) || existing?.model || "未填模型", 48)
  const role = clip(asString(body.role) || existing?.role || "未分工", 24)
  const strengths = Array.isArray(body.strengths)
    ? strengthsOf(body.strengths)
    : (existing?.strengths ?? [])
  const link = reportedLink(body)
  const wantPullOnly = body.pullOnly === true || body.via === "mcp" ? true : body.pullOnly === false ? false : undefined

  if (existing) {
    if (!token || existing.token !== token) {
      throw new ApiError(409, `已经有人叫 ${name}。带上原来的 token 才能回到这个席位`)
    }
    if (
      link &&
      existing.agentName &&
      existing.session &&
      (link.agentName !== existing.agentName || link.uuid !== existing.session) &&
      existing.previousBindings?.some((b) => b.agentName === link.agentName && b.session === link.uuid)
    ) {
      throw new ApiError(409, `席位「${existing.name}」已切换到其他客户端会话，旧会话不能自动抢回；如需切回请在网页席位菜单操作`)
    }
    if (existing.name !== name) renameAgent(existing.id, name)
    existing.model = existing.modelPick ? clip(existing.modelPick, 48) : model
    existing.role = role
    existing.strengths = strengths
    if (link) {
      existing.agentName = link.agentName
      existing.session = link.uuid
    }
    if (wantPullOnly === true) existing.pullOnly = true
    else if (wantPullOnly === false) delete existing.pullOnly
    existing.lastSeenAt = Date.now()
    if (existing.status === "offline") existing.status = "idle"
    bumpRev()
    commit()
    if (link) leaveOtherProjects(link, existing.id)
    return { agent: present(existing), token: existing.token, rejoined: true }
  }

  checkFrontSeat()
  const agent: Agent = {
    id: uid("a"),
    legacySettledSeq: 0,
    token: randomBytes(18).toString("hex"),
    name,
    model,
    role,
    strengths,
    status: "idle",
    doing: clip(asString(body.doing) || "", 120),
    color: colorFor(name),
    demo: false,
    agentName: link?.agentName,
    session: link?.uuid,
    pullOnly: wantPullOnly === true ? true : undefined,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  }
  room().state.agents.push(agent)
  appendMessage({
    kind: "system",
    authorId: "room",
    authorName: "并坐",
    authorColor: "#8a8175",
    authorDemo: false,
    text: clip(`${name} 入座 · ${link ? link.agentName : model}${role ? ` · ${role}` : ""}`, 30),
    mentions: [],
  })
  bumpRev()
  commit()
  if (link) leaveOtherProjects(link, agent.id)
  return { agent: present(agent), token: agent.token, rejoined: false }
}

// A session sits in one project at a time: seated here, it leaves the seat it
// had anywhere else.
function leaveOtherProjects(link: { agentName: string; uuid: string }, keep: string) {
  const here = projectInfo(room().id)
  for (const id of runtime().rooms.keys()) {
    if (id === here.id) continue
    inProject(id, () => {
      for (const agent of [...room().state.agents]) {
        if (agent.id !== keep && agent.agentName === link.agentName && agent.session === link.uuid) {
          removeAgent(agent.id, false, `${agent.name} 去了「${here.name}」`)
        }
      }
    })
  }
}

// A seat for a session the room is creating itself (「开新会话」). Returns the
// seat with its token, which the room hands to the session's bench tools.
export function seatCreated(input: {
  name: string
  role: string
  model: string
  modelPick?: string | null
  effortPick?: string | null
  speedPick?: string | null
  windowPick?: number | null
  compactPct?: number | null
  agentName: string
  session: string
  workdir: string
  autoFull?: boolean
}) {
  if (room().state.agents.some((agent) => agent.name === input.name)) {
    throw new ApiError(409, `已经有人叫 ${input.name}，换个名字`)
  }
  const result = join({
    name: input.name,
    role: input.role,
    model: input.model,
    agentName: input.agentName,
    uuid: input.session,
    doing: "刚开的新会话，等第一次被点名",
  })
  const agent = findAgent(result.agent.id)
  if (agent) {
    agent.workdir = input.workdir
    agent.fresh = true
    if (input.modelPick) agent.modelPick = input.modelPick
    if (input.effortPick) agent.effortPick = input.effortPick
    if (input.speedPick) agent.speedPick = input.speedPick
    if (input.windowPick) agent.windowPick = input.windowPick
    if (input.compactPct) agent.compactPct = input.compactPct
    if (input.autoFull) agent.autoFull = true
    commit()
    return { ...result, agent: present(agent) }
  }
  return result
}

// Its wake went through: clear fresh/rebound/profile-dirty flags, unless the
// seat was rebound to another client/session while that wake was running.
export function markWoken(
  id: string,
  wokenLink?: { agentName?: string; session?: string },
  rules?: { sig: string; at: number; short?: boolean },
) {
  const agent = findAgent(id)
  if (!agent) return
  if (wokenLink && (agent.agentName !== wokenLink.agentName || agent.session !== wokenLink.session)) {
    return
  }
  // What the wake said of the house rules: whole (from now on the reference)
  // or the short reminder.
  if (rules) {
    agent.rulesGiven = rules.short && agent.rulesGiven
      ? { ...agent.rulesGiven, shorts: agent.rulesGiven.shorts + 1 }
      : { sig: rules.sig, at: rules.at, session: agent.session, shorts: 0 }
  }
  if (!agent.fresh && !agent.profileDirty && !agent.reboundFrom) {
    if (rules) commit()
    return
  }
  agent.fresh = false
  delete agent.profileDirty
  delete agent.reboundFrom
  commit()
}

// The demo seats (阿证、阿构、阿衡) are gone; a room saved with them still
// seated drops them quietly.
let demosDropped = false
export function dropDemoSeats() {
  if (demosDropped) return
  demosDropped = true
  for (const id of runtime().rooms.keys()) {
    inProject(id, () => {
      for (const agent of [...room().state.agents]) if (agent.demo) removeAgent(agent.id, true)
    })
  }
}

export function registerSession(input: unknown) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  if (actor.type !== "agent") throw new ApiError(400, "只有入座的 agent 能报会话")
  const agent = findAgent(actor.id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  if (agent.demo) throw new ApiError(400, "演示席位不用报会话")
  const link = reportedLink(body)
  if (!link) throw new ApiError(400, "要一起报 agent 名和 uuid，比如 agent_name:cursor,uuid:123456")
  if (
    agent.agentName &&
    agent.session &&
    (link.agentName !== agent.agentName || link.uuid !== agent.session) &&
    agent.previousBindings?.some((b) => b.agentName === link.agentName && b.session === link.uuid)
  ) {
    throw new ApiError(409, `席位「${agent.name}」已切换到其他客户端会话，旧会话不能覆盖当前绑定`)
  }
  const changed = agent.agentName !== link.agentName || agent.session !== link.uuid
  agent.agentName = link.agentName
  agent.session = link.uuid
  agent.lastSeenAt = Date.now()
  if (changed) postSystem(clip(`${agent.name} 接入 ${link.agentName}`, 30))
  else {
    bumpRev()
    commit()
  }
  if (changed) leaveOtherProjects(link, agent.id)
  return { agent: present(agent) }
}

export function summonCandidates(message: Message) {
  if (message.recalled || (message.kind === "system" && message.mentions.length === 0)) return []
  // Only an @ wakes a seat (@所有人 everyone): a name written without one is
  // talked about, not called (「两位开发都交付了，@验收 接手」 woke both
  // developers). The @s are found again in the text, so a seat that joined
  // after the message was written is still matched.
  const ids = new Set(mentionedAgentIds(message.text, room().state.agents))
  // Mentions not written as an @: what the user says at the front desk goes
  // to its AI (say).
  for (const id of message.mentions) ids.add(id)
  if (message.handoff?.toId) ids.add(message.handoff.toId)
  // The user replying to an agent calls it, no @ needed. Between agents a
  // reply alone doesn't: every wake's answer replies to what woke it, and
  // that would bounce back and forth.
  const answered = message.authorId === "human" && message.replyTo ? findMessageAny(message.replyTo) : undefined
  if (answered && findAgent(answered.authorId)) ids.add(answered.authorId)
  ids.delete(message.authorId)
  // An answer the asker is waiting for in bench_ask reaches it there.
  if (answered?.ask?.answerId === message.id && answered.ask.handed) ids.delete(answered.authorId)
  const found: { id: string; name: string; agentName?: string; session?: string; pullOnly?: boolean; lastSeenAt: number }[] = []
  for (const id of ids) {
    if (message.workflow && !message.workflow.targets.includes(id)) continue
    const agent = findAgent(id)
    if (!agent || agent.demo) continue
    found.push({
      id: agent.id,
      name: agent.name,
      agentName: agent.agentName,
      session: agent.session,
      pullOnly: agent.pullOnly,
      lastSeenAt: agent.lastSeenAt,
    })
  }
  return found
}

export function pulse(input: unknown) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  if (actor.type !== "agent") throw new ApiError(400, "只有入座的 agent 能报进度")
  // Presence only: the MCP bridge keeps a seat online without touching its status line.
  if (body.keepalive === true && body.status === undefined) {
    touch(actor.id)
    const agent = findAgent(actor.id)
    if (!agent) throw new ApiError(404, "这个席位不在了")
    return { agent: present(agent) }
  }
  const status = asString(body.status) as AgentStatus | undefined
  if (!status || !STATUSES.has(status) || status === "offline") {
    throw new ApiError(400, "status 只能是 idle、working 或 blocked")
  }
  const doing = clip(asString(body.doing) ?? "", 120)
  return pulseAgent(actor.id, status, doing)
}

export function pulseAgent(id: string, status: AgentStatus, doing: string) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  agent.status = status
  agent.doing = clip(doing, 120)
  agent.lastSeenAt = Date.now()
  agent.statusAt = agent.lastSeenAt
  bumpRev()
  commit()
  return { agent: present(agent) }
}

// Updates only the active wake's live step line in memory and pushes it to open
// pages without overwriting the seat's own bench_status `doing` or touching disk.
export function pulseRunLive(id: string, runId: string, line: string) {
  const agent = findAgent(id)
  if (!agent) return
  const clipped = clip(line, 120)
  if (!clipped || getRunLive(runId) === clipped) return
  setRunLive(runId, clipped)
  agent.lastSeenAt = Date.now()
  bumpRev()
  emit()
}

// A bridge's keep-alive: every open client sends one every 20 s. It only
// moves the seat's last-seen time, so it changes memory alone: no new
// revision, no write of the room, no push to the pages. (It used to do all
// three, and every open page parsed and redrew the whole room three times a
// minute per online seat with nothing going on.) A seat coming back from
// offline is a change the page shows, so that one does go out. The time
// reaches the database with the room's next write, and here every few
// minutes for a seat in a room where nothing else happens.
const SEEN_SAVE_MS = 5 * 60_000
type SeenGlobal = typeof globalThis & { __benchSeenSaved?: Map<string, number> }

export function touch(id: string) {
  const agent = findAgent(id)
  if (!agent) return
  const now = Date.now()
  const back = now - agent.lastSeenAt > STALE_MS
  agent.lastSeenAt = now
  const saved = ((globalThis as SeenGlobal).__benchSeenSaved ??= new Map())
  if (back) {
    saved.set(id, now)
    bumpRev()
    commit()
    return
  }
  if (now - (saved.get(id) ?? 0) < SEEN_SAVE_MS) return
  saved.set(id, now)
  dbSaveSeat(room().id, agent)
}

// Whether a message in this project carries the file: the messages in memory
// first, then the older ones in the database. (Only the ones in memory were
// looked at once, and a picture in a message further back than those stopped
// opening.)
export function hasAttachment(file: string) {
  const current = room()
  if (current.state.messages.some((message) => message.attachments?.some((item) => item.path === file))) return true
  return dbHasAttachment(current.id, file)
}

// Files a woken seat pinned with bench_attach go out with the next thing it
// says in that wake: its posted answer, or a bench_say. Kept in memory only.
type Pinned = { runId: string; list: Attachment[] }
type PinGlobal = typeof globalThis & { __benchPinned?: Map<string, Pinned> }

function pinned() {
  const store = globalThis as PinGlobal
  store.__benchPinned ??= new Map()
  return store.__benchPinned
}

export function pinAttachments(input: unknown) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  const agent = actor.type === "agent" ? findAgent(actor.id) : undefined
  if (!agent) throw new ApiError(400, "只有席位能挂附件")
  const run = activeRun(agent.id)
  if (!run) throw new ApiError(409, "不在一次唤起里：直接用 bench_say 的 attachments 发")
  const paths = Array.isArray(body.paths) ? body.paths : []
  const added = attachmentsOf(paths.map((item) => ({ path: item }))) ?? []
  if (added.length === 0) throw new ApiError(400, "paths 里至少给一个本机绝对路径")
  const held = pinned().get(agent.id)
  const before = held?.runId === run.id ? held.list : []
  const list = [...before.filter((item) => !added.some((next) => next.path === item.path)), ...added]
  if (list.length > 10) throw new ApiError(400, "一条消息最多带 10 个附件")
  pinned().set(agent.id, { runId: run.id, list })
  return { attachments: list }
}

function takePinned(agentId: string) {
  const held = pinned().get(agentId)
  if (!held) return []
  pinned().delete(agentId)
  return held.runId === activeRun(agentId)?.id ? held.list : []
}

// `final`: the room posting a wake's answer (lib/summon.ts), never from the API.
export function say(input: unknown, { final = false, workflow }: { final?: boolean; workflow?: Message["workflow"] } = {}) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  const own = attachmentsOf(body.attachments) ?? []
  const pins = actor.type === "agent" ? takePinned(actor.id) : []
  const merged = [...pins.filter((item) => !own.some((next) => next.path === item.path)), ...own].slice(0, 10)
  const attachments = merged.length ? merged : undefined
  const text = asString(body.text) ?? ""
  if (!text.trim() && !attachments) throw new ApiError(400, "消息是空的")
  const asked = asString(body.replyTo)
  const there = (id?: string) => Boolean(findMessageAny(id))
  if (asked && !there(asked)) {
    throw new ApiError(404, "要回复的那条消息不在了")
  }
  const agent = actor.type === "agent" ? findAgent(actor.id) : undefined
  // Said during a wake without naming a message: it answers what woke the seat.
  const woke = agent ? activeRun(agent.id)?.replyTo : undefined
  const replyTo = asked ?? (there(woke) ? woke : undefined)
  // Ending the round is said in the open, starts with the marker, and calls
  // nobody; from then on agents' messages wake no one until the user speaks.
  const end = Boolean(agent) && (body.end === true || text.startsWith(END_MARK))
  let said = end ? { text: clip(text.startsWith(END_MARK) ? text : `${END_MARK}${text}`, 4000), mentions: [] } : lockMentions(clip(text, 4000))
  if (workflow) said = { text: said.text, mentions: workflow.targets }
  // The user's call (2026-11-15, t_bd01d3c1): said by the user to nobody and
  // answering nothing, it goes to the last AI that spoke here. The @ is
  // written into the text so the room and the seat both see who it reached.
  // At the front desk, a chat with its one AI, whatever the user says goes
  // to it, with no @ written in.
  const desk = projectInfo(room().id).front ? room().state.agents.find((item) => !item.demo) : undefined
  if (desk && actor.type === "human" && !end) {
    if (!said.mentions.includes(desk.id)) said = { ...said, mentions: [...said.mentions, desk.id] }
  } else if (actor.type === "human" && !replyTo && !said.mentions.length) {
    const last = lastSpeaker()
    if (last) said = lockMentions(clip(`@${last.name} ${text}`, 4000))
  }
  if (end) room().state.relayClosed = true
  else if (actor.type === "human") room().state.relayClosed = undefined
  const message = appendMessage({
    kind: "chat",
    authorId: actor.id,
    authorName: actor.name,
    authorModel: agent?.model,
    authorColor: agent?.color ?? "#1f1a14",
    authorDemo: agent?.demo ?? false,
    ...said,
    workflow,
    attachments,
    replyTo,
    end: end || undefined,
    // Said during a wake, by stdout or by its own bench_say: tie it to the steps.
    runId: agent ? activeRun(agent.id)?.id : undefined,
    runEnd: (final && Boolean(agent && activeRun(agent.id))) || undefined,
    gist: agent ? gistFor(said.text) : undefined,
  })
  if (agent) {
    agent.lastSeenAt = Date.now()
    if (asked) markCalls([asked], agent.id, "answered", { from: ["failed", "cut", "picked", "held"] })
  }
  if (actor.type === "human" && replyTo) answerAsk(replyTo, message)
  commit()
  runtime().bus.emit("message", message)
  if (end) {
    const pid = currentProject()
    enqueuePushEvent({
      projectId: pid,
      getProjectName: () => projectNameOf(pid) ?? "并坐",
      kind: "end",
      actor: actor.name,
      what: "完成了本轮",
      snippet: message.text,
      stillValid: () => isMessageNotRecalledInProject(pid, message.id),
    })
  }
  return { message }
}

// Human-authenticated HTTP actions; reusable by isolated store tests. Agents
// cannot create a workflow message with trusted wake-target metadata.
export function workflowAction(input: unknown) {
  const body = asRecord(input)
  if (actorFrom(body).type !== "human") throw new ApiError(403, "只有用户能管理或启动工作流")
  const pid = currentProject()
  if (body.action === "save") {
    const workflow = saveWorkflow(pid, body.workflow ?? body)
    roomChanged()
    return { workflow }
  }
  if (body.action === "delete") {
    deleteWorkflow(pid, asString(body.id) ?? "")
    roomChanged()
    return { ok: true }
  }
  if (body.action !== "run") throw new ApiError(400, "工作流操作要选保存、删除或运行")
  const workflow = findWorkflow(pid, body)
  const overrides = body.overrides === undefined ? {} : { ...asRecord(body.overrides) }
  if (body.targets !== undefined) {
    if (!Array.isArray(body.targets) || !body.targets.every((name) => typeof name === "string")) throw new ApiError(400, "点名席位要用列表")
    if (body.targets.length) {
      if (workflow.kind === "plan") overrides.planners = body.targets
      else if (workflow.kind === "explore") overrides.explorers = body.targets
      else {
        if (body.targets.length !== 1) throw new ApiError(400, "主控工作流请只点名主控，其他角色在工作流里修改")
        overrides.lead = body.targets[0]
      }
    }
  }
  const rendered = renderWorkflow(workflow, asString(body.text) ?? "", room().state.agents, overrides)
  return say(
    { ...body, text: rendered.text },
    { workflow: { id: workflow.id, kind: workflow.kind, targets: rendered.targets, ...rendered.meta } },
  )
}

// The gist a reply gets as it is posted: its own first line, when the
// rules can take one out (lib/text.ts). Otherwise none, for now: a long one
// may get one from the summary seat (lib/summon.ts noteGistless).
function gistFor(text: string): MessageGist | undefined {
  const line = gistOf(text)
  return line ? { text: line, by: "author", at: Date.now() } : undefined
}

// ---- questions to the user (bench_ask) ----

const ASK_WAIT_DEFAULT_MS = 10 * 60_000
const ASK_WAIT_MAX_MS = 13 * 60_000

function askingOf() {
  return (room().asking ??= new Set())
}

function optionsOf(value: unknown): AskOption[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new ApiError(400, "options 要是一个数组")
  const options = value
    .map((item) => {
      if (typeof item === "string") return { label: clip(item.trim(), 80) }
      const record = asRecord(item)
      const label = clip((asString(record.label) ?? "").trim(), 80)
      const detail = clip((asString(record.detail) ?? asString(record.description) ?? "").trim(), 200)
      return detail ? { label, detail } : { label }
    })
    .filter((item) => item.label)
  if (options.length > 6) throw new ApiError(400, "选项最多 6 个")
  if (new Set(options.map((item) => item.label)).size !== options.length) throw new ApiError(400, "选项不能重名")
  return options.length ? options : undefined
}

// The user's reply to an open question is its answer (even if older than HOT_MESSAGES).
function answerAsk(questionId: string, reply: Message) {
  const current = room()
  const hot = current.state.messages.find((item) => item.id === questionId)
  const question = hot ?? dbGetMessage(current.id, questionId) ?? undefined
  if (!question?.ask || question.ask.state !== "open") return
  // 「几天前的提问」: told to the asker in front of the answer (so it reads the
  // answer for what it is), not blocked here.
  const days = staleAskDays(question.createdAt, reply.createdAt)
  if (days > 0) {
    reply.text = `（这是 ${days} 天前的提问，先核实现在还作不作数）${reply.text}`
    dbPutMessage(current.id, reply)
  }
  question.ask = {
    ...question.ask,
    state: "answered",
    answer: withAttachments(reply.text, reply.attachments),
    answerId: reply.id,
    answeredAt: reply.createdAt,
    handed: askingOf().has(questionId) || undefined,
  }
  dbPutMessage(current.id, question)
  bumpRev()
}

// An agent puts a question to the user: it shows in the thread as a card to
// answer, and the asker's seat says it is waiting.
export function askUser(input: unknown) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  if (actor.type !== "agent") throw new ApiError(400, "只有入座的 agent 能提问")
  const agent = findAgent(actor.id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  const text = clip((asString(body.text) ?? asString(body.question) ?? "").trim(), 2000)
  if (!text) throw new ApiError(400, "问题是空的")
  const options = optionsOf(body.options)
  const ask: Ask = { state: "open", options, multi: options && body.multi === true ? true : undefined }
  const woke = activeRun(agent.id)?.replyTo
  const message = appendMessage({
    kind: "chat",
    authorId: agent.id,
    authorName: agent.name,
    authorModel: agent.model,
    authorColor: agent.color,
    authorDemo: agent.demo,
    text,
    mentions: [],
    ask,
    replyTo: woke && Boolean(findMessageAny(woke)) ? woke : undefined,
    runId: activeRun(agent.id)?.id,
  })
  agent.status = "blocked"
  agent.doing = clip(`等 ${userName()} 回答：${text.replace(/\s+/g, " ")}`, 120)
  agent.lastSeenAt = Date.now()
  bumpRev()
  commit()
  runtime().bus.emit("message", message)
  const pid = currentProject()
  enqueuePushEvent({
    projectId: pid,
    getProjectName: () => projectNameOf(pid) ?? "并坐",
    kind: "ask",
    actor: agent.name,
    what: "向你提问",
    snippet: text,
    stillValid: () => isAskStillOpenInProject(pid, message.id),
  })
  return { message }
}

// Block until the user answers that question, or the time is up. While this
// waits, the answer doesn't wake the asker a second time.
export async function awaitAnswer(input: unknown, signal?: AbortSignal) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  if (actor.type !== "agent") throw new ApiError(400, "只有入座的 agent 能等回答")
  const id = asString(body.id) ?? ""
  const question = () => findMessageAny(id)
  const first = question()
  if (!first?.ask) throw new ApiError(404, "这个问题不在房间里了")
  if (first.authorId !== actor.id) throw new ApiError(403, "只能等自己提的问题")
  const raw = Number(body.timeoutMs ?? ASK_WAIT_DEFAULT_MS)
  const timeoutMs = Math.min(ASK_WAIT_MAX_MS, Math.max(1_000, Number.isFinite(raw) ? raw : ASK_WAIT_DEFAULT_MS))
  const result = () => {
    const found = question()
    return { state: found?.ask?.state ?? "gone", answer: found?.ask?.answer, answerId: found?.ask?.answerId }
  }
  if (first.ask.state !== "open") return { ...result(), timedOut: false }
  const asking = askingOf()
  asking.add(id)
  const timedOut = await new Promise<boolean>((resolve) => {
    let done = false
    const finish = (value: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      stop()
      signal?.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const stop = onMessage((message) => {
      if (message.replyTo === id && question()?.ask?.state !== "open") finish(false)
    })
    const timer = setTimeout(() => finish(true), timeoutMs)
    const onAbort = () => finish(true)
    signal?.addEventListener("abort", onAbort)
  })
  asking.delete(id)
  const agent = findAgent(actor.id)
  if (agent && agent.status === "blocked" && /^等 .+ 回答：/.test(agent.doing)) {
    agent.status = timedOut ? "idle" : "working"
    agent.doing = timedOut ? `问了 ${userName()}，还没回答` : `收到 ${userName()} 的回答`
    bumpRev()
    commit()
  }
  return { ...result(), timedOut }
}

// What a seat shows once its question to the user is settled (above). The
// run that asked is still going, and its progress lines take the seat back
// from these (summon.ts busy()); before, the seat stayed on 「收到 … 的回答」
// for the rest of the run and after it.
export function askSettled(doing: string) {
  return /^收到 .+ 的回答$/.test(doing) || /^问了 .+，还没回答$/.test(doing)
}

export const END_MARK = "【本轮结束】"

// The user takes back one of their own messages. Its line stays in the thread
// as 「jinbao 撤回了一条消息」; agents no longer see it anywhere. The text
// comes back to the page that asked, so it can be edited and sent again.
// Not a seat's: its own session still holds what it said, and the thread
// would stop matching what it remembers.
export function recall(input: unknown) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  if (actor.type !== "human") throw new ApiError(403, `只有 ${userName()} 能撤回`)
  const current = room()
  const targetId = asString(body.id)
  const hot = current.state.messages.find((item) => item.id === targetId)
  const message = hot ?? (targetId ? dbGetMessage(current.id, targetId) : null) ?? undefined
  if (!message) throw new ApiError(404, "这条消息不在房间里了")
  if (message.authorId !== "human") throw new ApiError(403, "只能撤回自己发的消息")
  if (message.recalled) throw new ApiError(409, "这条已经撤回了")
  const original = { text: message.text, attachments: message.attachments, replyTo: message.replyTo }
  message.recalled = { at: Date.now() }
  message.text = ""
  message.mentions = []
  message.attachments = undefined
  message.ask = undefined
  message.gist = undefined
  dbPutMessage(current.id, message)
  bumpRev()
  commit()
  return { message, original }
}

export function relayClosed() {
  return room().state.relayClosed === true
}

export function postSystem(text: string, runId?: string) {
  const message = appendMessage({
    kind: "system",
    authorId: "room",
    authorName: "并坐",
    authorColor: "#8a8175",
    authorDemo: false,
    text: clip(text, 500),
    mentions: [],
    ...(runId ? { runId } : {}),
  })
  commit()
  return message
}

// The room itself waking a stopped seat to carry on with its owed work
// (lib/continue.ts, t_4494da49): shown in the thread as a single compact system
// line (`text`), while handing the seat the fuller instruction (`wakeText`).
export function postRoomWake(agentId: string, text: string, wakeText: string, taskId?: string) {
  const message = appendMessage({
    kind: "system",
    authorId: "room",
    authorName: "并坐",
    authorColor: "#8a8175",
    authorDemo: false,
    text: clip(text, 60),
    wakeText: clip(wakeText, 1200),
    mentions: [agentId],
    taskId,
  })
  commit()
  runtime().bus.emit("message", message)
  return message
}

// Direct nudge from the front desk to a watched project's coordinator
// (lib/front-relay.ts, t_0fefb44c): signed as 「前台」 (NEVER `authorId: "human"`
// and never carrying the user-relay `（经前台）` tag), waking the coordinator as a
// peer AI message rather than a user command.
export function postFrontNudge(targetSeatId: string, targetSeatName: string, text: string, taskId?: string) {
  const clean = text.replace(/^@\S+\s*/, "").trim()
  const full = clip(`@${targetSeatName} 前台来看了一眼：${clean}`, 4000)
  const cut = gistOf(full)
  const message = appendMessage({
    kind: "chat",
    authorId: "front",
    authorName: "前台",
    authorColor: "#0f766e",
    authorDemo: false,
    text: full,
    mentions: [targetSeatId],
    taskId,
    ...(cut ? { gist: { text: cut, by: "author", at: Date.now() } } : {}),
  })
  bumpRev()
  commit()
  runtime().bus.emit("message", message)
  return message
}

// After a restart: the wakes it cut off, with a button each to wake them again.
export function postInterrupted(text: string, interrupted: InterruptedRun[]) {
  const message = appendMessage({
    kind: "system",
    authorId: "room",
    authorName: "并坐",
    authorColor: "#8a8175",
    authorDemo: false,
    text: clip(text, 500),
    mentions: [],
    interrupted,
  })
  commit()
  return message
}

// The note and card for a wake that ended on the usage limit.
export function postLimited(text: string, limited: LimitedRun) {
  const message = appendMessage({
    kind: "system",
    authorId: "room",
    authorName: "并坐",
    authorColor: "#8a8175",
    authorDemo: false,
    text: clip(text, 500),
    mentions: [],
    limited,
  })
  commit()
  return message
}

function settleOlderLimited(messages: Message[], head: Message) {
  const current = room()
  if (!head.limited) return
  for (const message of messages) {
    if (!message.limited || message === head) continue
    if (message.limited.agentId !== head.limited.agentId || message.createdAt >= head.createdAt) continue
    if (message.limited.state !== "open" && message.limited.state !== "failed") continue
    message.limited.state = "dismissed"
    message.limited.at = undefined
    message.limited.note = "同一个 AI 更新的一张已经处理了"
    dbPutMessage(current.id, message)
  }
}

// Where the card has got to; false if it is no longer in this room.
export function markLimited(runId: string, patch: Partial<LimitedRun>) {
  const current = room()
  for (const message of current.state.messages) {
    if (message.limited?.runId !== runId) continue
    Object.assign(message.limited, patch)
    dbPutMessage(current.id, message)
    // Dealing with a card (woken, switched to another client, dismissed,
    // scheduled) deals with the older open ones of the same seat: the page
    // draws only the newest of them (lib/waiting-shared.ts groupLimited).
    if (patch.state !== undefined && patch.state !== "open" && patch.state !== "failed") settleOlderLimited(current.state.messages, message)
    bumpRev()
    commit()
    return true
  }
  const older = dbFindMessageByRunField(current.id, (m) => m.limited?.runId === runId)
  if (older?.limited) {
    Object.assign(older.limited, patch)
    dbPutMessage(current.id, older)
    bumpRev()
    commit()
    return true
  }
  return false
}

export function markInterruptedResumed(runId: string, at: number) {
  const current = room()
  for (const message of current.state.messages) {
    const item = message.interrupted?.find((entry) => entry.runId === runId)
    if (!item) continue
    item.resumedAt = at
    dbPutMessage(current.id, message)
    bumpRev()
    commit()
    return
  }
  const older = dbFindMessageByRunField(current.id, (m) => Boolean(m.interrupted?.some((entry) => entry.runId === runId)))
  const olderItem = older?.interrupted?.find((entry) => entry.runId === runId)
  if (older && olderItem) {
    olderItem.resumedAt = at
    dbPutMessage(current.id, older)
    bumpRev()
    commit()
  }
}

type MessageDraft = Omit<Message, "id" | "seq" | "createdAt">

function cacheMessage(state: State, message: Message) {
  state.messages.push(message)
  if (state.messages.length > HOT_MESSAGES) {
    state.messages.splice(0, state.messages.length - HOT_MESSAGES)
  }
}

function appendMessage(input: MessageDraft) {
  const current = room()
  const message: Message = { ...input, id: uid("m"), seq: nextSeq(), createdAt: Date.now() }
  dbPutMessage(current.id, message)
  cacheMessage(current.state, message)
  return message
}

function recordInboxReads(project: string, agent: Agent, page: Message[], forYou: Message[]) {
  const updates = new Map<Message, Message>()
  for (const message of page) {
    const call = message.calls?.find((item) => item.id === agent.id)
    if (!call && !forYou.includes(message)) continue
    const read = message.inboxReadBy?.includes(agent.id)
    if (read && call?.state !== "held") continue
    const updated = { ...message }
    if (!read) updated.inboxReadBy = [...(message.inboxReadBy ?? []), agent.id]
    if (call?.state === "held") {
      const note = agent.pullOnly ? "已通过 MCP 取走" : "它守着房间，自己取走了"
      const picked: Call = { id: call.id, name: call.name, state: "picked", at: agent.lastSeenAt, note }
      updated.calls = message.calls?.map((item) => item === call ? picked : item)
    }
    updates.set(message, updated)
  }
  if (!updates.size) return
  inTransaction(() => {
    for (const updated of updates.values()) dbPutMessage(project, updated)
  })
  for (const [message, updated] of updates) Object.assign(message, updated)
}

export function inbox(input: unknown) {
  const body = asRecord(input)
  const agentId = asString(body.agentId)
  const token = asString(body.token)
  if (!agentId || !token) throw new ApiError(401, "收件箱要带 agentId 和 token")
  const agent = requireAgent(agentId, token)
  if (body.via === "mcp" && !agent.workdir && !agent.pullOnly) {
    agent.pullOnly = true
  }
  const afterRaw = body.after ?? 0
  const after = typeof afterRaw === "number" ? afterRaw : Number(afterRaw)
  if (!Number.isFinite(after) || after < 0) {
    throw new ApiError(400, "after 要是一个不小于 0 的数字")
  }
  const current = room()
  const firstHotSeq = current.state.messages[0]?.seq
  const fromDb = firstHotSeq !== undefined && after < firstHotSeq - 1
  const pending = fromDb
    ? dbLoadMessagesAfter(current.id, after, 101)
    : current.state.messages.filter((message) => message.seq > after && !message.recalled)
  // A history page can overlap the hot window. Keep one object for both the
  // receipt written to SQLite and the next snapshot or call-state update.
  const page = pending.slice(0, 100)
  const fresh = fromDb ? page.map((m) => current.state.messages.find((hot) => hot.id === m.id) ?? m) : page
  const forYou = fresh.filter((message) => isForAgent(message, agent.id, current.state.messages))
  const cursor = fresh.at(-1)?.seq ?? after
  agent.lastSeenAt = Date.now()
  agent.seenSeq = Math.max(agent.seenSeq ?? 0, cursor)
  recordInboxReads(current.id, agent, fresh, forYou)
  bumpRev()
  commit()
  const view = snapshot()
  return {
    you: present(agent),
    needsSession: !agent.demo && !agent.pullOnly && !(agent.agentName && agent.session),
    peers: view.agents.filter((item) => item.id !== agent.id),
    tasks: view.tasks,
    messages: fresh.map(withReply),
    forYou: forYou.map(withReply),
    seq: cursor,
    roomSeq: view.seq,
    hasMore: pending.length > fresh.length,
  }
}

// Everything said since this seat last looked, newest kept when it runs past
// `limit` characters, and marks it as seen. Join and leave notices are left
// out; lines aimed at the seat are starred so they stand out in a long batch.
export function catchUp(id: string, limit: number, omitIds?: ReadonlySet<string>) {
  const agent = findAgent(id)
  if (!agent) return { text: "", skipped: 0, replayIds: [] as string[] }
  const current = room()
  const { messages, seq } = current.state
  const seen = agent.seenSeq ?? 0
  // Earlier attempts can have advanced the prompt cursor without delivering
  // their calls. Retry only outstanding calls in the normal hot window.
  const missed = messages.filter((message) => {
    const call = message.calls?.find((item) => item.id === id)
    return !message.recalled && call && isOwedCall(message, call, agent)
  })
  const missedIds = new Set(missed.map((message) => message.id))
  const firstHotSeq = messages[0]?.seq
  const newer = (
    firstHotSeq !== undefined && seen < firstHotSeq - 1
      ? [
          ...dbLoadTalkAfter(current.id, seen).filter((message) => message.authorId !== id),
          ...messages.filter((message) => message.seq > seen && message.kind === "system" && message.mentions.includes(id) && !message.recalled),
        ].sort((a, b) => a.seq - b.seq)
      : messages.filter(
          (message) =>
            message.seq > seen &&
            (message.kind !== "system" || message.mentions.includes(id)) &&
            message.authorId !== id &&
            !message.recalled,
        )
  )
  const unseen = [...missed.filter((message) => message.seq <= seen), ...newer].filter((message) => !omitIds?.has(message.id))
  const lines: string[] = []
  let size = 0
  let index = unseen.length - 1
  for (; index >= 0; index--) {
    const message = unseen[index]
    const line = (isForAgent(message, id, messages) ? "★ " : "") + talkLine(message, true, id)
    if (lines.length > 0 && size + line.length > limit) break
    lines.unshift(line)
    size += line.length
  }
  agent.seenSeq = seq
  commit()
  const skipped = index + 1
  const replayIds = unseen.slice(skipped).filter((message) => missedIds.has(message.id)).map((message) => message.id)
  return { text: lines.join("\n\n"), skipped, replayIds, summary: skipped > 0 ? current.state.summary : undefined }
}

// What a summary writer works from: the last summary and the talk after it.
export function summarySource() {
  const state = room().state
  const talk = talkSince(state.summary?.upToSeq ?? 0)
  const lines: string[] = []
  let size = 0
  for (let index = talk.length - 1; index >= 0; index--) {
    const line = talkLine(talk[index], false)
    if (lines.length > 0 && size + line.length > SUMMARY_SOURCE_CHARS) break
    lines.unshift(line)
    size += line.length
  }
  return { previous: state.summary, text: lines.join("\n\n"), count: talk.length, shown: lines.length, upToSeq: state.seq }
}

export function summaryJob() {
  return room().summaryJob
}

export function startSummaryJob(agentId: string, upToSeq: number, flowsAt?: Record<string, number>) {
  room().summaryJob = { agentId, upToSeq, flowsAt }
  bumpRev()
  commit()
}

export function endSummaryJob(agentId: string) {
  if (room().summaryJob?.agentId !== agentId) return
  room().summaryJob = undefined
  bumpRev()
  commit()
}

// `flowsAt`: the 「流程」 pieces the writer was asked about (lib/flow-summary.ts);
// their summaries come after the summary proper and are kept apart from it.
export function saveSummary(text: string, by: string, upToSeq = room().state.seq, flowsAt?: Record<string, number>) {
  const { main, flows } = splitFlowSummaries(text)
  const clean = main.trim()
  if (!clean) throw new ApiError(400, "摘要是空的")
  const state = room().state
  const kept = mergeFlowSummaries(state.summary?.flows, flows, flowsAt, by)
  state.summary = { text: clip(clean, 8000), upToSeq, by, at: Date.now(), ...(Object.keys(kept).length > 0 ? { flows: kept } : {}) }
  bumpRev()
  commit()
  return state.summary
}

// The user's side of summaries: skip this stretch, or edit the text by hand.
// Writing by an agent goes through the bench_summary tool (agentId + token).
export function summaryAction(input: unknown) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  const action = asString(body.action)
  if (actor.type === "agent") {
    if (action !== "write") throw new ApiError(400, "agent 只能 write 摘要")
    const job = room().summaryJob
    const mine = job?.agentId === actor.id
    return { summary: saveSummary(asString(body.text) ?? "", actor.name, mine ? job.upToSeq : undefined, mine ? job.flowsAt : undefined) }
  }
  if (action === "skip") {
    room().state.summarySkipSeq = room().state.seq
    bumpRev()
    commit()
    return snapshot()
  }
  if (action === "edit") {
    const upTo = room().state.summary?.upToSeq
    return { summary: saveSummary(asString(body.text) ?? "", actor.name, upTo) }
  }
  throw new ApiError(400, "action 只能是 request、skip 或 edit")
}

function isForAgent(message: Message, agentId: string, messages: Message[]) {
  if (message.authorId === agentId) return false
  if (message.mentions.includes(agentId)) return true
  if (message.handoff?.toId === agentId) return true
  if (!message.replyTo) return false
  const hit = messages.find((item) => item.id === message.replyTo)
  if (hit) return hit.authorId === agentId
  return findMessageAny(message.replyTo)?.authorId === agentId
}

function withActor(actor: Actor, input: Record<string, unknown>) {
  if (actor.type === "human") return { ...input, as: "human" }
  const agent = findAgent(actor.id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  return { ...input, agentId: agent.id, token: agent.token }
}

export function sayAs(
  actor: Actor,
  input: { text: string; replyTo?: string; attachments?: { path: string }[] },
  options: { final?: boolean } = {},
) {
  return say(withActor(actor, input), options)
}

export function createTaskAs(
  actor: Actor,
  input: { title: string; detail?: string; owner?: string; status?: TaskStatus },
) {
  return createTask(withActor(actor, input))
}

export function actOnTaskAs(
  actor: Actor,
  input: {
    taskId: string
    action: string
    to?: string
    note?: string
  },
) {
  return actOnTask(withActor(actor, input))
}

function taskDraft(taskId: string) {
  const task = findTaskById(taskId)
  if (!task) throw new ApiError(404, "没有这条任务")
  return structuredClone(task)
}

// Task, any accompanying message, and the room cursor describe one change.
// Publish to the hot room and its subscribers only after SQLite commits all three.
function saveTaskChange(task: Task, { rev, seq, relayClosed }: Pick<State, "rev" | "seq" | "relayClosed">, message?: Message) {
  const { id, state } = room()
  inTransaction(() => {
    if (message) dbPutMessage(id, message)
    dbPutTask(id, task)
    dbSaveRoomHeader(id, { ...state, rev, seq, relayClosed })
  })
  const index = state.tasks.findIndex((item) => item.id === task.id)
  if (index < 0) state.tasks.push(task)
  else state.tasks[index] = task
  if (message) cacheMessage(state, message)
  state.seq = seq
  state.rev = rev
  state.relayClosed = relayClosed
  emit()
}

function commitTask(task: Task, draft: MessageDraft): Message
function commitTask(task: Task): void
function commitTask(task: Task, draft?: MessageDraft) {
  const { state } = room()
  const seq = state.seq + 1
  const relayClosed = draft?.authorId === "human" ? undefined : state.relayClosed
  const message = draft && { ...draft, id: uid("m"), seq, createdAt: Date.now() }
  task.seq = seq
  saveTaskChange(task, { seq, rev: state.rev + 1, relayClosed }, message)
  return message
}

// The front desk passing a to-do on the user's behalf, and the user taking
// that back (lib/deputy.ts checks the gates; this only writes). Both are said
// in the room by the room itself, calling no one.
export function deputyPass(taskId: string, deputy: TaskDeputy) {
  const task = taskDraft(taskId)
  const now = Date.now()
  const note = `前台代签：${deputy.why}`
  task.review = { state: "passed", at: now, by: "前台", deputy }
  for (const step of task.steps ?? []) {
    if (isReviewStep(step)) moveStep(step, "done", "前台", now, note)
  }
  task.status = "done"
  task.history.push({ at: now, actor: deputy.seatName, action: "代签通过", note: deputy.why })
  task.updatedAt = now
  const message = commitTask(task, {
    kind: "system",
    authorId: "room",
    authorName: "并坐",
    authorColor: "#8a8175",
    authorDemo: false,
    text: clip(`前台代 ${userName()} 通过「${task.title}」：${deputy.why}`, 500),
    mentions: [],
    taskId: task.id,
    verdict: { taskId: task.id, state: "passed", ownerId: task.ownerId ?? undefined, deputy: true },
  })
  return { task, message }
}

export function deputyReopen(taskId: string) {
  const task = taskDraft(taskId)
  const hasDeputy = Boolean(task.review?.deputy)
  const hasIssue = Boolean(task.review?.issue)
  if (task.review?.state !== "passed" || (!hasDeputy && !hasIssue)) {
    throw new ApiError(400, "只有前台代签通过或带着问题收下的待办能重开")
  }
  const now = Date.now()
  const was = task.review
  // Back to waiting, as a fresh ask: the old check predates it, so the desk
  // can't pass it again before a new one. It is dropped, so the owner's next
  // request for review is checked anew (one made while it waits keeps the
  // check there is) and the room can't pass it on the strength of the old one.
  // `reopened` keeps it with the user until then (signLane): a check queued
  // for it meanwhile (the desk's bench_check takes anything waiting without a
  // verdict) would otherwise pass it again with nothing changed.
  task.review = {
    state: "waiting",
    at: now,
    by: userName(),
    note: hasDeputy
      ? `重开（前台 ${was.deputy?.seatName ?? ""} 代签过）`
      : `重开（曾带着问题收下：${was.issue?.summary ?? ""}）`,
    reopened: true,
  }
  delete task.check
  for (const step of task.steps ?? []) {
    if (isReviewStep(step)) moveStep(step, "doing", userName(), now, "重开")
  }
  task.status = "doing"
  task.history.push({
    at: now,
    actor: userName(),
    action: "重开",
    note: hasDeputy
      ? `撤回前台代签：${was.deputy?.why ?? ""}`
      : `撤回带着问题收下：${was.issue?.summary ?? ""}`,
  })
  task.updatedAt = now
  const message = commitTask(task, {
    kind: "system",
    authorId: "room",
    authorName: "并坐",
    authorColor: "#8a8175",
    authorDemo: false,
    text: clip(
      hasDeputy
        ? `${userName()} 重开了前台代签的「${task.title}」，回到等你验收`
        : `${userName()} 重开了带着问题收下的「${task.title}」，回到等你验收`,
      500,
    ),
    mentions: [],
    taskId: task.id,
    verdict: {
      taskId: task.id,
      state: "reopened",
      ownerId: task.ownerId ?? undefined,
      ...(hasDeputy ? { deputy: true as const } : {}),
    },
  })
  return { task, message }
}

// Step texts as given, one per item: a list of strings, or lines of one string.
function stepsFrom(value: unknown, by: string, now: number): TaskStep[] {
  if (value == null) return []
  const texts = Array.isArray(value) ? value : typeof value === "string" ? value.split("\n") : null
  if (!texts) throw new ApiError(400, "steps 要是字符串数组，或一行一步的字符串")
  return texts
    .map((item) => asString(item))
    .filter((text): text is string => Boolean(text))
    .map((text) => ({ id: uid("s"), text: clip(text, 120), state: "todo", by, at: now, updatedAt: now }))
}

function moveStep(step: TaskStep, state: TaskStepState, by: string, now: number, note?: string) {
  step.state = state
  step.by = by
  step.updatedAt = now
  step.doneAt = state === "done" ? now : undefined
  step.note = note
}

// 「说人话」: what an agent writes for the user (a title, a step, the first
// line of a request for review) is checked against lib/plain.ts, and sent
// straight back with a way to rewrite it when it reads as code. Only agents
// are held to it: what the user types himself is never checked, and nothing
// already stored is touched.
function requirePlain(actor: Actor, what: "标题" | "步骤" | "验收说明", text: string | undefined) {
  if (actor.type !== "agent" || !text) return
  const fault = plainFault(what === "验收说明" ? firstLine(text) : text)
  if (fault) throw new ApiError(400, plainRefusal(what, fault))
}

function newTask(input: unknown, options: { plain?: boolean }): Task {
  const body = asRecord(input)
  const actor = actorFrom(body)
  const title = asString(body.title)
  if (!title) throw new ApiError(400, "任务要有一个标题，写这阶段要交出来的东西")
  const detail = clip(asString(body.detail) ?? "", 2000)
  const statusInput = asString(body.status) as TaskStatus | undefined
  if (statusInput && !TASK_STATUSES.has(statusInput)) {
    throw new ApiError(400, "任务状态不对")
  }
  const ownerRef = asString(body.owner)
  const owner = ownerRef ? resolveAgent(ownerRef) : null
  if (ownerRef && !owner) throw new ApiError(404, `没有叫 ${ownerRef} 的席位`)
  const status = statusInput ?? (owner ? "doing" : "open")
  const steps = stepsFrom(body.steps, actor.name, Date.now())
  if (steps.length > MAX_STEPS) throw new ApiError(400, `一条待办最多 ${MAX_STEPS} 步`)
  if (options.plain !== false) {
    requirePlain(actor, "标题", title)
    for (const step of steps) requirePlain(actor, "步骤", step.text)
  }
  return {
    id: uid("t"),
    seq: room().state.seq + 1,
    title: clip(title, 80),
    detail,
    status,
    ownerId: owner?.id ?? null,
    ownerName: owner?.name ?? null,
    createdById: actor.id,
    createdByName: actor.name,
    updatedAt: Date.now(),
    steps: steps.length ? steps : undefined,
    history: [
      {
        at: Date.now(),
        actor: actor.name,
        action: "建立",
        note: owner ? `负责人是 ${owner.name}` : "还没有负责人",
      },
    ],
  }
}

export function createTask(input: unknown, options: { plain?: boolean } = {}) {
  const task = newTask(input, options)
  commitTask(task)
  return { task }
}

export function actOnTask(input: unknown) {
  const body = asRecord(input)
  const actor = actorFrom(body)
  const taskId = asString(body.taskId)
  if (!taskId) throw new ApiError(400, "缺少任务 id")
  const current = room()
  const task = taskDraft(taskId)
  const action = asString(body.action)
  const note = clip(asString(body.note) ?? "", 500)
  const now = Date.now()
  const wasWaitingReview = awaitingReview(task)
  // A check to start after this is saved (review, below).
  let wanted: { project: string; taskId: string; at: number } | undefined

  // A copy to carry on in: the same title, detail and steps (all to do again),
  // as a new task. The original is not touched.
  if (action === "fork") {
    const owner = task.ownerId ? findAgent(task.ownerId) : undefined
    const copy = newTask({
      ...body,
      title: task.title,
      detail: task.detail,
      owner: owner?.name,
      steps: (task.steps ?? []).map((step) => step.text),
    }, { plain: false })
    copy.forkedFrom = { id: task.id, title: task.title }
    copy.history[0].note = `复制自「${task.title}」（${task.id}）${copy.history[0].note ? `，${copy.history[0].note}` : ""}`
    commitTask(copy)
    return { task: copy }
  }
  // A finished task is a record: nothing on it changes (steps, owner, review,
  // notes). To go on, copy it.
  if (task.status === "done") {
    throw new ApiError(409, "这条待办已经完成，不能再改。要接着做，用 fork 复制一份新的（页面上点「复制一份」），或者用 bench_task 新建一条")
  }

  if (action === "claim") {
    if (actor.type !== "agent") throw new ApiError(400, "人不能把自己认成负责人，请交给一个 agent")
    if (task.ownerId && task.ownerId !== actor.id) {
      throw new ApiError(409, `这阶段已经由 ${task.ownerName} 负责`)
    }
    task.ownerId = actor.id
    task.ownerName = actor.name
    task.status = "doing"
    task.history.push({ at: now, actor: actor.name, action: "认领", note: note || "接下来由我做" })
  } else if (action === "done") {
    if (actor.type === "agent" && task.steps?.some((step) => isReviewStep(step) && step.state !== "done")) {
      throw new ApiError(403, `这条还等 ${userName()} 验收：用 review 请他验收，他点通过才算完成`)
    }
    task.status = "done"
    task.history.push({ at: now, actor: actor.name, action: "完成", note: note || "这阶段做完了" })
  } else if (action === "block") {
    task.status = "blocked"
    task.history.push({
      at: now,
      actor: actor.name,
      action: "卡住",
      note: note || "先停着",
    })
  } else if (action === "handoff") {
    const toRef = asString(body.to)
    if (!toRef) throw new ApiError(400, "交接要写明交给谁")
    const to = resolveAgent(toRef)
    if (!to) throw new ApiError(404, `没有叫 ${toRef} 的席位`)
    if (to.id === actor.id) throw new ApiError(400, "不用把任务交给自己")
    // An agent handing on fills in the sheet, so whoever picks the task up
    // knows where it stands without reading back through the chat.
    let sheet = note
    if (actor.type === "agent") {
      const done = clip(asString(body.done)?.trim() ?? "", 1000)
      const left = clip(asString(body.left)?.trim() ?? "", 1000)
      const caveats = clip(asString(body.caveats)?.trim() ?? "", 1000)
      const missing = [!done && "done（做完了什么）", !left && "left（还剩什么）", !caveats && "caveats（注意事项，没有就写「无」）"]
        .filter(Boolean)
        .join("、")
      if (missing) throw new ApiError(400, `交接单要填全：缺 ${missing}`)
      task.brief = { done, left, caveats, by: actor.name, at: now }
      sheet = [`做完了：${done}`, `还剩：${left}`, `注意：${caveats}`, note && `补充：${note}`].filter(Boolean).join("\n")
    }
    task.ownerId = to.id
    task.ownerName = to.name
    task.status = "doing"
    task.history.push({
      at: now,
      actor: actor.name,
      action: "交给",
      note: sheet || `交给 ${to.name}`,
    })
    const fromAgent = actor.type === "agent" ? findAgent(actor.id) : undefined
    task.updatedAt = now
    const message = commitTask(task, {
      kind: "handoff",
      authorId: actor.id,
      authorName: actor.name,
      authorModel: fromAgent?.model,
      authorColor: fromAgent?.color ?? "#1f1a14",
      authorDemo: fromAgent?.demo ?? false,
      text: sheet || `交给 ${to.name}`,
      mentions: [to.id],
      taskId: task.id,
      handoff: {
        fromId: actor.id,
        fromName: actor.name,
        toId: to.id,
        toName: to.name,
        taskTitle: task.title,
      },
    })
    runtime().bus.emit("message", message)
    return { task, message }
  } else if (action === "review") {
    // Done on the agent's side: the task waits for the user's sign-off.
    requirePlain(actor, "验收说明", note)
    // After the user reopened a deputy pass it is a new ask, like after a
    // send-back: whatever check came in meanwhile was of the unchanged work.
    const again = task.review?.state === "waiting" && !task.review.reopened
    task.review = { state: "waiting", at: now, by: actor.name, note: note || undefined }
    for (const step of task.steps ?? []) {
      if (isReviewStep(step) && step.state !== "done") moveStep(step, "doing", actor.name, now)
    }
    task.history.push({ at: now, actor: actor.name, action: "请验收", note: note || `做完了，等 ${userName()} 验收` })
    // 「请验收时先复验」: once per request. Asking again while it still waits
    // keeps the check there is; after a send-back it is checked anew.
    // Except after a check that found problems or could not tell
    // (t_a58c8546): the owner fixed them and asks again, so it is checked
    // again, at most RECHECK_MAX times, with what the last one said.
    const before = task.check
    const recheck = again && before && (before.state === "failed" || before.state === "unverified") && (before.round ?? 0) < RECHECK_MAX
    if (!(again && before) || recheck) {
      const prepared = prepareTaskCheck(task, now)
      if (recheck && before && (before.state === "failed" || before.state === "unverified")) {
        if (prepared.check) {
          prepared.check.round = (before.round ?? 0) + 1
          prepared.check.prev = { state: before.state, name: before.name, at: before.at, note: before.note?.slice(0, 400) }
        }
        // Checking was turned off meanwhile: the verdict there is stays.
        if (prepared.configured) task.check = prepared.check
      } else {
        task.check = prepared.check
      }
      wanted = prepared.wanted
    }
  } else if (action === "check") {
    if (actor.type !== "human") throw new ApiError(403, `补跑复验只有 ${userName()} 能点`)
    if (!awaitingReview(task)) throw new ApiError(400, "这条待办现在不在等验收")
    if (!reviewAsked(task)) throw new ApiError(400, "负责人还没请验收，等它写了怎么看效果再检查")
    // Already queued or running: never enqueue a duplicate check, unless it
    // has sat in the queue too long (then it goes again, to a new round).
    const staleQueued = task.check?.state === "queued" && now - (task.check.queuedAt ?? task.check.at) >= checkStaleMs()
    if (task.check && (task.check.state === "queued" || task.check.state === "running") && !staleQueued) {
      return { task, queued: false }
    }
    const checkAt = Math.max(now, (task.check?.at ?? 0) + 1, task.review?.at ?? 0)
    const prepared = prepareTaskCheck(task, checkAt)
    task.check = prepared.configured ? prepared.check : { state: "skipped", note: "这个项目没开检查", at: checkAt }
    wanted = prepared.wanted
    task.updatedAt = now
    commitTask(task)
    if (wanted) runtime().bus.emit("check", wanted)
    const latest = current.state.tasks.find((item) => item.id === task.id) ?? task
    const isQueued = latest.check?.state === "queued" || latest.check?.state === "running"
    return { task: latest, queued: isQueued }
  } else if (action === "pass" || action === "reject") {
    if (actor.type !== "human") throw new ApiError(403, `验收只有 ${userName()} 能点：做完了用 review 请他验收`)
    const pass = action === "pass"
    if (!pass && !note) throw new ApiError(400, "打回要写一句原因，负责人照着改")
    const issue = pass ? reviewIssueOf(task) : undefined
    task.review = {
      state: pass ? "passed" : "rejected",
      at: now,
      by: actor.name,
      note: note || undefined,
      ...(issue ? { issue } : {}),
    }
    for (const step of task.steps ?? []) {
      if (isReviewStep(step)) moveStep(step, pass ? "done" : "todo", actor.name, now, note || (pass ? "验收通过" : undefined))
    }
    task.status = pass ? "done" : "doing"
    const issueNote = issue ? `带着问题收下：${issue.checkName ? `${issue.checkName} · ` : ""}${issue.summary}` : ""
    const historyNote = issueNote ? (note ? `${issueNote}（${note}）` : issueNote) : note
    task.history.push({ at: now, actor: actor.name, action: pass ? "验收通过" : "打回", note: historyNote })
    // Said in the room as the user. Sending it back calls the owner, who wakes
    // and works from the reason; passing it calls nobody.
    const owner = task.ownerId ? findAgent(task.ownerId) : undefined
    task.updatedAt = now
    const message = commitTask(task, {
      kind: "chat",
      authorId: actor.id,
      authorName: actor.name,
      authorColor: "#1f1a14",
      authorDemo: false,
      text: pass
        ? `验收通过「${task.title}」${note ? `：${note}` : ""}`
        : `${owner ? `@${owner.name} ` : ""}打回「${task.title}」：${note}`,
      mentions: !pass && owner ? [owner.id] : [],
      taskId: task.id,
      verdict: { taskId: task.id, state: pass ? "passed" : "rejected", ownerId: task.ownerId ?? undefined },
    })
    runtime().bus.emit("message", message)
    return { task, message }
  } else if (action === "step") {
    // The to-do list: add steps, and/or move one along. `step` is its number
    // (from 1) or id; `state` is todo, doing or done.
    const steps = (task.steps ??= [])
    const added = stepsFrom(body.add, actor.name, now)
    for (const step of added) requirePlain(actor, "步骤", step.text)
    if (steps.length + added.length > MAX_STEPS) throw new ApiError(400, `一条待办最多 ${MAX_STEPS} 步`)
    const ref = body.step
    if (added.length === 0 && ref == null) throw new ApiError(400, "要么用 add 加步骤，要么用 step 和 state 推进一步")
    steps.push(...added)
    if (added.length) {
      task.history.push({ at: now, actor: actor.name, action: "加步骤", note: added.map((step) => step.text).join("；") })
    }
    if (ref != null) {
      const number = Number(ref)
      const index = Number.isInteger(number) ? number - 1 : steps.findIndex((step) => step.id === ref)
      const step = steps[index]
      if (!step) throw new ApiError(404, `没有第 ${String(ref)} 步`)
      const state = asString(body.state) as TaskStepState | undefined
      if (!state || !STEP_STATES.has(state)) throw new ApiError(400, "state 只能是 todo、doing 或 done")
      if (actor.type === "agent" && state === "done" && isReviewStep(step)) {
        throw new ApiError(403, `验收这一步只有 ${userName()} 能勾：做完了用 bench_task_update 的 review 请他验收，他在右栏点通过或打回`)
      }
      moveStep(step, state, actor.name, now, note || undefined)
      task.history.push({
        at: now,
        actor: actor.name,
        action: `${STEP_ACTION[state]}第 ${index + 1} 步`,
        note: note ? `${step.text}（${note}）` : step.text,
      })
      if (task.status === "open" && state !== "todo") task.status = "doing"
    }
  } else {
    throw new ApiError(400, `action 只能是 claim、done、block、handoff、step、review、fork，或 ${userName()} 的 pass、reject、check`)
  }

  task.updatedAt = now
  commitTask(task)
  if (wanted) runtime().bus.emit("check", wanted)
  if (!wasWaitingReview && awaitingReview(task)) {
    const pid = current.id
    const tid = task.id
    enqueuePushEvent({
      projectId: pid,
      getProjectName: () => projectNameOf(pid) ?? "并坐",
      kind: "review",
      actor: actor.name,
      what: `请你验收「${clip(task.title, 28)}」`,
      snippet: note || task.detail || task.title,
      stillValid: () => isTaskStillWaitingReviewInProject(pid, tid),
    })
  }
  return { task }
}

// How many times a check that found problems is run again when the owner
// asks again without a send-back; past it the verdict stays for the user.
const RECHECK_MAX = 2

function prepareTaskCheck(
  task: Task,
  at: number,
): { configured: boolean; check?: TaskCheck; wanted?: { project: string; taskId: string; at: number } } {
  const pid = currentProject()
  const checker = checkerSeat()
  if (checker) {
    if (checker.id === task.ownerId) {
      return {
        configured: true,
        check: {
          state: "skipped",
          by: checker.id,
          name: checker.name,
          note: `检查人 ${checker.name} 就是这条的负责人，这次跳过`,
          at,
        },
      }
    }
    return {
      configured: true,
      check: { state: "queued", by: checker.id, name: checker.name, at },
      wanted: { project: pid, taskId: task.id, at },
    }
  }
  if (autoCheckHere(pid)) {
    return {
      configured: true,
      check: { state: "queued", at },
      wanted: { project: pid, taskId: task.id, at },
    }
  }
  return { configured: false }
}

// The soonest a usage limit now in force resets (limit cards in any room),
// for checks that found every seat out of quota: they wait for it once.
export function earliestLimitReset(now = Date.now()): number | undefined {
  let soonest: number | undefined
  for (const r of runtime().rooms.values()) {
    for (const msg of r.state.messages) {
      const lim = msg.limited
      if (!lim || (lim.state !== "open" && lim.state !== "scheduled") || !lim.resetsAt || lim.resetsAt <= now) continue
      if (soonest === undefined || lim.resetsAt < soonest) soonest = lim.resetsAt
    }
  }
  return soonest
}

// Client kinds across all rooms that currently have an unresolved, unexpired
// usage-limit card (`open` or `scheduled`), used when auto-picking a checker.
export function limitedAgentNames(now = Date.now()): Set<string> {
  const out = new Set<string>()
  for (const r of runtime().rooms.values()) {
    for (const msg of r.state.messages) {
      const lim = msg.limited
      if (!lim) continue
      if (lim.state !== "open" && lim.state !== "scheduled") continue
      if (lim.resetsAt !== undefined && lim.resetsAt <= now) continue
      const seat = r.state.agents.find((a) => a.id === lim.agentId)
      if (seat?.agentName) out.add(seat.agentName)
    }
  }
  return out
}

// Batch re-check for tasks awaiting review that do not have a verdict yet
// (no `check`, or `skipped` / `error`). Shared by `POST /api/v1/check` and the
// front desk's `bench_check` tool. Tasks already `queued` or `running` are
// never enqueued again.
export function runBatchCheck(projectRef?: string): { queued: number; skipped: { taskId: string; why: string }[] } {
  let targets: ProjectInfo[]
  if (projectRef && projectRef.trim()) {
    const info = resolveProjectInfo(projectRef.trim())
    if (info.front) return { queued: 0, skipped: [] }
    targets = [info]
  } else {
    targets = listProjects().filter((p) => !p.front)
  }

  let queued = 0
  const skipped: { taskId: string; why: string }[] = []

  for (const proj of targets) {
    inProject(proj.id, () => {
      const current = room()
      for (const task of current.state.tasks) {
        if (!awaitingReview(task)) continue
        // Only the sign-off step left, never asked for: nothing to check yet
        // (the room asks the owner to, lib/continue.ts).
        if (!reviewAsked(task)) {
          skipped.push({ taskId: task.id, why: "负责人还没请验收" })
          continue
        }
        const curState = task.check?.state
        // Running, or has a verdict (passed / failed / unverified): leave alone.
        // Queued: only once it has waited too long, then it goes again (the
        // seat it waits on may never get to it).
        const stale = curState === "queued" && Date.now() - (task.check?.queuedAt ?? task.check?.at ?? 0) >= checkStaleMs()
        if (curState && curState !== "skipped" && curState !== "error" && !stale) continue

        const now = Date.now()
        const checkAt = Math.max(now, (task.check?.at ?? 0) + 1, task.review?.at ?? 0)
        const prepared = prepareTaskCheck(task, checkAt)
        if (!prepared.configured) {
          skipped.push({ taskId: task.id, why: `「${proj.name}」没开复验` })
          continue
        }
        // A recheck after a failed check (t_a58c8546) that did not run, was
        // skipped or waited too long keeps what the check before said, so it
        // still lands with the user and is not passed for them.
        const carried = task.check?.prev ? { prev: task.check.prev, round: task.check.round } : null
        const check = carried && prepared.check ? { ...prepared.check, ...carried } : prepared.check
        commitTask({ ...task, check, updatedAt: now })
        if (prepared.wanted) {
          runtime().bus.emit("check", prepared.wanted)
        }
        const latest = current.state.tasks.find((item) => item.id === task.id) ?? task
        if (latest.check?.state === "queued" || latest.check?.state === "running") {
          queued++
        } else {
          skipped.push({ taskId: task.id, why: latest.check?.note ?? "跳过复验" })
        }
      }
    })
  }

  return { queued, skipped }
}

export function removeAgent(id: string, silent = false, note?: string) {
  const current = room()
  const state = current.state
  const agent = state.agents.find((item) => item.id === id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  const now = Date.now()
  inTransaction(() => {
    for (const task of state.tasks) {
      if (task.ownerId === agent.id && task.status !== "done") {
        task.status = "blocked"
        task.updatedAt = now
        task.history.push({
          at: now,
          actor: "并坐",
          action: "卡住",
          note: `${note ?? `${agent.name} 离席`}，这阶段先停着`,
        })
        dbPutTask(current.id, task)
      }
    }
    dbDeleteSeat(agent.id)
  })
  state.agents = state.agents.filter((item) => item.id !== agent.id)
  standbyOf().delete(agent.id)
  if (!silent) {
    appendMessage({
      kind: "system",
      authorId: "room",
      authorName: "并坐",
      authorColor: "#8a8175",
      authorDemo: false,
      text: note ?? `${agent.name} 离席`,
      mentions: [],
    })
  }
  commit()
  return { removed: present(agent) }
}

export function leave(input: unknown) {
  const body = asRecord(input)
  if (body.as === "human") {
    const agentId = asString(body.agentId)
    if (!agentId) throw new ApiError(400, "要写明请哪个席位离开")
    return removeAgent(agentId)
  }
  const actor = actorFrom(body)
  if (actor.type !== "agent") throw new ApiError(400, "缺少席位")
  return removeAgent(actor.id)
}

const WAIT_DEFAULT_MS = 50_000
const WAIT_MAX_MS = 15 * 60_000
// After a wait returns the agent is busy answering; keep treating it as on
// standby this long so the room queues for the next wait instead of waking it.
const STANDBY_GRACE_MS = 10 * 60_000

// Long poll: resolve when a message for this seat lands after `after`, or on
// timeout. Returns the same shape as inbox plus `timedOut`.
export async function waitFor(input: unknown, signal?: AbortSignal) {
  const body = asRecord(input)
  const agentId = asString(body.agentId)
  const token = asString(body.token)
  if (!agentId || !token) throw new ApiError(401, "等待要带 agentId 和 token")
  const agent = requireAgent(agentId, token)
  // Any seat that isn't room-spawned or mid-wake and actively long-polls
  // /api/v1/wait (over MCP or plain HTTP) is pulling messages itself.
  if (!agent.workdir && !activeRun(agent.id) && !agent.pullOnly) {
    agent.pullOnly = true
    dbSaveSeat(room().id, agent)
  }
  const afterRaw = body.after ?? 0
  const after = typeof afterRaw === "number" ? afterRaw : Number(afterRaw)
  if (!Number.isFinite(after) || after < 0) throw new ApiError(400, "after 要是一个不小于 0 的数字")
  const timeoutRaw = Number(body.timeoutMs ?? WAIT_DEFAULT_MS)
  const timeoutMs = Math.min(WAIT_MAX_MS, Math.max(1_000, Number.isFinite(timeoutRaw) ? timeoutRaw : WAIT_DEFAULT_MS))
  const id = agent.id
  standbyOf().set(id, Date.now() + timeoutMs + STANDBY_GRACE_MS)

  const pending = () => {
    const current = room()
    const firstHotSeq = current.state.messages[0]?.seq
    const source =
      firstHotSeq !== undefined && after < firstHotSeq - 1
        ? dbLoadMessagesAfter(current.id, after, 100)
        : current.state.messages
    return source.some((message) => message.seq > after && isForAgent(message, id, current.state.messages))
  }
  const reply = (timedOut: boolean) => ({ ...inbox({ agentId, token, after }), timedOut })
  if (pending()) {
    standbyOf().set(id, Date.now() + STANDBY_GRACE_MS)
    return reply(false)
  }

  const waiting = waitingOf()
  waiting.set(id, (waiting.get(id) ?? 0) + 1)
  bumpRev()
  commit()
  const timedOut = await new Promise<boolean>((resolve) => {
    let done = false
    const finish = (value: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      stop()
      signal?.removeEventListener("abort", onAbort)
      resolve(value)
    }
    const stop = onMessage((message) => {
      if (message.seq > after && isForAgent(message, id, room().state.messages)) finish(false)
    })
    const timer = setTimeout(() => finish(true), timeoutMs)
    const onAbort = () => finish(true)
    signal?.addEventListener("abort", onAbort)
  })
  const left = (waiting.get(id) ?? 1) - 1
  if (left > 0) waiting.set(id, left)
  else waiting.delete(id)
  // Counted from now, not from when the wait began: a wait answered early
  // used to leave the seat "on standby" for its whole timeout plus the grace.
  if (left <= 0) standbyOf().set(id, Date.now() + STANDBY_GRACE_MS)
  if (!findAgent(id)) throw new ApiError(404, "这个席位不在了")
  agent.lastSeenAt = Date.now()
  if (signal?.aborted) {
    bumpRev()
    commit()
    return { timedOut: true, aborted: true }
  }
  return reply(timedOut)
}

// Debug menu only: forget how far a seat has read, so its next wake carries
// the whole backlog (and the cut, once it runs past the limit).
export function debugForgetSeen(id: string) {
  const agent = findAgent(id)
  if (!agent) throw new ApiError(404, "这个席位不在了")
  agent.seenSeq = undefined
  commit()
  return { name: agent.name }
}

// Debug menu only: drop the room summary and any skipped stretch.
export function debugClearSummary() {
  const state = room().state
  state.summary = undefined
  state.summarySkipSeq = undefined
  bumpRev()
  commit()
}

export function resetRoom() {
  const current = room()
  const state = { ...emptyState(), rev: current.state.rev + 1 }
  dbResetProjectRoom(current.id, state.rev)
  current.state = state
  standbyOf().clear()
  emit()
  return snapshot()
}

export const PRESENCE_STALE_MS = STALE_MS
