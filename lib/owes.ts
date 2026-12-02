import type { Call, Message, PublicAgent, SeatOwes, Task } from "@/lib/types"

type ContinueWokenReader = (seatId: string, tasks: Task[], nonRoomCallIds: string[]) => SeatOwes["woken"]
type OwesGlobal = typeof globalThis & { __benchContinueWoken?: ContinueWokenReader }

export function registerContinueWoken(fn: ContinueWokenReader) {
  ;(globalThis as OwesGlobal).__benchContinueWoken = fn
}

// Seats that have stopped with work still on them. A seat that stops on
// purpose says why (a to-do marked 卡住, a question to the user, a to-do
// waiting for the user's sign-off); one that just went quiet is what this
// finds. Worked out when the snapshot is made and never stored.
//
// Quiet means the room has no sign of it working: no wake running, nothing
// queued for it, not in a wait loop, not in a terminal, not saying it works.
// A seat the room is unsure about gets no verdict either way.
//
// What it owes:
//   - to-dos it owns that are 待接 or 在做 and wait on nobody else;
//   - failed/cut calls until the seat actually gets those messages.

// Existing seats predate message-specific receipts. Freeze their previous
// confirmed progress once so new unrelated turns cannot settle old calls.
export function legacySettledCallSeq(seatId: string, messages: Message[]): number {
  let maxSeq = 0
  for (const message of messages) {
    if (message.recalled) continue
    if (message.authorId === seatId && message.seq > maxSeq) {
      maxSeq = message.seq
      continue
    }
    const call = message.calls?.find((item) => item.id === seatId)
    if (call && (call.state === "answered" || call.state === "silent" || (call.state === "picked" && !call.runId)) && message.seq > maxSeq) {
      maxSeq = message.seq
    }
  }
  return maxSeq
}

type LegacyDelivery = { wokeAt?: number; legacySettledSeq?: number }

export function isOwedCall(message: Message, call: Call, legacy?: LegacyDelivery): boolean {
  return (call.state === "failed" || call.state === "cut") &&
    call.at > (legacy?.wokeAt ?? 0) && message.seq > (legacy?.legacySettledSeq ?? 0) &&
    !message.inboxReadBy?.includes(call.id) && !message.reached?.some((seat) => seat.id === call.id)
}

export function owesOf(
  seats: { seat: PublicAgent; legacy?: LegacyDelivery }[],
  tasks: Task[],
  messages: Message[],
  openAsks: Message[] = [],
) {
  const found = new Map<string, SeatOwes>()
  const asking = new Set<string>()
  for (const message of [...openAsks, ...messages]) {
    if (message.ask?.state === "open" && !message.recalled) asking.add(message.authorId)
  }
  for (const { seat, legacy } of seats) {
    if (seat.demo || seat.runId || seat.retry || seat.standby || seat.terminal || seat.queuedCount || seat.unsure !== undefined) continue
    if (seat.status === "working" || seat.status === "blocked") continue
    // It asked the user something: the next move is the user's.
    if (asking.has(seat.id)) continue

    const owed = owedTasks(seat.id, tasks)
    const calls: SeatOwes["calls"] = []
    const nonRoomCallIds: string[] = []
    for (const message of messages) {
      if (message.recalled) continue
      const call = message.calls?.find((item) => item.id === seat.id)
      if (!call || !isOwedCall(message, call, legacy)) continue
      calls.push({ messageId: message.id, from: message.authorName, state: call.state, at: call.at })
      if (message.authorId !== "room") nonRoomCallIds.push(message.id)
    }
    if (owed.length === 0 && calls.length === 0) continue

    const latest = Math.max(0, ...owed.map((task) => task.updatedAt), ...calls.map((call) => call.at))
    const builtCalls = calls.slice(-5)
    const woken = (globalThis as OwesGlobal).__benchContinueWoken?.(seat.id, owed, nonRoomCallIds)
    found.set(seat.id, {
      since: Math.max(seat.lastSeenAt, seat.ranUntil ?? 0, latest),
      tasks: owed.slice(0, 5).map((task) => {
        return { id: task.id, title: task.title, step: stepOf(task) }
      }),
      calls: builtCalls,
      ...(woken ? { woken } : {}),
    })
  }
  return found
}

// The to-dos a seat owns that are 待接 or 在做 and wait on nobody else: not
// sent for the user's sign-off, not marked 卡住 (that status is neither).
// The same test tells a seat what it still owes when it is woken (lib/summon.ts).
export function owedTasks(seatId: string, tasks: Task[]) {
  return tasks.filter(
    (task) =>
      task.ownerId === seatId &&
      (task.status === "open" || task.status === "doing") &&
      // Asked for review: the user's now. Only the sign-off left but never
      // asked for (awaitingReview counts it as waiting) is still the
      // owner's: to say how to see it work and ask; nothing checks it before.
      task.review?.state !== "waiting",
  )
}

// Where a to-do is: the step being done, or else the next one to do.
export function stepOf(task: Task) {
  return (task.steps?.find((item) => item.state === "doing") ?? task.steps?.find((item) => item.state === "todo"))?.text
}
