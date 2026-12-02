import { api } from "@/components/room/api"
import type { Attachment, Message } from "@/lib/types"

export type Pending = Attachment & {
  // A pasted image shows from memory before it is sent.
  preview?: string
  uploading?: boolean
}

export type Draft = { text: string; reply: Message | null; files: Pending[]; sending: boolean; workflowId: string | null }
const empty: Draft = { text: "", reply: null, files: [], sending: false, workflowId: null }

// Only the composer subscribes. Event handlers retain the draft for the
// project that started their upload or send, even after navigating away.
export function createDraft(project: string) {
  let value = empty
  const listeners = new Set<() => void>()
  function replace(next: Draft) {
    if (value.text === next.text && value.reply === next.reply && value.files === next.files && value.sending === next.sending && value.workflowId === next.workflowId) return
    if (next.files !== value.files) {
      for (const item of value.files) {
        if (item.preview && !next.files.some((file) => file.preview === item.preview)) URL.revokeObjectURL(item.preview)
      }
    }
    value = next
    for (const listener of listeners) listener()
  }
  return {
    project,
    get: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setWorkflow(workflowId: string | null) { replace({ ...value, workflowId }) },
    setText(text: string) { replace({ ...value, text }) },
    setReply(reply: Message | null) { replace({ ...value, reply }) },
    setFiles(update: (files: Pending[]) => Pending[]) { replace({ ...value, files: update(value.files) }) },
    async submit(action: () => void | Promise<void>) {
      if (value.sending) return
      replace({ ...value, sending: true })
      try {
        await action()
      } finally {
        replace({ ...value, sending: false })
      }
    },
    sent(submitted: Draft, textOnly = false) {
      replace({
        ...value,
        text: value.text === submitted.text ? "" : value.text,
        reply: !textOnly && value.reply === submitted.reply ? null : value.reply,
        files: textOnly ? value.files : value.files.filter((file) => !submitted.files.includes(file)),
      })
    },
    clear() { replace(empty) },
  }
}

export type ProjectDraft = ReturnType<typeof createDraft>

type WorkflowInput = { id?: string; command?: string; text: string; targets?: string[] }

export async function postDraft(draft: ProjectDraft, submitted: Draft, input?: WorkflowInput) {
  const attachments = submitted.files.map(({ kind, name, path }) => ({ kind, name, path }))
  await api(input ? "/api/v1/workflows" : "/api/v1/say", {
    project: draft.project,
    method: "POST",
    body: JSON.stringify({
      as: "human",
      ...(input ? { action: "run", ...input } : { text: submitted.text.trim() }),
      replyTo: submitted.reply?.id,
      attachments,
    }),
  })
  draft.sent(submitted)
}

const UPLOAD_LIMIT = 25 * 1024 * 1024

function base64(file: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""))
    reader.onerror = () => reject(reader.error ?? new Error("读不出这个文件"))
    reader.readAsDataURL(file)
  })
}

async function uploadFile(file: File, project: string) {
  if (file.size > UPLOAD_LIMIT) throw new Error(`${file.name} 超过 25 MB，请用回形针从磁盘选，房间只传路径`)
  const name = file.name || (file.type.startsWith("image/") ? `粘贴的图片.${file.type.split("/")[1] ?? "png"}` : "粘贴的文件")
  const result = await api<{ attachment: Attachment }>("/api/v1/files", {
    project,
    method: "POST",
    body: JSON.stringify({ as: "human", name, type: file.type, data: await base64(file) }),
  })
  return result.attachment
}

// Keep the placeholder and its completion in the same project, including when
// the user switches rooms while FileReader is reading or the upload is in flight.
export async function attachFile(draft: ProjectDraft, file: File) {
  const key = `uploading:${Math.random().toString(36).slice(2)}`
  const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined
  draft.setFiles((files) => [...files, {
    kind: preview ? "image" : "file", name: file.name || "粘贴的图片",
    path: key, size: file.size, preview, uploading: true,
  }])
  try {
    const saved = await uploadFile(file, draft.project)
    draft.setFiles((files) => files.map((item) => item.path === key ? { ...saved, preview } : item))
  } catch (error) {
    draft.setFiles((files) => files.filter((item) => item.path !== key))
    throw error
  }
}
