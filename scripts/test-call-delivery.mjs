// Isolated store and wake tests. The only CLI is a local fixture.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { register } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"

register("./ts-alias.mjs", import.meta.url)
const dir = mkdtempSync(path.join(tmpdir(), "bench-delivery-"))
const cwd = process.cwd()
process.env.BENCH_DATA_DIR = dir
process.env.XDG_STATE_HOME = path.join(dir, "state")
process.env.BENCH_URL = "http://127.0.0.1:1"
process.env.BENCH_RETRY_MS = "20"
const store = await import("../lib/store.ts")
const { dbGetMessage, dbLoadSeats, dbPutMessage, dbSaveProject, dbSaveSeat } = await import("../lib/db.ts")

try {
  const legacyId = "old-room"
  const old = "old-seat"
  dbSaveProject({ id: legacyId, name: "旧数据", createdAt: 1 }, 0, { seq: 4, rev: 1 })
  dbSaveSeat(legacyId, { id: old, name: "旧席位", status: "idle", seenSeq: 4, lastSeenAt: 1 })
  for (const [index, state] of ["failed", "answered", "cut", "picked"].entries()) {
    const seq = index + 1
    dbPutMessage(legacyId, {
      id: `old-${seq}`, seq, kind: "chat", text: "旧点名", mentions: [old], createdAt: seq,
      authorId: "human", authorName: "用户", authorColor: "#000", authorDemo: false,
      calls: [{ id: old, name: "旧席位", state, at: seq, runId: `old-run-${seq}` }],
    })
  }
  store.inProject(legacyId, () => {
    assert.deepEqual(store.brokenCallsInRoom().map((c) => c.messageId), ["old-3"])
  })

  const { project } = store.createProject({ name: "点名测试" })
  await store.inProject(project.id, async () => {
    const { agent, token } = store.join({ name: "工匠", model: "mock" })
    const credentials = { agentId: agent.id, token }
    const call = (text) => store.say({ as: "human", text: `@工匠 ${text}` }).message
    function checkOwed(...expected) {
      const seat = store.snapshot().agents.find((item) => item.id === agent.id)
      assert.deepEqual((seat.owes?.calls ?? []).map((item) => item.messageId), expected)
      assert.deepEqual(store.brokenCallsInRoom().map((item) => item.messageId), expected)
    }

    const first = call("第一次")
    assert.ok(store.catchUp(agent.id, 10_000).text.includes("第一次"))
    store.markCalls([first.id], agent.id, "failed", { runId: "failed-1" })
    // Old rows already have a prompt cursor, without any record of an inbox pickup.
    assert.ok(dbLoadSeats(project.id).find((item) => item.id === agent.id).seenSeq >= first.seq)
    assert.equal(dbGetMessage(project.id, first.id).inboxReadBy, undefined)
    checkOwed(first.id)

    const next = call("第二次")
    store.catchUp(agent.id, 10_000)
    store.markCalls([next.id], agent.id, "started", { runId: "failed-2" })
    checkOwed(first.id)
    store.markCalls([next.id], agent.id, "picked", { runId: "failed-2" })
    checkOwed(first.id) // A CLI can produce output and still fail.
    store.markCalls([next.id], agent.id, "failed")
    checkOwed(first.id, next.id)

    store.inbox({ ...credentials, after: next.seq })
    checkOwed(first.id, next.id)
    const page = store.inbox({ ...credentials, after: first.seq, via: "mcp" })
    assert.deepEqual(page.forYou.map((item) => item.id), [next.id])
    assert.deepEqual(dbGetMessage(project.id, next.id).inboxReadBy, [agent.id])
    checkOwed(first.id) // The earlier call was outside the page.

    const waited = await store.waitFor({ ...credentials, after: first.seq - 1 })
    assert.ok(waited.forYou.some((message) => message.id === first.id))
    checkOwed()

    const held = call("等 MCP 来取")
    store.markCalls([held.id], agent.id, "held")
    const pulled = store.inbox({ ...credentials, after: held.seq - 1 })
    assert.equal(pulled.forYou[0].calls[0].state, "picked")
    assert.equal(dbGetMessage(project.id, held.id).calls[0].state, "picked")

    const cut = call("重启时断了")
    store.catchUp(agent.id, 10_000)
    store.markCalls([cut.id], agent.id, "cut", { runId: "cut" })
    checkOwed(cut.id)
    // A private or other unrelated successful turn must not settle room calls.
    store.markWoken(agent.id)
    checkOwed(cut.id)
    const success = call("下一次成功")
    const short = store.catchUp(agent.id, 1)
    assert.ok(!short.text.includes("重启时断了") && !short.replayIds.includes(cut.id))
    store.markCalls([success.id], agent.id, "silent", { runId: "success" })
    checkOwed(cut.id) // This successful prompt was too short to carry the old call.
    const replay = store.catchUp(agent.id, 10_000)
    assert.ok(replay.text.includes("重启时断了") && replay.replayIds.includes(cut.id), "成功提示应包含之前失败且仍未送达的点名正文")
    store.markCalls(replay.replayIds, agent.id, "silent", { runId: "replay" })
    checkOwed()
    assert.equal(dbGetMessage(project.id, first.id).calls[0].state, "failed")

    const answerMe = call("从外部窗口直接回复我")
    const other = call("另一条失败点名")
    const unread = call("尚未取到")
    store.markCalls([answerMe.id, other.id], agent.id, "cut")
    store.markCalls([unread.id], agent.id, "held")
    store.say({ ...credentials, text: "说个无关的事" })
    store.settleCalls(agent.id)
    checkOwed(answerMe.id, other.id)
    assert.equal(dbGetMessage(project.id, unread.id).calls[0].state, "held")
    store.say({ ...credentials, text: "单独回答第一件", replyTo: answerMe.id })
    checkOwed(other.id)
    assert.equal(dbGetMessage(project.id, answerMe.id).calls[0].state, "answered")
    assert.equal(dbGetMessage(project.id, unread.id).calls[0].state, "held")
  })
  process.chdir(dir)
  writeFileSync("agents.json", JSON.stringify({ agents: [{ name: "fixture", command: "node fixture.mjs {text}", reply: "stdout" }] }))
  writeFileSync("fixture.mjs", `
    import { appendFileSync, existsSync, writeFileSync } from "node:fs"
    appendFileSync("prompts.jsonl", JSON.stringify(process.argv[2]) + "\\n")
    if (!existsSync("once")) { writeFileSync("once",""); console.error("模拟失败"); process.exit(1) }
    if (process.argv[2].includes("新任务正文") && !existsSync("retried")) {
      writeFileSync("retried", ""); console.error("Error: connect ECONNRESET"); process.exit(1)
    }
    console.log("已办好")
  `)
  const summon = await import("../lib/summon.ts")
  const { dbListRuns } = await import("../lib/db.ts")
  async function until(get, label) {
    const stop = Date.now() + 10_000
    while (Date.now() < stop) {
      if (get()) return
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    assert.fail(label)
  }
  const live = store.createProject({ name: "补发正文" }).project
  await store.inProject(live.id, async () => {
    const { agent } = store.join({ name: "开发", model: "mock", role: "测试", agentName: "fixture", uuid: "mock" })
    summon.ensureSummon()
    const first = store.say({ as: "human", text: "@开发 旧任务正文" }).message
    const state = (id) => dbGetMessage(live.id, id)?.calls?.find((call) => call.id === agent.id)?.state
    await until(() => state(first.id) === "failed", "首次唤起应失败")
    summon.whisper(agent.id, "私聊测试")
    await until(() => dbListRuns(agent.id, "private")[0]?.state === "done", "私聊应成功")
    assert.deepEqual(store.brokenCallsInRoom().map((call) => call.messageId), [first.id])
    const next = store.say({ as: "human", text: "@开发 新任务正文" }).message
    await until(() => state(next.id) === "answered", "普通唤起应成功")
    const prompts = readFileSync("prompts.jsonl", "utf8").trim().split("\n").map((line) => JSON.parse(line))
    assert.ok(!prompts[1].includes("旧任务正文"))
    assert.equal(prompts.length, 4)
    assert.ok(prompts[3].includes("新任务正文") && prompts[3].split("旧任务正文").length === 2, "网络重试应恰好补发一次旧任务正文")
    assert.equal(state(first.id), "answered")
    assert.equal(store.brokenCallsInRoom().length, 0)
  })
  console.log("PASS failed calls, inbox/wait, bounded replay, private turns and successful redelivery")
} finally {
  process.chdir(cwd)
  try { globalThis.__benchSqlite?.db?.close() } catch {}
  rmSync(dir, { recursive: true, force: true })
}
