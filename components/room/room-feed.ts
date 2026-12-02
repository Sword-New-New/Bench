"use client"

import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { api, inOpenProject, setOpenProject } from "@/components/room/api"
import type { RoomSnapshot } from "@/lib/types"

type Version = { rev: number; order: number }
type Packet = { room: RoomSnapshot; order: number }
type View = { id: string | null; room: RoomSnapshot | null; versions: Record<string, Version> }
export const initialView: View = { id: null, room: null, versions: {} }

// Equal revisions can carry a changed presence or queue status. A GET or
// prefetch started before a newer stream update must not undo that update.
export function receiveRoom(view: View, requested: string, { room, order }: Packet): View {
  if (view.id !== requested || room.project.id !== requested) return view
  const last = view.versions[requested]
  if (last && (room.rev < last.rev || (room.rev === last.rev && order <= last.order))) return view
  return { id: requested, room, versions: { ...view.versions, [requested]: { rev: room.rev, order } } }
}

export function selectRoom(view: View, id: string | null, prefetched?: Packet): View {
  const next = view.id === id ? view : { ...view, id, room: null }
  return id && prefetched ? receiveRoom(next, id, prefetched) : next
}

export function useRoomFeed() {
  const [view, setView] = useState(initialView)
  const [connection, setConnection] = useState<{ id: string; live: boolean; error: string | null } | null>(null)
  const sequence = useRef(0)
  const current = useRef(view)
  const pick = useRef(0)
  const ahead = useRef(new Map<string, { at: number; snapshot: Promise<Packet> }>())
  const pullRef = useRef<{ id: string; pull: () => void } | null>(null)
  useLayoutEffect(() => {
    current.current = view
    setOpenProject(view.id)
  }, [view])

  const syncSelection = useCallback((choose: (id: string | null) => string | null) => {
    setView((prev) => selectRoom(prev, choose(prev.id)))
  }, [])
  const fetchRoom = useCallback(async (project: string, order = ++sequence.current) => {
    const room = await api<RoomSnapshot>("/api/v1/room", { project })
    return { room, order }
  }, [])
  const prefetch = useCallback((id: string) => {
    const kept = ahead.current.get(id)
    if (kept && Date.now() - kept.at < 4000) return kept.snapshot
    const snapshot = fetchRoom(id)
    ahead.current.set(id, { at: Date.now(), snapshot })
    snapshot.catch(() => {
      if (ahead.current.get(id)?.snapshot === snapshot) ahead.current.delete(id)
    })
    return snapshot
  }, [fetchRoom])
  const open = useCallback((id: string, then?: () => void) => {
    const ticket = ++pick.current
    const go = (snapshot?: Packet) => {
      if (ticket !== pick.current) return
      ahead.current.delete(id)
      startTransition(() => {
        then?.()
        setView((prev) => ticket === pick.current ? selectRoom(prev, id, snapshot) : prev)
      })
    }
    if (id === current.current.id) {
      go()
      return
    }
    prefetch(id).then(go, () => go())
  }, [prefetch])

  useEffect(() => {
    const id = view.id
    if (!id) return
    let stopped = false
    let streaming = false
    let lastResponse = 0
    const active = () => !stopped && current.current.id === id
    const status = (live: boolean, error?: string | null) => {
      setConnection((prev) => {
        const detail = error === undefined && prev?.id === id ? prev.error : (error ?? null)
        return prev?.id === id && prev.live === live && prev.error === detail ? prev : { id, live, error: detail }
      })
    }
    const receive = (packet: Packet) => {
      if (!active() || packet.room.project.id !== id) return
      setView((prev) => receiveRoom(prev, id, packet))
      if (packet.order >= lastResponse) {
        lastResponse = packet.order
        status(true, null)
      }
    }
    const pull = () => {
      if (!active()) return
      const order = ++sequence.current
      fetchRoom(id, order).then(receive).catch((err: unknown) => {
        if (!active() || order < lastResponse) return
        lastResponse = order
        status(false, err instanceof Error ? err.message : "房间没有打开")
      })
    }
    pullRef.current = { id, pull }
    if (!current.current.room) pull()
    const poll = setInterval(() => { if (!streaming) pull() }, 4000)
    const source = new EventSource(inOpenProject("/api/v1/stream", id))
    source.onopen = () => { streaming = true }
    source.onmessage = (event) => {
      if (!active()) return
      try {
        receive({ room: JSON.parse(event.data) as RoomSnapshot, order: ++sequence.current })
        streaming = true
      } catch {
        status(false)
      }
    }
    source.onerror = () => {
      if (!active()) return
      streaming = false
      status(false)
    }
    return () => {
      stopped = true
      clearInterval(poll)
      source.close()
      pullRef.current = null
    }
  }, [view.id, fetchRoom])

  const refresh = useCallback((project = current.current.id) => {
    const active = pullRef.current
    if (active && active.id === project) active.pull()
  }, [])

  const visible = connection?.id === view.id ? connection : null
  return { actual: view.room, projectId: view.id, live: visible?.live ?? false, error: visible?.error ?? null, open, prefetch, syncSelection, refresh }
}
