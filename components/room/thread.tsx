import { Fragment, startTransition, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { ArrowRight, Check, ChevronDown, ChevronsUpDown, ListTree, Loader2, Reply, Search, SlidersHorizontal, Square, Undo2, X, Zap } from "lucide-react"
import { toast } from "sonner"

import { deskSeat, FrontWelcome } from "@/components/room/front"
import { api } from "@/components/room/api"
import { AskCard, PinnedAsks } from "@/components/room/ask-card"
import { MessageFiles, previewText } from "@/components/room/attachments"
import { LimitedCard } from "@/components/room/limited-card"
import { BatchCard } from "@/components/room/batch-card"
import { RelayCard } from "@/components/room/relay-card"
import { FullAccessToggle } from "@/components/room/permits"
import { Avatar, FoldButton, keepTopInView, MessageBody, seatLook, useFold } from "@/components/room/bits"
import { DOCK_EVENT } from "@/components/room/composer"
import { expandMessage, openFold, SummaryButton, SummaryLine, useSummary } from "@/components/room/gist"
import { ProgressView } from "@/components/room/progress"
import { GOTO_EVENT, type Goto } from "@/components/room/refs"
import { Reveal } from "@/components/room/reveal"
import { useProjectDraft, useProjectId } from "@/components/room/project-context"
import { WorkflowCard } from "@/components/room/workflow-card"
import { Button } from "@/components/ui/button"
import type { Digest } from "@/lib/digest"
import { clock } from "@/lib/status"
import { isPendingInterrupted, isPendingLimited } from "@/lib/waiting-shared"
import type { CallState, Message, PermitRequest, PublicAgent } from "@/lib/types"

const EXAMPLES = [
  "@所有人 各自说一下你现在在做什么、擅长什么",
  "做一版定价页，手机上要能扫，做完看一遍边界",
  "谁现在有空？",
]

// How many thread items (a reply chain counts as one) are drawn at first and per click.
const PAGE = 40
const FIRST = 12

export function Thread({
  messages: propMessages,
  openAsks,
  totalMessages,
  agents,
  names,
  focusName,
  onClearFocus,
  onReply,
  onOpenTask,
  onOpenRun,
  onStop,
  onModel,
  onRewake,
  onMention,
  onExample,
  front = false,
  simple = false,
  onStaff,
  view = "chat",
  onView,
  flow,
  progress,
}: {
  // 「进展 / 对话 / 流程」: the progress page (components/room/progress.tsx) and
  // the flow view (components/room/flow.tsx) take the place of the messages;
  // the thread stays mounted under them so a jump back is quick.
  view?: "progress" | "chat" | "flow"
  onView?: (view: "progress" | "chat" | "flow") => void
  flow?: ReactNode
  // What the progress page draws; none in a room that has no use for it (the front desk).
  progress?: { digest: Digest; permits: PermitRequest[] }
  messages: Message[]
  openAsks?: Message[]
  totalMessages?: number
  agents: PublicAgent[]
  names: string[]
  focusName: string | null
  onClearFocus: () => void
  onReply: (message: Message) => void
  onOpenTask: (taskId: string) => void
  onOpenRun: (runId: string) => void
  // The stop button on a working seat's bubble.
  onStop?: (agent: PublicAgent) => void
  // Open full model settings dialog for a seat.
  onModel?: (agent: PublicAgent) => void
  // Wake again a seat a restart cut off.
  onRewake: (runId: string) => void
  // Clicking an avatar @-mentions that seat in the composer.
  onMention: (name: string) => void
  onExample: (text: string) => void
  // The front desk's room (components/room/front.tsx): its own welcome.
  front?: boolean
  // First-layer simple mode: hide pending decision controls that live in 「等你定」.
  simple?: boolean
  // Nobody at the desk yet: open a session to sit there.
  onStaff?: () => void
}) {
  const project = useProjectId()
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  // A smooth scroll we started is still moving; it passes through spots far
  // from the bottom, which must not count as you scrolling up.
  const gliding = useRef(false)

  const scopeKey = focusName ?? "__all__"
  const [olderByScope, setOlderByScope] = useState<Record<string, Message[]>>({})
  const [exhaustedByScope, setExhaustedByScope] = useState<Record<string, boolean>>({})
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [searchHits, setSearchHits] = useState<Message[] | null>(null)
  const [searching, setSearching] = useState(false)

  // Which stretches of the history (by seq) are loaded in full, besides the live
  // window. A search hit far back is a lone island (its reply chain); what lies
  // between it and the window is a hole the thread marks (GapMarker) and a click fills.
  const [spansByScope, setSpansByScope] = useState<Record<string, Span[]>>({})
  const [filling, setFilling] = useState(false)
  const addSpans = (add: Span[]) => {
    setSpansByScope((map) => ({ ...map, [scopeKey]: [...(map[scopeKey] ?? []), ...add] }))
  }

  const older = useMemo(() => olderByScope[scopeKey] ?? [], [olderByScope, scopeKey])
  const exhaustedDb = Boolean(exhaustedByScope[scopeKey])
  const setOlder = (updater: (prev: Message[]) => Message[]) => {
    setOlderByScope((map) => ({ ...map, [scopeKey]: updater(map[scopeKey] ?? []) }))
  }
  const setExhaustedDb = (value: boolean) => {
    setExhaustedByScope((map) => ({ ...map, [scopeKey]: value }))
  }

  const messages = useMemo(() => {
    if (older.length === 0) return propMessages
    const merged = new Map<string, Message>()
    for (const msg of older) merged.set(msg.id, msg)
    for (const msg of propMessages) merged.set(msg.id, msg)
    return [...merged.values()].sort((a, b) => a.seq - b.seq)
  }, [older, propMessages])

  const talked = messages.some((message) => message.kind !== "system" && !message.risk)
  const gaps = useMemo(
    () => holesBetween(spansByScope[scopeKey] ?? [], propMessages[0]?.seq ?? 0),
    [spansByScope, scopeKey, propMessages],
  )

  // New messages glide into view, as long as you were reading at the bottom.
  const seen = useRef(0)
  useEffect(() => {
    const node = scroller.current
    if (!node || !stick.current) return
    const first = seen.current === 0
    seen.current = messages.length
    if (first) {
      node.scrollTop = node.scrollHeight
      return
    }
    if (node.scrollHeight - node.scrollTop - node.clientHeight < 1) return
    gliding.current = true
    node.scrollTo({ top: node.scrollHeight, behavior: "smooth" })
    // scrollend can go missing (an interrupted scroll); never stay deaf to the user.
    const timer = window.setTimeout(() => (gliding.current = false), 1200)
    return () => {
      window.clearTimeout(timer)
      gliding.current = false
    }
  }, [messages])

  // The composer grows and shrinks with an animation; keep the last message
  // just above it in the same frame, so it rides along instead of lagging.
  useEffect(() => {
    const node = scroller.current
    const host = node?.parentElement?.parentElement
    if (!node || !host) return
    const pin = () => {
      if (stick.current) node.scrollTop = node.scrollHeight
    }
    host.addEventListener(DOCK_EVENT, pin)
    return () => host.removeEventListener(DOCK_EVENT, pin)
  }, [])

  // In 「详细」 the steps of a running wake keep growing; stay at the bottom.
  const content = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = scroller.current
    const inner = content.current
    if (!node || !inner) return
    const observer = new ResizeObserver(() => {
      if (stick.current && !gliding.current) node.scrollTop = node.scrollHeight
    })
    observer.observe(inner)
    return () => observer.disconnect()
  }, [])

  // A long room is slow to draw whole: show the latest stretch, and let a
  // click at the top bring in an earlier one without moving what you are reading.
  // A fresh thread (page load, another project) first draws only the last
  // few, which is all that shows at the bottom, then the rest of the page
  // right after in the background: switching projects waits for less.
  const [limit, setLimit] = useState(FIRST)
  useEffect(() => {
    const frame = requestAnimationFrame(() => startTransition(() => setLimit((value) => Math.max(value, PAGE))))
    return () => cancelAnimationFrame(frame)
  }, [])
  const anchor = useRef<number | null>(null)
  // At the front desk (a chat with one AI) messages just follow each other.
  const items: ThreadItem[] = front
    ? messages.map((message, index) => ({ message, previous: messages[index - 1] }))
    : threadItems(messages)
  const hidden = Math.max(0, items.length - limit)
  const shown = hidden > 0 ? items.slice(hidden) : items
  // The hole a click should fill sits above the first drawn item at or past its lower edge.
  const gapAbove = new Map<number, Gap>()
  for (const gap of gaps) {
    const index = shown.findIndex((item) => (item.chain ? item.chain[item.chain.length - 1].seq : item.message.seq) >= gap.hi)
    if (index > 0) gapAbove.set(index, gap)
  }
  // Open questions whose card is in the part not drawn (including SQLite openAsks older than 400 messages).
  const drawn = new Set(shown.flatMap((item) => (item.chain ? item.chain : [item.message]).map((message) => message.id)))
  const pinnedMap = new Map<string, Message>()
  for (const askMsg of openAsks ?? []) {
    if (askMsg.ask?.state === "open" && !askMsg.recalled && !drawn.has(askMsg.id)) {
      pinnedMap.set(askMsg.id, askMsg)
    }
  }
  if (hidden > 0) {
    for (const message of messages) {
      if (message.ask?.state === "open" && !message.recalled && !drawn.has(message.id)) {
        pinnedMap.set(message.id, message)
      }
    }
  }
  const pinned = [...pinnedMap.values()].sort((a, b) => a.seq - b.seq)

  const oldestSeq = messages[0]?.seq ?? 0
  const canFetchOlderFromDb = !exhaustedDb && oldestSeq > 1 && (totalMessages === undefined || totalMessages > messages.length || focusName !== null)

  const loadEarlier = async () => {
    const node = scroller.current
    anchor.current = node ? node.scrollHeight - node.scrollTop : null
    stick.current = false
    if (hidden > 0) {
      setLimit((value) => value + PAGE)
      return
    }
    if (!canFetchOlderFromDb || loadingOlder) return
    setLoadingOlder(true)
    try {
      const data = await api<{ raw?: Message[]; hasMore: boolean }>("/api/v1/messages", {
        project,
        method: "POST",
        body: JSON.stringify({
          as: "human",
          before: oldestSeq,
          about: focusName || undefined,
          limit: 80,
          raw: true,
        }),
      })
      const fetched = data.raw ?? []
      if (fetched.length === 0 || !data.hasMore) setExhaustedDb(true)
      if (fetched.length > 0) {
        setOlder((prev) => [...fetched, ...prev])
        addSpans([[Math.min(...fetched.map((message) => message.seq)), oldestSeq]])
        setLimit((value) => value + fetched.length)
      }
    } catch (error) {
      if (scroller.current) toast.error(error instanceof Error ? error.message : "加载历史消息没成功")
    } finally {
      setLoadingOlder(false)
    }
  }

  useEffect(() => {
    if (!searchOpen) return
    const q = searchQuery.trim()
    if (!q) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      setSearching(true)
      api<{ raw?: Message[] }>("/api/v1/messages", {
        project,
        method: "POST",
        body: JSON.stringify({ as: "human", q, about: focusName || undefined, limit: 40, raw: true }),
      })
        .then((data) => {
          if (!cancelled) setSearchHits((data.raw ?? []).slice().reverse())
        })
        .catch(() => {
          if (!cancelled) setSearchHits([])
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [searchOpen, searchQuery, focusName, project])

  // Bring in the messages just above the hole's lower edge, 80 at a time,
  // until they reach the island above it and the two join.
  const fillGap = async (gap: Gap) => {
    if (filling) return
    setFilling(true)
    try {
      const data = await api<{ raw?: Message[] }>("/api/v1/messages", {
        project,
        method: "POST",
        body: JSON.stringify({ as: "human", before: gap.hi, about: focusName || undefined, limit: 80, raw: true }),
      })
      const fetched = data.raw ?? []
      if (fetched.length === 0) {
        addSpans([[gap.lo, gap.hi]])
        return
      }
      setOlder((prev) => [...fetched, ...prev])
      addSpans([[Math.min(...fetched.map((message) => message.seq)), gap.hi]])
      setLimit((value) => value + fetched.length)
    } catch (error) {
      if (scroller.current) toast.error(error instanceof Error ? error.message : "加载中间的消息没成功")
    } finally {
      setFilling(false)
    }
  }

  const jumpToSearchHit = async (hit: Message) => {
    setSearchOpen(false)
    onView?.("chat")
    if (!messages.some((m) => m.id === hit.id)) {
      try {
        const data = await api<{ raw?: Message[] }>("/api/v1/messages", {
          project,
          method: "POST",
          body: JSON.stringify({ as: "human", chain: hit.id, raw: true }),
        })
        const chainMsgs = data.raw && data.raw.length > 0 ? data.raw : [hit]
        setOlder((prev) => [...chainMsgs, ...prev])
        addSpans(chainMsgs.map((message): Span => [message.seq, message.seq]))
        setLimit((v) => v + chainMsgs.length + PAGE)
      } catch {
        setOlder((prev) => [hit, ...prev])
        addSpans([[hit.seq, hit.seq]])
        setLimit((v) => v + PAGE)
      }
      setTimeout(() => {
        if (!scroller.current) return
        window.dispatchEvent(new CustomEvent<Goto>(GOTO_EVENT, { detail: { kind: "message", id: hit.id } }))
      }, 60)
      return
    }
    window.dispatchEvent(new CustomEvent<Goto>(GOTO_EVENT, { detail: { kind: "message", id: hit.id } }))
  }
  useLayoutEffect(() => {
    const node = scroller.current
    if (node && anchor.current !== null) node.scrollTop = node.scrollHeight - anchor.current
    anchor.current = null
  }, [limit])

  const row = (message: Message, previous?: Message) => (
    <div key={message.id} data-message={message.id} className="contents">
    <MessageRow
      message={message}
      previous={previous}
      messages={messages}
      agents={agents}
      names={names}
      onReply={onReply}
      onOpenTask={onOpenTask}
      onOpenRun={onOpenRun}
      onRewake={onRewake}
      onMention={onMention}
      chat={front}
      hidePendingCards={simple}
    />
    </div>
  )

  // A message of an opened row on the progress page: always the one-line gist,
  // and skip drawing a duplicate AskCard if the row header already pins it.
  const progressLine = (message: Message, previous: Message | undefined) => (
    <ChainLine
      message={message}
      previous={previous}
      messages={messages}
      agents={agents}
      names={names}
      onReply={onReply}
      onOpenRun={onOpenRun}
      onMention={onMention}
      hideAsk={Boolean(progress?.digest.you.some((r) => r.need === "answer" && r.askId === message.id))}
    />
  )

  const line = (message: Message, previous: Message | undefined) => (
    <div key={message.id} data-message={message.id} className="contents">
    <ChainLine
      message={message}
      previous={previous}
      messages={messages}
      agents={agents}
      names={names}
      onReply={onReply}
      onOpenRun={onOpenRun}
      onMention={onMention}
      hidePendingCards={simple}
    />
    </div>
  )

  // A message id clicked in some message (components/room/refs.ts): draw far
  // enough back to include it, open its reply chain if folded there (ReplyChain
  // listens too), scroll to it and flash it.
  const latest = useRef({ messages, items, limit, view })
  useEffect(() => {
    latest.current = { messages, items, limit, view }
  })
  useEffect(() => {
    const onGoto = (event: Event) => {
      const { kind, id } = (event as CustomEvent<Goto>).detail
      if (kind !== "message") return
      const now = latest.current
      // The progress page and the flow view answer their own jumps.
      if (now.view !== "chat") return
      if (!now.messages.some((message) => message.id === id)) {
        toast("这条消息太早了，页面上没有加载到")
        return
      }
      const index = now.items.findIndex((item) => (item.chain ?? [item.message]).some((message) => message.id === id))
      stick.current = false
      // A folded reply opens, so the jump lands on its text.
      expandMessage(id)
      if (index >= 0 && index < now.items.length - now.limit) setLimit(now.items.length - index + 3)
      const find = (tries: number) => {
        const holder = document.querySelector(`[data-message="${CSS.escape(id)}"]`)
        const target = holder?.firstElementChild as HTMLElement | null | undefined
        if (target) {
          target.scrollIntoView({ block: "center", behavior: "smooth" })
          keepTopInView(target)
          target.animate(
            [
              { outline: "2px solid color-mix(in oklab, var(--color-mention, #3b82f6) 85%, transparent)", outlineOffset: "4px" },
              { outline: "2px solid transparent", outlineOffset: "4px" },
            ],
            { duration: 1800, delay: 250, easing: "ease-out" },
          )
          return
        }
        if (tries > 0) requestAnimationFrame(() => find(tries - 1))
        else toast("这条消息在群聊里没画出来")
      }
      requestAnimationFrame(() => find(30))
    }
    window.addEventListener(GOTO_EVENT, onGoto)
    return () => window.removeEventListener(GOTO_EVENT, onGoto)
  }, [])

  // Wakes still going whose answer isn't in yet. Only the answer the room
  // posts as the run ends counts (runEnd): a seat's own bench_say in the
  // middle of the run (「已送到正在干活的…」, a question card) used to hide
  // its bubble while it kept working.
  const posted = new Set(messages.filter((message) => message.runEnd).map((message) => message.runId).filter(Boolean))
  // In the order they started, so a tool call doesn't bump a seat to the top.
  const live = agents
    .filter((agent) => agent.runId && !posted.has(agent.runId))
    .sort((a, b) => (a.runStartedAt ?? 0) - (b.runStartedAt ?? 0) || a.id.localeCompare(b.id))

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {focusName ? (
        <div className="absolute inset-x-0 top-0 z-10 flex justify-center pt-2">
          <button
            type="button"
            className="raised chip flex items-center gap-1.5 rounded-full px-3 py-1 text-xs"
            onClick={onClearFocus}
          >
            只看和 {focusName} 有关的
            <X className="size-3" />
          </button>
        </div>
      ) : null}
      <div className="absolute top-2 right-3 z-10 flex items-center gap-1.5">
        <button
          type="button"
          title="全文搜索历史群聊"
          aria-label="搜索历史消息"
          aria-expanded={searchOpen}
          className={`pill grid size-6 place-items-center rounded-full transition-colors ${
            searchOpen ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"
          }`}
          onClick={() => {
            setSearchOpen((v) => !v)
            if (searchOpen) {
              setSearchQuery("")
              setSearchHits(null)
            }
          }}
        >
          <Search className="size-3" />
        </button>
        {onView ? (
          <div className="flex rounded-full p-0.5 pill" role="radiogroup" aria-label="进展、对话还是流程">
            {(
              [
                ...(progress ? ([["progress", "进展"]] as const) : []),
                ["chat", "对话"],
                ["flow", "流程"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={view === value}
                title={
                  value === "flow"
                    ? "把每件事画成图：分给了谁、各自到哪了、哪里在等你"
                    : value === "progress"
                      ? "一件事一行：谁在做、做到哪、哪里在等你"
                      : "按时间排的群聊"
                }
                className={`rounded-full px-2.5 py-0.5 text-[0.6875rem] transition-colors ${
                  view === value ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground"
                }`}
                onClick={() => onView(value)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {searchOpen ? (
        // .raised sets position: relative, which beats `absolute` on the same element
        // (it left the box in the flow, squeezing the thread, and top-10 then pushed it off its slot):
        // the box is the inner element, the outer one is what floats.
        <div className="pointer-events-none absolute top-10 right-3 left-3 z-20 mx-auto max-w-md">
        <div className="raised pointer-events-auto overflow-hidden rounded-2xl border bg-popover shadow-lg">
          <div className="flex items-center gap-2 border-b px-3 py-2">
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              // Not type="search": Chrome draws its own clear × inside it, next to our close button.
              type="text"
              enterKeyHint="search"
              autoComplete="off"
              value={searchQuery}
              onChange={(event) => {
                const next = event.target.value
                setSearchQuery(next)
                if (!next.trim()) {
                  setSearchHits(null)
                  setSearching(false)
                }
              }}
              placeholder="搜索房间全部历史消息…"
              autoFocus
              className="min-w-0 flex-1 bg-transparent text-xs outline-none"
            />
            {searching ? <Loader2 className="size-3.5 animate-spin text-muted-foreground" /> : null}
            <button
              type="button"
              className="rounded p-0.5 text-muted-foreground hover:text-foreground"
              aria-label="关闭搜索"
              onClick={() => {
                setSearchOpen(false)
                setSearchQuery("")
                setSearchHits(null)
              }}
            >
              <X className="size-3.5" />
            </button>
          </div>
          {searchHits !== null ? (
            <div className="max-h-64 overflow-y-auto p-1">
              {searchHits.length === 0 ? (
                <p className="px-3 py-4 text-center text-xs text-muted-foreground">没有找到匹配的历史消息</p>
              ) : (
                searchHits.map((hit) => (
                  <button
                    key={hit.id}
                    type="button"
                    className="flex w-full flex-col gap-0.5 rounded-xl px-2.5 py-1.5 text-left text-xs hover:bg-muted"
                    onClick={() => void jumpToSearchHit(hit)}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{hit.authorName}</span>
                      <span className="text-[0.625rem] text-muted-foreground">{clock(hit.createdAt)}</span>
                    </div>
                    <p className="line-clamp-2 text-muted-foreground">{previewText(hit)}</p>
                  </button>
                ))
              )}
            </div>
          ) : null}
        </div>
        </div>
      ) : null}
      {view === "flow" ? flow : null}
      {view === "progress" && progress ? (
        <ProgressView
          digest={progress.digest}
          agents={agents}
          permits={progress.permits}
          messages={messages}
          renderMessage={progressLine}
          onOpenRun={onOpenRun}
          onStop={onStop}
          onShowChat={(id) => {
            onView?.("chat")
            // Once the thread is showing again.
            requestAnimationFrame(() => requestAnimationFrame(() => window.dispatchEvent(new CustomEvent<Goto>(GOTO_EVENT, { detail: { kind: "message", id } }))))
          }}
        />
      ) : null}
      <div
        ref={scroller}
        className={`min-h-0 flex-1 overflow-y-auto ${view !== "chat" ? "hidden" : ""}`}
        onScroll={(event) => {
          if (gliding.current) return
          const node = event.currentTarget
          stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80
        }}
        onScrollEnd={() => {
          gliding.current = false
        }}
        aria-live="polite"
      >
        {/* --live-gap: this column's gap, for a 「正在做」 row to give back as it closes (live-close). */}
        <div
          ref={content}
          data-dock="padding-bottom 1rem"
          className="mx-auto flex max-w-3xl flex-col gap-1 px-4 pt-6 pb-[calc(var(--dock,8rem)+1rem)] md:px-6 [&>.live-slot]:[--live-gap:0.25rem]"
        >
          {simple ? null : <PinnedAsks asks={pinned} />}
          {!talked ? (
            front ? (
              <FrontWelcome seat={deskSeat(agents)?.name ?? null} onExample={onExample} onStaff={onStaff} />
            ) : (
              <Welcome onExample={onExample} />
            )
          ) : null}
          {hidden > 0 || canFetchOlderFromDb ? (
            <button
              type="button"
              disabled={loadingOlder}
              className="chip mx-auto my-2 flex items-center gap-1.5 rounded-full px-3 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
              onClick={() => void loadEarlier()}
            >
              {loadingOlder ? <Loader2 className="size-3 animate-spin" /> : null}
              {hidden > 0
                ? `加载更早的 ${Math.min(PAGE, hidden)} 条（还有 ${hidden} 条没显示）`
                : "从历史记录加载更早的消息"}
            </button>
          ) : null}
          {shown.map((item, index) => {
            const gap = gapAbove.get(index)
            return (
              <Fragment key={item.chain ? item.chain[0].id : item.message.id}>
                {gap ? <GapMarker busy={filling} onFill={() => void fillGap(gap)} /> : null}
                {item.chain ? <ReplyChain chain={item.chain} line={line} /> : row(item.message, item.previous)}
              </Fragment>
            )
          })}
          <LiveDrawer agents={live} onOpenRun={onOpenRun} onStop={onStop} onModel={onModel} onMention={onMention} desk={front} />
        </div>
      </div>
    </div>
  )
}

// seqs from..to, all of them loaded.
type Span = [number, number]
// Nothing between lo and hi is loaded.
type Gap = { lo: number; hi: number }

// The holes between the loaded stretches: those fetched on top of the live
// window (which runs from `liveFrom` to the latest).
function holesBetween(spans: Span[], liveFrom: number): Gap[] {
  const all = [...spans, [liveFrom, Infinity] as Span].sort((a, b) => a[0] - b[0])
  const solid: Span[] = []
  for (const span of all) {
    const last = solid[solid.length - 1]
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1])
    else solid.push([span[0], span[1]])
  }
  return solid.slice(1).map((span, index) => ({ lo: solid[index][1], hi: span[0] }))
}

function GapMarker({ busy, onFill }: { busy: boolean; onFill: () => void }) {
  return (
    <button
      type="button"
      disabled={busy}
      className="chip mx-auto my-3 flex items-center gap-1.5 rounded-full px-3 py-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
      onClick={onFill}
    >
      {busy ? <Loader2 className="size-3 animate-spin" /> : <ChevronsUpDown className="size-3" />}
      这里和下面之间还有没显示的消息 · 点这里补上
    </button>
  )
}

type ThreadItem = { message: Message; previous?: Message; chain?: undefined } | { chain: Message[] }

// Replies gather under the message they started from, into one chain. A
// chain sits where its latest message landed, so a new reply still turns up
// at the bottom of the thread, with what it answers right above it.
function threadItems(messages: Message[]): ThreadItem[] {
  const byId = new Map(messages.map((message) => [message.id, message]))
  const rootOf = (message: Message) => {
    let at = message
    const seen = new Set<string>()
    while (at.replyTo && !seen.has(at.id)) {
      seen.add(at.id)
      const up = byId.get(at.replyTo)
      if (!up || up.kind === "system") break
      at = up
    }
    return at.id
  }
  const chains = new Map<string, Message[]>()
  const chainOf = new Map<string, Message[]>()
  for (const message of messages) {
    if (message.kind === "system") continue
    const root = rootOf(message)
    const chain = chains.get(root) ?? []
    chain.push(message)
    chains.set(root, chain)
    chainOf.set(message.id, chain)
  }
  const items: ThreadItem[] = []
  let previous: Message | undefined
  for (const message of messages) {
    const chain = chainOf.get(message.id)
    if (!chain || chain.length < 2) {
      items.push({ message, previous })
      previous = message
      continue
    }
    if (chain[chain.length - 1].id !== message.id) continue
    items.push({ chain })
    previous = undefined
  }
  return items
}

// A reply chain reads as one conversation: one card, headed by who took part
// and when it last moved, every message on its own line, people and agents
// alike on the left. Folded, it shows the first message and the latest one,
// with how many sit between.
function ReplyChain({
  chain,
  line,
}: {
  chain: Message[]
  line: (message: Message, previous: Message | undefined) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const top = useRef<HTMLElement>(null)
  const [root, ...replies] = chain
  const middle = replies.slice(0, -1)
  const middleIds = middle.map((message) => message.id).join(" ")
  useEffect(() => {
    const ids = new Set(middleIds.split(" "))
    const onGoto = (event: Event) => {
      const { kind, id } = (event as CustomEvent<Goto>).detail
      if (kind === "message" && ids.has(id)) setOpen(true)
    }
    window.addEventListener(GOTO_EVENT, onGoto)
    return () => window.removeEventListener(GOTO_EVENT, onGoto)
  }, [middleIds])
  const last = replies[replies.length - 1]
  const people = [...new Set(chain.map((message) => message.authorName))]
  const toggle = () => {
    setOpen((value) => !value)
    keepTopInView(top.current)
  }
  return (
    // A solid card, not glass on glass: an opaque face, a rim you can see, a
    // lift off the backdrop, and a stripe down the left marking one conversation.
    <section
      ref={top}
      className="my-5 overflow-clip rounded-2xl border border-l-[3px] border-foreground/15 border-l-primary/60 bg-card shadow-[0_1px_2px_rgb(0_0_0/0.06),0_18px_36px_-20px_rgb(0_0_0/0.28)]"
    >
      <header className="flex items-center gap-2 border-b border-foreground/10 bg-muted/60 px-4 py-2 text-[0.6875rem] text-muted-foreground">
        <Reply className="size-3 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium text-foreground">回复链</span> · {chain.length} 条 · {people.join("、")} · 最新{" "}
          {clock(last.createdAt)}
        </span>
        {middle.length > 0 ? (
          <button
            type="button"
            className="flex shrink-0 items-center gap-0.5 rounded-md px-1 hover:bg-muted hover:text-foreground"
            aria-expanded={open}
            onClick={toggle}
          >
            {open ? "收起" : "展开"}
            <ChevronDown className={`size-3 transition-transform ${open ? "rotate-180" : ""}`} />
          </button>
        ) : null}
      </header>
      {line(root, undefined)}
      {middle.length > 0 ? (
        <>
          <Reveal open={!open}>
            <button
              type="button"
              className="flex w-full items-center gap-2 border-t border-foreground/8 px-4 py-1.5 text-[0.6875rem] text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              onClick={toggle}
            >
              <span className="h-px flex-1 border-t border-dashed border-current/40" />
              中间还有 {middle.length} 条
              <span className="h-px flex-1 border-t border-dashed border-current/40" />
            </button>
          </Reveal>
          <Reveal open={open}>{middle.map((message, index) => line(message, middle[index - 1] ?? root))}</Reveal>
        </>
      ) : null}
      {/* Folded, the latest keeps its quote unless it answers the first message. */}
      {line(last, open ? (middle[middle.length - 1] ?? root) : root)}
    </section>
  )
}

// One message inside a reply chain: compact, left-aligned for everyone, a
// quote only when it answers something other than the line above it.
function ChainLine({
  message,
  previous,
  messages,
  agents,
  names,
  onReply,
  onOpenRun,
  onMention,
  hideAsk = false,
  hidePendingCards = false,
}: {
  message: Message
  previous: Message | undefined
  messages: Message[]
  agents: PublicAgent[]
  names: string[]
  onReply: (message: Message) => void
  onOpenRun: (runId: string) => void
  onMention: (name: string) => void
  hideAsk?: boolean
  hidePendingCards?: boolean
}) {
  const fold = useFold(message.text)
  const sum = useSummary(message)
  const row = useRef<HTMLElement>(null)
  if (message.recalled) return <RecalledLine message={message} inChain />
  const author = agents.find((agent) => agent.id === message.authorId)
  const look = seatLook(
    author ?? { name: message.authorName, color: message.authorColor, model: message.authorModel, demo: message.authorDemo },
  )
  const human = message.authorId === "human"
  const reply =
    previous && message.replyTo && message.replyTo !== previous.id
      ? messages.find((item) => item.id === message.replyTo)
      : undefined
  const avatar = <Avatar name={message.authorName} color={look.color} label={look.label} kind={look.kind} size="sm" />
  return (
    <article
      ref={row}
      className={`flex gap-3 px-4 py-3 ${previous ? "border-t border-foreground/8" : ""} ${human ? "bg-primary/[0.05]" : ""}`}
    >
      <div className="w-6 shrink-0 pt-0.5">
        {author ? (
          <MentionAvatar name={author.name} onMention={onMention}>
            {avatar}
          </MentionAvatar>
        ) : (
          avatar
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="font-semibold">{message.authorName}</span>
          {look.kind ? (
            <span className="font-medium" style={{ color: look.color }}>
              {look.kind.label}
            </span>
          ) : null}
          <span className="text-muted-foreground">{clock(message.createdAt)}</span>
        </p>
        {reply ? <Quote message={reply} align="start" /> : null}
        {message.workflow ? (
          <WorkflowCard message={message} messages={messages} agents={agents} />
        ) : message.text ? (
          <div className="mt-0.5">
            {sum.info ? (
              <SummaryLine
                summary={sum.info}
                names={names}
                from={message.authorId}
                open={sum.open}
                onToggle={() => sum.toggle(row.current)}
              >
                <MessageBody text={shown(message, agents)} names={names} from={message.authorId} fold={openFold()} />
              </SummaryLine>
            ) : (
              <MessageBody text={shown(message, agents)} names={names} from={message.authorId} fold={fold} />
            )}
          </div>
        ) : null}
        {message.attachments?.length && !sum.folded ? (
          <MessageFiles files={message.attachments} folded={sum.info ? undefined : folded(fold)} />
        ) : null}
        {message.ask && !hideAsk ? (
          hidePendingCards && message.ask.state === "open" ? (
            <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300">等你回答 · 去「等你定」处理</p>
          ) : (
            <AskCard message={message} />
          )
        ) : null}
        <Reached message={message} />
        <Calls message={message} onOpenRun={onOpenRun} />
        <div className="mt-0.5 -ml-1 flex items-center gap-1">
          {sum.info ? <SummaryButton state={sum} node={() => row.current} /> : <FoldButton fold={fold} />}
          {message.runId ? (
            <button
              type="button"
              className="flex items-center gap-1 rounded-md px-1 text-[0.6875rem] text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => message.runId && onOpenRun(message.runId)}
            >
              <ListTree className="size-3" />
              查看过程
            </button>
          ) : null}
          <button
            type="button"
            className="flex items-center gap-1 rounded-md px-1 text-[0.6875rem] text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => onReply(message)}
            aria-label="回复这条"
          >
            <Reply className="size-3" />
            回复
          </button>
          {message.authorId === "human" ? <RecallButton message={message} /> : null}
        </div>
      </div>
    </article>
  )
}

function Welcome({ onExample }: { onExample: (text: string) => void }) {
  return (
    <div className="frost mb-6 rounded-2xl px-5 py-6">
      <h2 className="text-base font-semibold">一个入口，叫到每一个 AI</h2>
      <p className="mt-1.5 text-sm leading-6 text-muted-foreground">
        Claude、DeepSeek、GPT、Grok、Gemini 各自在自己的软件里跑。它们入座以后，你在这里 @ 谁，房间就去叫醒谁的会话，回答会回到这里。
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        {EXAMPLES.map((example) => (
          <button
            key={example}
            type="button"
            className="pill chip rounded-full px-3 py-1.5 text-left text-xs"
            onClick={() => onExample(example)}
          >
            {example}
          </button>
        ))}
      </div>
    </div>
  )
}

// A seat's avatar in the thread: one click puts @name in the composer.
function MentionAvatar({ name, onMention, children }: { name: string; onMention: (name: string) => void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="block rounded-full transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring active:scale-95"
      title={`@${name}`}
      aria-label={`@${name}`}
      onClick={() => onMention(name)}
    >
      {children}
    </button>
  )
}

export function InterruptedCard({
  message,
  onRewake,
  onOpenRun,
  compact = false,
  projectName,
  onInspect,
}: {
  message: Message
  onRewake: (runId: string) => void
  onOpenRun: (runId: string) => void
  compact?: boolean
  projectName?: string
  onInspect?: () => void
}) {
  const items = message.interrupted ?? []
  if (items.length === 0) return null
  return (
    <div
      className={
        compact
          ? "rounded-2xl border border-amber-500/35 bg-card px-3 py-2.5 text-xs shadow-sm"
          : "my-2 self-center rounded-2xl border border-amber-500/30 bg-amber-500/[0.08] px-4 py-2.5 text-center text-xs leading-5 text-muted-foreground"
      }
    >
      <p className={compact ? "font-medium text-foreground" : ""}>
        {projectName ? (
          <span className="mr-1.5 inline-block rounded bg-foreground/[0.06] px-1.5 py-0.5 text-[0.625rem] leading-4 font-normal text-muted-foreground">
            {projectName}
          </span>
        ) : null}
        {message.text}
      </p>
      {onInspect ? (
        <div className="mt-2 flex justify-end">
          <Button type="button" size="xs" onClick={onInspect}>
            去看
          </Button>
        </div>
      ) : (
        <div className={`mt-2 flex flex-wrap gap-1.5 ${compact ? "" : "justify-center"}`}>
          {items.map((item) =>
            item.resumedAt ? (
              <span key={item.runId} className="inline-flex h-6 items-center gap-1 px-2 text-muted-foreground">
                <Check className="size-3" />
                {item.agentName} 已重新叫醒 · {clock(item.resumedAt)}
              </span>
            ) : (
              <span key={item.runId} className="inline-flex items-center gap-1">
                <Button type="button" size="xs" onClick={() => onRewake(item.runId)}>
                  重新叫醒 {item.agentName}
                </Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => onOpenRun(item.runId)}>
                  过程
                </Button>
              </span>
            ),
          )}
        </div>
      )}
    </div>
  )
}

function MessageRow({
  message,
  previous,
  messages,
  agents,
  names,
  onReply,
  onOpenTask,
  onOpenRun,
  onRewake,
  onMention,
  chat = false,
  hidePendingCards = false,
}: {
  message: Message
  previous?: Message
  messages: Message[]
  agents: PublicAgent[]
  names: string[]
  onReply: (message: Message) => void
  onOpenTask: (taskId: string) => void
  onOpenRun: (runId: string) => void
  onRewake: (runId: string) => void
  onMention: (name: string) => void
  // The front desk: a chat with one AI. Answers in full, no reply links, no
  // line of whom it reached.
  chat?: boolean
  hidePendingCards?: boolean
}) {
  const [watching, setWatching] = useState(false)
  const folding = useFold(message.text)
  const fold = chat ? openFold() : folding
  const gist = useSummary(message)
  const sum = chat ? { ...gist, info: null, folded: false } : gist
  const row = useRef<HTMLElement>(null)

  if (message.recalled) return <RecalledLine message={message} />

  if (message.kind === "system" && message.limited) {
    if (hidePendingCards && isPendingLimited(message)) {
      return (
        <p className="my-2 self-center rounded-2xl border border-amber-500/30 bg-amber-500/[0.08] px-4 py-2 text-center text-xs leading-5 text-muted-foreground">
          {message.text} · 去「等你定」处理
        </p>
      )
    }
    return <LimitedCard message={message} onOpenRun={onOpenRun} />
  }

  if (message.relay?.kind === "batch") return <BatchCard message={message} />
  if (message.relay) return <RelayCard message={message} />

  // The patrol's notes are for the desk's AI, which tells the user itself.
  if (message.risk) return null

  if (message.kind === "system" && message.interrupted?.length) {
    if (hidePendingCards && isPendingInterrupted(message)) {
      return (
        <p className="my-2 self-center rounded-2xl border border-amber-500/30 bg-amber-500/[0.08] px-4 py-2 text-center text-xs leading-5 text-muted-foreground">
          {message.text} · 去「等你定」处理
        </p>
      )
    }
    return <InterruptedCard message={message} onRewake={onRewake} onOpenRun={onOpenRun} />
  }

  if (message.kind === "system") {
    const isFailure = /没成功|失败|网络错误|余额不足|出错/.test(message.text)
    return (
      <div
        className={`my-2 flex max-w-full flex-wrap items-center justify-center gap-2 self-center rounded-full px-3 py-1 text-center text-xs leading-5 ${
          isFailure
            ? "border border-destructive/25 bg-destructive/10 text-destructive dark:text-red-300"
            : "bg-muted text-muted-foreground"
        }`}
      >
        <span className="break-words">{message.text}</span>
        {message.runId ? (
          <button
            type="button"
            onClick={() => message.runId && onOpenRun(message.runId)}
            className={`shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[0.6875rem] font-medium underline-offset-2 hover:underline ${
              isFailure
                ? "bg-destructive/15 text-destructive hover:bg-destructive/25 dark:text-red-200"
                : "bg-background/70 text-foreground hover:bg-background"
            }`}
          >
            查看过程
          </button>
        ) : null}
      </div>
    )
  }

  if (message.kind === "handoff" && message.handoff) {
    const handoff = message.handoff
    return (
      <article className="my-2 rounded-xl border bg-card/85 px-4 py-3">
        <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{handoff.fromName}</span>
          <ArrowRight className="size-3" />
          <span className="font-medium text-foreground">{handoff.toName}</span>
          <span>交接 · {clock(message.createdAt)}</span>
        </p>
        <button
          type="button"
          className="mt-1.5 text-left text-sm font-semibold underline-offset-2 hover:underline disabled:no-underline"
          disabled={!message.taskId}
          onClick={() => message.taskId && onOpenTask(message.taskId)}
        >
          {handoff.taskTitle}
        </button>
        <div className="mt-1 text-muted-foreground">
          <MessageBody text={shown(message, agents)} names={names} from={message.authorId} />
        </div>
      </article>
    )
  }

  const mine = message.authorId === "human"
  const grouped =
    previous !== undefined &&
    previous.kind === "chat" &&
    previous.authorId === message.authorId &&
    message.createdAt - previous.createdAt < 5 * 60_000 &&
    !message.replyTo
  // In a chain the message it answers is usually right above it; quote it
  // only when it isn't.
  const reply =
    !chat && message.replyTo && message.replyTo !== previous?.id
      ? messages.find((item) => item.id === message.replyTo)
      : undefined
  const author = agents.find((agent) => agent.id === message.authorId)
  const look = seatLook(
    author ?? { name: message.authorName, color: message.authorColor, model: message.authorModel, demo: message.authorDemo },
  )

  // Under the bubble, where it can be found however long the message is.
  const replyButton = (
    <button
      type="button"
      className="flex items-center gap-1 rounded-md px-1 text-[0.6875rem] text-muted-foreground hover:bg-muted hover:text-foreground"
      onClick={() => onReply(message)}
      aria-label="回复这条"
    >
      <Reply className="size-3" />
      回复
    </button>
  )

  if (mine) {
    if (message.workflow) {
      return (
        <article className={`flex justify-end ${grouped ? "mt-0.5" : "mt-4"}`}>
          <div className="w-full max-w-[min(100%,44rem)]">
            {reply ? <Quote message={reply} align="end" /> : null}
            <WorkflowCard message={message} messages={messages} agents={agents} />
            {message.attachments?.length ? <MessageFiles files={message.attachments} align="end" folded={folded(fold)} /> : null}
            {chat ? null : <Reached message={message} align="end" />}
            <Calls message={message} align="end" onOpenRun={onOpenRun} />
            <div className="mt-1 flex items-center justify-end gap-2 text-[0.6875rem] text-muted-foreground">
              <RecallButton message={message} />
              {chat ? null : replyButton}
              {!grouped ? <span>{clock(message.createdAt)}</span> : null}
            </div>
          </div>
        </article>
      )
    }
    return (
      <article className={`flex justify-end ${grouped ? "mt-0.5" : "mt-4"}`}>
        <div className="max-w-[min(85%,36rem)]">
          {reply ? <Quote message={reply} align="end" /> : null}
          {message.text ? (
            <div className="bubble mine rounded-2xl rounded-br-md px-3.5 py-2 text-white">
              <MessageBody text={shown(message, agents)} names={names} from={message.authorId} tone="inverse" fold={fold} />
            </div>
          ) : null}
          {message.attachments?.length ? <MessageFiles files={message.attachments} align="end" folded={folded(fold)} /> : null}
          {chat ? null : <Reached message={message} align="end" />}
          <Calls message={message} align="end" onOpenRun={onOpenRun} />
          <div className="mt-1 flex items-center justify-end gap-2 text-[0.6875rem] text-muted-foreground">
            <FoldButton fold={fold} />
            <RecallButton message={message} />
            {chat ? null : replyButton}
            {!grouped ? <span>{clock(message.createdAt)}</span> : null}
          </div>
        </div>
      </article>
    )
  }

  return (
    <article
      ref={row}
      className={`flex gap-3 ${grouped ? "mt-0.5" : "mt-4"}`}
      onPointerEnter={() => setWatching(true)}
      onPointerLeave={() => setWatching(false)}
    >
      <div className="w-8 shrink-0">
        {grouped ? null : author ? (
          <MentionAvatar name={author.name} onMention={onMention}>
            <Avatar name={message.authorName} color={look.color} label={look.label} kind={look.kind} watch={watching} />
          </MentionAvatar>
        ) : (
          <Avatar name={message.authorName} color={look.color} label={look.label} kind={look.kind} watch={watching} />
        )}
      </div>
      <div className="min-w-0 max-w-[min(85%,40rem)]">
        {!grouped ? (
          <p className="mb-1 flex flex-wrap items-baseline gap-x-2 text-xs">
            <span className="font-semibold">{message.authorName}</span>
            {look.kind ? (
              <span className="font-medium" style={{ color: look.color }}>
                {look.kind.label}
              </span>
            ) : message.authorModel ? (
              <span className="text-muted-foreground">{message.authorModel}</span>
            ) : null}
            {message.authorDemo ? <span className="text-muted-foreground">演示</span> : null}
            <span className="text-muted-foreground">{clock(message.createdAt)}</span>
          </p>
        ) : null}
        {reply ? <Quote message={reply} align="start" /> : null}
        {message.text ? (
          <div
            className="bubble rounded-2xl rounded-tl-md bg-card/85 px-3.5 py-2"
            style={{ "--halo": look.color } as CSSProperties}
          >
            {sum.info ? (
              <SummaryLine
                summary={sum.info}
                names={names}
                from={message.authorId}
                open={sum.open}
                onToggle={() => sum.toggle(row.current)}
              >
                <MessageBody text={shown(message, agents)} names={names} from={message.authorId} fold={openFold()} />
              </SummaryLine>
            ) : (
              <MessageBody text={shown(message, agents)} names={names} from={message.authorId} fold={fold} />
            )}
          </div>
        ) : null}
        {message.attachments?.length && !sum.folded ? (
          <MessageFiles files={message.attachments} folded={sum.info ? undefined : folded(fold)} />
        ) : null}
        {message.ask ? (
          hidePendingCards && message.ask.state === "open" ? (
            <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300">等你回答 · 去「等你定」处理</p>
          ) : (
            <AskCard message={message} />
          )
        ) : null}
        {chat ? null : <Reached message={message} />}
        <Calls message={message} onOpenRun={onOpenRun} />
        <div className="mt-1 flex items-center gap-1">
          {sum.info ? <SummaryButton state={sum} node={() => row.current} /> : <FoldButton fold={fold} />}
          {message.runId ? (
            // How it got there: the tool calls of the wake that wrote this.
            <button
              type="button"
              className="flex items-center gap-1 rounded-md px-1 text-[0.6875rem] text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => message.runId && onOpenRun(message.runId)}
            >
              <ListTree className="size-3" />
              查看过程
            </button>
          ) : null}
          {chat ? null : replyButton}
        </div>
      </div>
    </article>
  )
}

// A seat that is working on a reply right now. 「详细」 shows its steps as they
// come; 「摘要」 a bubble that keeps moving until the reply lands in its place,
// with the step it is on and a way into the full log.
// Seats working right now. One shows as its card; two or more fold into one
// bar (who, and a line of what each is doing) that opens to the cards.
// A step that has gone quiet for 10 seconds says how long it has been going.
const QUIET_MS = 10_000

function useNow(on: boolean) {
  const [now, setNow] = useState(0)
  useEffect(() => {
    if (!on) return
    const tick = () => setNow(Date.now())
    const first = window.setTimeout(tick, 0)
    const timer = window.setInterval(tick, 1000)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(timer)
    }
  }, [on])
  return now
}

function liveActivity(agent: PublicAgent) {
  if (agent.status === "blocked" && agent.doing) return agent.doing
  return agent.liveStep || agent.doing || "在想…"
}

function quietFor(agent: PublicAgent, now: number) {
  // 「还没开始回应，已等 …」 already counts by itself.
  if (!agent.stepAt || !now || liveActivity(agent).includes("已等")) return ""
  const ms = now - agent.stepAt
  if (ms < QUIET_MS) return ""
  const sec = Math.floor(ms / 1000)
  return sec < 60 ? `${sec} 秒` : `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, "0")} 秒`
}

function Quiet({ agent, now }: { agent: PublicAgent; now: number }) {
  const text = quietFor(agent, now)
  return text ? <span className="shrink-0 tabular-nums text-amber-700/80 dark:text-amber-300/80">· {text}</span> : null
}

// ---- recall ----

// What was taken back from this page, for 「重新编辑」. Only here: the room
// itself keeps nothing of it.
const recalledHere = new Map<string, string>()

async function recallMessage(message: Message, project: string | null) {
  try {
    const result = await api<{ original: { text: string } }>("/api/v1/recall", {
      project,
      method: "POST",
      body: JSON.stringify({ as: "human", id: message.id }),
    })
    if (result.original.text.trim()) recalledHere.set(message.id, result.original.text)
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "没撤回成功")
  }
}

function RecallButton({ message }: { message: Message }) {
  const project = useProjectId()
  return (
    <button
      type="button"
      className="flex items-center gap-1 rounded-md px-1 text-[0.6875rem] text-muted-foreground hover:bg-muted hover:text-foreground"
      onClick={() => void recallMessage(message, project)}
      aria-label="撤回这条"
    >
      <Undo2 className="size-3" />
      撤回
    </button>
  )
}

function RecalledLine({ message, inChain = false }: { message: Message; inChain?: boolean }) {
  const draft = useProjectDraft()
  const words = recalledHere.get(message.id)
  return (
    <p
      className={`text-center text-xs text-muted-foreground ${inChain ? "px-4 py-2.5" : "my-2 self-center"}`}
    >
      {message.authorId === "human" ? "你" : message.authorName}撤回了一条消息
      {message.recalled ? ` · ${clock(message.recalled.at)}` : ""}
      {words ? (
        <button
          type="button"
          className="ml-1.5 font-medium text-primary underline-offset-2 hover:underline"
          onClick={() => draft?.setText(words)}
        >
          重新编辑
        </button>
      ) : null}
    </p>
  )
}

// While a long message is folded, its attachments fold with it.
function folded(fold: { long: boolean; open: boolean; toggle: () => void }) {
  return fold.long && !fold.open ? fold.toggle : undefined
}

// Seats that were busy when this called them and got it in the middle of
// their run (lib/summon.ts takeQueued), not after it.
function Reached({ message, align = "start" }: { message: Message; align?: "start" | "end" }) {
  const list = message.reached
  if (!list?.length) return null
  const names = list.map((item) => item.name).join("、")
  return (
    <p
      className={`mt-1 flex animate-in items-center gap-1 text-[0.6875rem] text-emerald-700 duration-300 fade-in dark:text-emerald-400 ${
        align === "end" ? "justify-end" : ""
      }`}
      title={`${names} 正在干活，这条在它这一轮中途就送进去了，不用等它做完`}
    >
      <Zap className="size-3" />
      已送到正在干活的 {names}
    </p>
  )
}

// What became of this message's call to each seat it woke, or tried to
// (Message.calls). The room writes it as it happens (lib/summon.ts); nothing
// here is worked out from other signs. A seat that answered is left out: its
// answer is in the room. So the line only shows while a call is on its way,
// or when it never got an answer.
const CALL_LOOK: Record<CallState, { text: string; tone: "going" | "wrong" | "flat" }> = {
  queued: { text: "排着队", tone: "going" },
  held: { text: "已送到", tone: "going" },
  started: { text: "开始了", tone: "going" },
  picked: { text: "在做", tone: "going" },
  answered: { text: "已回答", tone: "flat" },
  silent: { text: "跑完了没说话", tone: "flat" },
  retrying: { text: "重试中", tone: "going" },
  failed: { text: "没叫成", tone: "wrong" },
  stopped: { text: "你停了", tone: "flat" },
  cut: { text: "中途断了", tone: "wrong" },
  dropped: { text: "撤掉了", tone: "flat" },
}

const CALL_TONE = {
  going: "text-sky-700 dark:text-sky-300",
  wrong: "text-red-600 dark:text-red-400",
  flat: "text-muted-foreground",
}

function Calls({
  message,
  align = "start",
  onOpenRun,
}: {
  message: Message
  align?: "start" | "end"
  onOpenRun: (runId: string) => void
}) {
  if (message.recalled) return null
  // Handed over mid-run: the line above already says so.
  const reached = new Set((message.reached ?? []).map((item) => item.id))
  const list = (message.calls ?? []).filter(
    (call) => call.state !== "answered" && !(call.state === "picked" && reached.has(call.id)),
  )
  if (list.length === 0) return null
  return (
    <p
      data-calls
      className={`mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[0.6875rem] leading-4 ${align === "end" ? "justify-end" : ""}`}
    >
      {list.map((call) => {
        const look = CALL_LOOK[call.state]
        // Taken by the seat itself (its wait loop, its terminal): no wake of
        // the room's to watch, so not "working".
        // A retry's note starts with which try it is: 「1/2，网络错误，20 秒后再叫：…」.
        const text =
          call.state === "picked" && !call.runId
            ? "已取走"
            : call.state === "held" && (call.note?.includes("MCP") || call.note?.includes("等它来取"))
              ? "等它取"
              : call.state === "retrying"
                ? `${look.text} ${call.note?.match(/^\d+\/\d+/)?.[0] ?? ""}`.trim()
                : look.text
        const why =
          call.state === "failed" && call.note
            ? `：${call.note.length > 64 ? `${call.note.slice(0, 64)}…` : call.note}`
            : call.state === "retrying" && call.note
              ? `（网络错误）`
              : ""
        const title = [call.note, clock(call.at)].filter(Boolean).join(" · ")
        if (call.runId) {
          return (
            <button
              key={call.id}
              type="button"
              onClick={() => call.runId && onOpenRun(call.runId)}
              className={`${CALL_TONE[look.tone]} cursor-pointer text-left underline decoration-current/35 underline-offset-2 hover:decoration-current`}
              title={title ? `${title}（点击查看过程）` : "点击查看过程"}
            >
              {call.name} {text}
              {why}
            </button>
          )
        }
        return (
          <span key={call.id} className={CALL_TONE[look.tone]} title={title}>
            {call.name} {text}
            {why}
          </span>
        )
      })}
    </p>
  )
}

// Seats whose run just ended stay a moment longer, so their card can fold
// away instead of vanishing (`.live-leave`).
const LEAVE_MS = 1450

function useLeaving(agents: PublicAgent[]) {
  const key = agents.map((agent) => agent.id).join(" ")
  const [seen, setSeen] = useState({ key, agents })
  const [gone, setGone] = useState<PublicAgent[]>([])
  if (seen.key !== key) {
    const still = new Set(agents.map((agent) => agent.id))
    const left = seen.agents.filter((agent) => !still.has(agent.id))
    setSeen({ key, agents })
    if (left.length) setGone((list) => [...list.filter((agent) => !still.has(agent.id)), ...left])
    else if (gone.some((agent) => still.has(agent.id))) setGone((list) => list.filter((agent) => !still.has(agent.id)))
  } else if (agents.some((agent, index) => agent !== seen.agents[index])) {
    // Same seats, fresher data: keep the last look of each for when it leaves.
    setSeen({ key, agents })
  }
  useEffect(() => {
    if (gone.length === 0) return
    const timer = window.setTimeout(() => setGone([]), LEAVE_MS)
    return () => window.clearTimeout(timer)
  }, [gone])
  return gone
}

function Leaving({ leaving, color, children }: { leaving: boolean; color: string; children: ReactNode }) {
  return (
    <div
      className={`live-slot ${leaving ? "live-leave" : ""}`}
      style={{ "--halo": color } as CSSProperties}
      aria-hidden={leaving || undefined}
    >
      <div>
        {children}
        {leaving ? <i className="live-line" aria-hidden /> : null}
      </div>
    </div>
  )
}

// The bubble's width follows what it says: a hidden copy at its natural width
// is measured, and the bubble eases to that.
function useNaturalWidth() {
  const [node, measure] = useState<HTMLElement | null>(null)
  const [width, setWidth] = useState<number>()
  useEffect(() => {
    if (!node) return
    const update = () => setWidth(Math.ceil(node.getBoundingClientRect().width))
    const observer = new ResizeObserver(update)
    observer.observe(node)
    update()
    return () => observer.disconnect()
  }, [node])
  return { measure, width }
}

// Debug menu → a made-up seat runs through a short, a long and a short step,
// then finishes, so the card's width easing and its exit can be watched.
export const LIVE_DEMO = "bench-live-demo"
const DEMO_STEPS = ["读 thread.tsx", "跑 npx tsc --noEmit -p . && npx eslint app components lib scripts", "写回复"]
const DEMO_STEP_MS = 1800

function useLiveDemo() {
  const [step, setStep] = useState(-1)
  useEffect(() => {
    const timers: number[] = []
    const play = () => {
      timers.splice(0).forEach((timer) => window.clearTimeout(timer))
      setStep(0)
      for (let index = 1; index <= DEMO_STEPS.length; index++) {
        timers.push(window.setTimeout(() => setStep(index < DEMO_STEPS.length ? index : -1), index * DEMO_STEP_MS))
      }
    }
    window.addEventListener(LIVE_DEMO, play)
    return () => {
      window.removeEventListener(LIVE_DEMO, play)
      timers.forEach((timer) => window.clearTimeout(timer))
    }
  }, [])
  // One object per step: the exit keeps comparing seats by identity.
  return useMemo(() => (step < 0 ? null : demoAgent(DEMO_STEPS[step])), [step])
}

function demoAgent(doing: string): PublicAgent {
  const startedAt = Date.now()
  return {
    id: "demo-live",
    name: "演示",
    model: "",
    role: "",
    strengths: [],
    status: "working",
    doing,
    color: "oklch(0.65 0.15 160)",
    demo: true,
    agentName: "demo",
    hasSession: false,
    callable: false,
    standby: false,
    runStartedAt: startedAt,
    stepAt: startedAt,
    createdAt: startedAt,
    lastSeenAt: startedAt,
  }
}

function LiveDrawer({
  agents: real,
  onOpenRun,
  onStop,
  onModel,
  onMention,
  desk = false,
}: {
  agents: PublicAgent[]
  onOpenRun: (runId: string) => void
  onStop?: (agent: PublicAgent) => void
  onModel?: (agent: PublicAgent) => void
  onMention: (name: string) => void
  // The front desk: its seat only reads, so no 「给全权」.
  desk?: boolean
}) {
  const [open, setOpen] = useState(false)
  const demo = useLiveDemo()
  const agents = demo ? [...real, demo] : real
  const now = useNow(agents.length > 0)
  const gone = useLeaving(agents)
  // Leaving cards keep their place and their element (same key, same
  // wrapper), so the exit plays on what was on screen.
  const leavingIds = new Set(gone.map((agent) => agent.id))
  const runs = [...agents, ...gone]
    .sort((a, b) => (a.runStartedAt ?? 0) - (b.runStartedAt ?? 0))
    .map((agent) => (
      <Leaving key={agent.id} leaving={leavingIds.has(agent.id)} color={seatLook(agent).color}>
        <LiveRun agent={agent} onOpenRun={onOpenRun} onStop={onStop} onModel={onModel} onMention={onMention} desk={desk} />
      </Leaving>
    ))
  if (agents.length === 0 && gone.length === 0) return null
  if (agents.length <= 1) return <>{runs}</>
  return (
    <section className="mt-4">
      <button
        type="button"
        className="bubble working flex w-full max-w-[min(100%,40rem)] items-center gap-3 rounded-2xl bg-card/85 px-3 py-2 text-left"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="flex shrink-0 -space-x-2">
          {agents.slice(0, 4).map((agent) => {
            const look = seatLook(agent)
            return (
              <span key={agent.id} className="rounded-full ring-2 ring-card">
                <Avatar name={agent.name} color={look.color} label={look.label} kind={look.kind} size="sm" />
              </span>
            )
          })}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-semibold">
            {agents.length} 个在做
            <span className="ml-1.5 font-normal text-muted-foreground">{open ? "点这里收起" : "点开看各自的进度"}</span>
          </span>
          {/* The first two say what they are on; the rest only count. */}
          <span className="flex min-w-0 gap-2 text-xs text-muted-foreground">
            {agents.slice(0, 2).map((agent) => (
              <span key={agent.id} className="flex min-w-0 max-w-1/2 gap-1">
                <span className="min-w-0 truncate">
                  <span className="font-medium text-foreground/80">{agent.name}</span>：{liveActivity(agent)}
                </span>
                <Quiet agent={agent} now={now} />
              </span>
            ))}
            {agents.length > 2 ? <span className="shrink-0">等 {agents.length} 个</span> : null}
          </span>
        </span>
        <span className="typing shrink-0" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <ChevronDown className={`size-4 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      <Reveal open={open}>{runs}</Reveal>
    </section>
  )
}

type LiveModelCatalog = {
  models: { id: string; label: string; note?: string }[]
  fallback: string | null
  efforts?: string[]
  speeds?: string[]
}
const liveCatalogCache = new Map<string, LiveModelCatalog>()

const QUICK_SPEED_LABEL: Record<string, string> = {
  fast: "Fast",
  ultrafast: "Ultrafast",
  off: "标准",
}

function LiveModelTag({
  agent,
  color,
  onOpenFull,
}: {
  agent: PublicAgent
  color: string
  onOpenFull?: (agent: PublicAgent) => void
}) {
  const model = (agent.modelPick || agent.model || "").trim()
  const effort = agent.effortPick?.trim() || ""
  const speed = agent.speedPick || ""
  const editable = Boolean(agent.agentName && !agent.demo)
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [loaded, setLoaded] = useState<{ kind: string; catalog: LiveModelCatalog } | null>(null)
  const catalog = liveCatalogCache.get(agent.agentName) ?? (loaded?.kind === agent.agentName ? loaded.catalog : null)
  const loading = open && !catalog
  const [saving, setSaving] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open || !agent.agentName) return
    const kind = agent.agentName
    if (liveCatalogCache.has(kind)) return
    let stop = false
    api<LiveModelCatalog>(`/api/v1/models?kind=${encodeURIComponent(kind)}`)
      .then((data) => {
        liveCatalogCache.set(kind, data)
        if (!stop) setLoaded({ kind, catalog: data })
      })
      .catch(() => {
        if (!stop) setLoaded({ kind, catalog: { models: [], fallback: null, efforts: [], speeds: [] } })
      })
    return () => {
      stop = true
    }
  }, [open, agent.agentName])

  useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      close()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close()
    }
    window.addEventListener("pointerdown", onPointerDown, true)
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("resize", close)
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true)
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("resize", close)
    }
  }, [open])

  if (!model || model === "未填模型") return null

  const isUltra = speed === "ultrafast"
  const isFast = speed === "fast" || isUltra
  const speedNote = isUltra ? "Ultrafast" : speed === "fast" ? "Fast" : speed === "off" ? "标准速度" : ""
  const tip = [
    model,
    effort ? `思考强度 ${effort}` : "",
    speedNote,
    editable ? "点击切换（下一轮生效）" : "",
  ]
    .filter(Boolean)
    .join(" / ")

  const toggleOpen = () => {
    if (!editable) return
    if (open) {
      setOpen(false)
      return
    }
    const rect = triggerRef.current?.getBoundingClientRect()
    if (rect) {
      const width = 272
      const estHeight = 320
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8))
      const below = rect.bottom + 6
      const top = below + estHeight > window.innerHeight - 8 ? Math.max(8, rect.top - estHeight - 6) : below
      setPos({ left, top })
    }
    setLoaded(null)
    setOpen(true)
  }

  const applyChange = async (patch: { model?: string | null; effort?: string | null; speed?: string | null }) => {
    if (saving) return
    const nextModel = patch.model !== undefined ? patch.model : (agent.modelPick ?? null)
    const nextEffort = patch.effort !== undefined ? patch.effort : (agent.effortPick ?? null)
    const nextSpeed = patch.speed !== undefined ? patch.speed : (agent.speedPick ?? null)
    setSaving(true)
    try {
      await api(`/api/v1/agents/${agent.id}`, {
        method: "POST",
        body: JSON.stringify({
          as: "human",
          action: "model",
          model: nextModel,
          effort: nextEffort,
          speed: nextSpeed,
          window: agent.windowPick ?? null,
          compactPct: agent.compactPct ?? null,
        }),
      })
      toast.success("已切换，下一轮生效")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "切换失败")
    } finally {
      setSaving(false)
    }
  }

  const badgeInner = (
    <>
      {isFast ? (
        <Zap
          aria-hidden
          className={`size-2.5 shrink-0 fill-current ${isUltra ? "text-amber-500 dark:text-amber-400" : ""}`}
          style={isUltra ? undefined : { color }}
        />
      ) : (
        <span aria-hidden className="size-1.5 shrink-0 rounded-full opacity-85" style={{ backgroundColor: color }} />
      )}
      <span className="truncate">{model}</span>
      {effort ? (
        <>
          <span
            aria-hidden
            className="mx-0.5 h-2.5 w-px shrink-0"
            style={{ backgroundColor: `color-mix(in srgb, ${color} 30%, transparent)` }}
          />
          <span className="shrink-0 text-[0.625rem] font-normal text-muted-foreground">{effort}</span>
        </>
      ) : null}
      {editable ? <ChevronDown aria-hidden className={`size-2.5 shrink-0 opacity-60 transition-transform ${open ? "rotate-180" : ""}`} /> : null}
    </>
  )

  const badgeStyle: CSSProperties = {
    backgroundColor: `color-mix(in srgb, ${color} ${open ? "18%" : "11%"}, transparent)`,
    borderColor: `color-mix(in srgb, ${color} ${open ? "44%" : "28%"}, transparent)`,
  }

  if (!editable) {
    return (
      <span
        title={tip}
        className="inline-flex max-w-[18rem] items-center gap-1 rounded-md border px-1.5 py-px text-[0.6875rem] leading-4 font-medium tracking-[-0.01em] text-foreground/85 select-none"
        style={badgeStyle}
      >
        {badgeInner}
      </span>
    )
  }

  const models = catalog?.models ?? []
  const efforts = catalog?.efforts ?? []
  const speeds = catalog?.speeds ?? []
  const fallbackName = catalog?.fallback?.replace(/^[\w-]+:/, "")
  const curModel = agent.modelPick ?? ""

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        title={tip}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={toggleOpen}
        className="inline-flex max-w-[18rem] cursor-pointer items-center gap-1 rounded-md border px-1.5 py-px text-[0.6875rem] leading-4 font-medium tracking-[-0.01em] text-foreground/85 transition-[background-color,border-color] select-none hover:text-foreground"
        style={badgeStyle}
      >
        {badgeInner}
      </button>
      {open && pos && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={panelRef}
              style={{ left: pos.left, top: pos.top }}
              className="fixed z-50 w-68 overflow-hidden rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-lg"
            >
              <div className="mb-1.5 flex items-center justify-between px-1">
                <span className="text-[0.6875rem] font-medium text-foreground">快速切换</span>
                <span className="text-[0.625rem] text-muted-foreground">
                  {saving ? "保存中…" : "下一轮生效"}
                </span>
              </div>

              {loading && !catalog ? (
                <div className="flex items-center gap-1.5 px-1 py-3 text-xs text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" />
                  读取模型列表…
                </div>
              ) : (
                <div className="space-y-2">
                  <div>
                    <div className="mb-1 px-1 text-[0.625rem] font-medium text-muted-foreground">模型</div>
                    <div className="max-h-36 space-y-0.5 overflow-y-auto pr-0.5">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void applyChange({ model: null })}
                        className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-accent disabled:opacity-50 ${
                          curModel === "" ? "bg-accent/70 font-medium text-foreground" : "text-foreground/85"
                        }`}
                      >
                        <span className="truncate">{fallbackName ? `默认（${fallbackName}）` : "默认（随客户端）"}</span>
                        {curModel === "" ? <Check className="size-3 shrink-0 text-primary" /> : null}
                      </button>
                      {models.map((item) => {
                        const active = curModel === item.id
                        return (
                          <button
                            key={item.id}
                            type="button"
                            disabled={saving}
                            onClick={() => void applyChange({ model: item.id })}
                            className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-accent disabled:opacity-50 ${
                              active ? "bg-accent/70 font-medium text-foreground" : "text-foreground/85"
                            }`}
                          >
                            <span className="truncate">{item.label}</span>
                            {active ? <Check className="size-3 shrink-0 text-primary" /> : null}
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  {efforts.length > 0 ? (
                    <div className="border-t border-border/70 pt-2">
                      <div className="mb-1 px-1 text-[0.625rem] font-medium text-muted-foreground">思考强度</div>
                      <div className="flex flex-wrap gap-1 px-0.5">
                        {["", ...efforts].map((lv) => {
                          const active = effort === lv
                          return (
                            <button
                              key={lv || "__default"}
                              type="button"
                              disabled={saving}
                              onClick={() => void applyChange({ effort: lv || null })}
                              className={`cursor-pointer rounded-md border px-2 py-0.5 text-[0.6875rem] transition-colors disabled:opacity-50 ${
                                active
                                  ? "border-primary/50 bg-primary/15 font-medium text-foreground"
                                  : "border-border/80 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                              }`}
                            >
                              {lv || "默认"}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ) : null}

                  {speeds.length > 0 ? (
                    <div className="border-t border-border/70 pt-2">
                      <div className="mb-1 px-1 text-[0.625rem] font-medium text-muted-foreground">快速模式</div>
                      <div className="flex flex-wrap gap-1 px-0.5">
                        {["", ...speeds].map((sp) => {
                          const active = speed === sp
                          return (
                            <button
                              key={sp || "__default"}
                              type="button"
                              disabled={saving}
                              onClick={() => void applyChange({ speed: sp || null })}
                              className={`cursor-pointer rounded-md border px-2 py-0.5 text-[0.6875rem] transition-colors disabled:opacity-50 ${
                                active
                                  ? sp === "ultrafast"
                                    ? "border-amber-500/50 bg-amber-500/15 font-medium text-amber-700 dark:text-amber-300"
                                    : "border-primary/50 bg-primary/15 font-medium text-foreground"
                                  : "border-border/80 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                              }`}
                            >
                              {sp ? (QUICK_SPEED_LABEL[sp] ?? sp) : "默认"}
                            </button>
                          )
                        })}
                      </div>
                      <p className="mt-1 px-1 text-[0.625rem] leading-4 text-muted-foreground">
                        {agent.agentName === "claude"
                          ? "需 API / 积分余额（按额外用量计费）"
                          : speed === "ultrafast"
                            ? "消耗更多额度；仅 $200/$500 订阅可用，无权限将自动降级"
                            : "可能消耗更多额度；Ultrafast 仅 $200/$500 订阅可用"}
                      </p>
                    </div>
                  ) : null}

                  {onOpenFull ? (
                    <div className="border-t border-border/70 pt-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false)
                          onOpenFull(agent)
                        }}
                        className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-[0.6875rem] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        <SlidersHorizontal className="size-3 shrink-0" />
                        <span>更多设置（自定义模型 / 上下文）…</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}

function LiveRun({
  agent,
  onOpenRun,
  onStop,
  onModel,
  onMention,
  desk = false,
}: {
  agent: PublicAgent
  onOpenRun: (runId: string) => void
  onStop?: (agent: PublicAgent) => void
  onModel?: (agent: PublicAgent) => void
  onMention: (name: string) => void
  desk?: boolean
}) {
  const look = seatLook(agent)
  const now = useNow(true)
  const { measure, width } = useNaturalWidth()
  const activity = liveActivity(agent)
  const bubbleTitle = agent.doing && agent.doing !== activity ? `总计划：${agent.doing}（点击查看过程）` : "查看过程"
  // Twice: once to show (it truncates when there's no room), once unseen at
  // its natural width to measure.
  const inside = (shown: boolean) => (
    <>
      <span className="typing shrink-0" aria-hidden>
        <i />
        <i />
        <i />
      </span>
      <span
        key={shown ? activity : undefined}
        className={`min-w-0 truncate text-sm text-muted-foreground ${shown ? "animate-in duration-300 fade-in" : ""}`}
      >
        {activity}
      </span>
      <span className="shrink-0 text-sm">
        <Quiet agent={agent} now={now} />
      </span>
      {/* Room for the stop button, which sits outside this (a button can't
          hold a button); only in the unseen copy that measures. */}
      {shown ? null : <span className="size-7 shrink-0" />}
    </>
  )
  return (
    <article className="mt-4 flex animate-in gap-3 duration-300 fade-in slide-in-from-bottom-1">
      <div className="w-8 shrink-0">
        <MentionAvatar name={agent.name} onMention={onMention}>
          <Avatar name={agent.name} color={look.color} label={look.label} kind={look.kind} status="working" />
        </MentionAvatar>
      </div>
      <div className="min-w-0 max-w-[min(85%,40rem)] flex-1">
        <div className="mb-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs">
          <span className="font-semibold">{agent.name}</span>
          <LiveModelTag agent={agent} color={look.color} onOpenFull={onModel} />
          {desk ? null : <FullAccessToggle agent={agent} />}
        </div>
        {/* The bubble opens the process; the square at its end stops the run
            (it used to be an icon that opened the process too). */}
        <div
          className={`bubble working relative flex max-w-full items-center rounded-2xl rounded-tl-md bg-card/85 transition-[width] duration-300 ease-out motion-reduce:transition-none ${
            width ? "" : "w-fit"
          }`}
          style={{ "--halo": look.color, width } as CSSProperties}
        >
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2.5 self-stretch rounded-l-2xl rounded-tl-md py-2.5 pr-2.5 pl-3.5 text-left"
            title={bubbleTitle}
            onClick={() => agent.runId && onOpenRun(agent.runId)}
          >
            {inside(true)}
          </button>
          {onStop && !agent.demo ? (
            <button
              type="button"
              className="mr-2 grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-red-500/15 hover:text-red-600 dark:hover:text-red-400"
              title="停止：停掉这次叫醒，排在后面的也一起取消"
              aria-label={`停下 ${agent.name}`}
              onClick={() => onStop(agent)}
            >
              <Square className="size-3 fill-current" />
            </button>
          ) : (
            <span className="mr-2 size-7 shrink-0" />
          )}
          <span
            ref={measure}
            className="pointer-events-none invisible absolute top-0 left-0 flex w-max items-center gap-2.5 py-2.5 pr-2 pl-3.5"
            aria-hidden
          >
            {inside(false)}
          </span>
        </div>
      </div>
    </article>
  )
}

function Quote({ message, align }: { message: Message; align: "start" | "end" }) {
  return (
    <p
      className={`mb-1 line-clamp-1 border-l-2 pl-2 text-xs text-muted-foreground ${align === "end" ? "ml-auto" : ""}`}
    >
      回复 {message.authorName}：{previewText(message)}
    </p>
  )
}

// What a message reads as on the page. A verdict names the task's owner by
// its current seat name, looked up from the id it carries.
function shown(message: Message, agents: PublicAgent[]) {
  const owner = message.verdict?.ownerId
  if (!owner) return message.text
  const name = agents.find((agent) => agent.id === owner)?.name
  return name ? `${message.text}（负责人 ${name}）` : message.text
}

