// Project navigation with delayed file reads, writes, room refreshes and SSE snapshots.
// All requests go through the page's API helper with an in-process fake transport.
import assert from "node:assert/strict"
import { register } from "node:module"

register("./ts-alias.mjs", import.meta.url)
const { attachFile, createDraft, postDraft } = await import("../components/room/draft.ts")
const { api, inOpenProject, setOpenProject } = await import("../components/room/api.ts")
const { initialView, receiveRoom, selectRoom } = await import("../components/room/room-feed.ts")

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { resolve, promise }
}

const requests = []
globalThis.fetch = (path, options) => {
  const pending = deferred()
  requests.push({ path, body: options.body && JSON.parse(options.body), ...pending })
  return pending.promise
}
const read = deferred()
globalThis.FileReader = class {
  async readAsDataURL() {
    await read.promise
    this.result = "data:text/plain;base64,YQ=="
    this.onload()
  }
}
const a = createDraft("A")
const b = createDraft("B")
let notifications = 0
b.subscribe(() => { notifications++ })
setOpenProject("A")
const attachment = { kind: "file", name: "a.txt", path: "/a.txt" }
a.setText("send from A")
a.setReply({ id: "reply-a" })
const uploading = attachFile(a, new File(["a"], "a.txt", { type: "text/plain" }))
assert.equal(a.get().files[0].uploading, true)
assert.equal(notifications, 0)
setOpenProject("B")
b.setText("B draft")
assert.equal(b.get().reply, null)
assert.deepEqual(b.get().files, [])
read.resolve()
await new Promise((done) => setImmediate(done))
const upload = requests.shift()
assert.equal(upload.path, "/api/v1/files")
assert.equal(upload.body.project, "A")
upload.resolve(Response.json({ attachment }))
await uploading
assert.equal(a.get().files[0].path, attachment.path)
assert.deepEqual(b.get().files, [])

const pending = a.submit(() => postDraft(a, a.get()))
assert.equal(a.get().sending, true)
assert.equal(b.get().sending, false)
await a.submit(() => assert.fail("A already has an outstanding send"))
const send = requests.shift()
assert.equal(send.path, "/api/v1/say")
assert.deepEqual(send.body, { project: "A", as: "human", text: "send from A", replyTo: "reply-a", attachments: [attachment] })
a.setText("next message")
const nextFile = { kind: "file", name: "next.txt", path: "/next.txt" }
a.setFiles((files) => [...files, nextFile])
const bBefore = b.get()
send.resolve(Response.json({}))
await pending
assert.equal(b.get(), bBefore, "late completion must leave B untouched")
assert.deepEqual(a.get(), { text: "next message", reply: null, files: [nextFile], sending: false, workflowId: null })

a.setWorkflow("workflow-a")
b.setWorkflow("workflow-b")
assert.equal(a.get().workflowId, "workflow-a", "B cannot change the destination of A’s draft")
const workflow = a.submit(() => postDraft(a, a.get(), { id: "workflow-a", text: "next message" }))
const failed = requests.shift()
assert.equal(failed.path, "/api/v1/workflows")
assert.equal(failed.body.project, "A")
assert.equal(failed.body.action, "run")
failed.resolve(Response.json({ error: "temporarily unavailable" }, { status: 503 }))
await assert.rejects(workflow, /temporarily unavailable/)
assert.equal(a.get().text, "next message")
assert.deepEqual(a.get().files, [nextFile])
assert.equal(a.get().sending, false)

// Removing an image before its upload completes releases its preview and a
// late upload result must not reinsert it into either project's attachments.
const revoked = []
const revoke = URL.revokeObjectURL
URL.revokeObjectURL = (url) => { revoked.push(url); revoke(url) }
try {
  const image = attachFile(a, new File(["x"], "x.png", { type: "image/png" }))
  const preview = a.get().files.at(-1).preview
  assert.ok(preview)
  a.setFiles((files) => files.filter((file) => file.preview !== preview))
  await new Promise((done) => setImmediate(done))
  requests.shift().resolve(Response.json({ attachment: { kind: "image", name: "x.png", path: "/x.png" } }))
  await image
  assert.deepEqual(revoked, [preview])
  assert.deepEqual(a.get().files, [nextFile])
  assert.deepEqual(b.get().files, [])
} finally {
  URL.revokeObjectURL = revoke
}

// All room reads, including the one after saving a template, are bound to the
// initiating project. A late response goes through the same check as an SSE update.
let order = 0
const snap = (project, rev) => ({ room: { project: { id: project }, rev }, order: ++order })
let view = selectRoom(initialView, "A", snap("A", 8))
const beforeRefresh = ++order
const refresh = api("/api/v1/room", { project: "A" }).then((next) => { view = receiveRoom(view, "A", { room: next, order: beforeRefresh }) })
const late = requests.shift()
assert.equal(late.path, "/api/v1/room?project=A")
assert.equal(inOpenProject("/api/v1/room?project=A"), "/api/v1/room?project=A")
view = selectRoom(view, "B", snap("B", 3))
const shownB = view
late.resolve(Response.json(snap("A", 9).room))
await refresh
assert.equal(view, shownB)
assert.equal(receiveRoom(view, "A", snap("B", 10)), shownB)
assert.equal(receiveRoom(view, "B", snap("A", 10)), shownB)
assert.equal(receiveRoom(view, "B", snap("B", 2)), shownB, "同一项目的旧快照应被忽略")
view = selectRoom(view, "A", snap("A", 7))
assert.equal(view.room, null, "an old prefetch must not restore an older A")
view = receiveRoom(view, "A", snap("A", 8))
assert.equal(view.room.rev, 8)
assert.equal(receiveRoom(view, "A", snap("A", 9)).room.rev, 9)
const delayedGet = snap("A", 8)
const newerSse = snap("A", 8)
view = receiveRoom(view, "A", newerSse)
assert.equal(view.room, newerSse.room, "successive stream updates may share a revision")
assert.equal(receiveRoom(view, "A", delayedGet), view, "older GET must not replace a newer SSE at equal revision")
const returned = selectRoom(selectRoom(view, "B"), "A", delayedGet)
assert.equal(returned.room, null, "an earlier equal-revision prefetch cannot roll back a room on return")
console.log("PASS project-room: draft isolation, delayed upload and send, retry, late refresh, stale prefetch and SSE")
