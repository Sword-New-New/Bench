// A temporary SQLite room, including failures between the message/task writes and commit.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { register } from "node:module"
import os from "node:os"
import path from "node:path"

register("./ts-alias.mjs", import.meta.url)
const dir = mkdtempSync(path.join(os.tmpdir(), "bench-task-commit-"))
process.env.BENCH_DATA_DIR = dir
const store = await import("../lib/store.ts")
const { dbLoadTasks, dbLoadRecentMessages, getDb } = await import("../lib/db.ts")
const db = getDb()

try {
  const { project } = store.createProject({ name: "待办提交测试", dir })
  store.inProject(project.id, () => {
    const owner = store.join({ name: "甲", model: "m", role: "开发" })
    const checker = store.join({ name: "乙", model: "m", role: "检查" })
    store.setChecker(checker.agent.id, true)
    const agent = { agentId: owner.agent.id, token: owner.token }
    const human = { as: "human" }
    const { task } = store.createTask({ ...human, title: "整理清单", owner: "甲", steps: ["整理", "请用户验收"] })
    store.say({ ...agent, text: "本轮告一段落", end: true })
    const update = (action, input = {}, actor = human) => store.actOnTask({ ...actor, taskId: task.id, action, ...input })
    const notices = []
    store.subscribe(project.id, () => notices.push("room"))
    store.onMessage(() => notices.push("message"))
    store.onCheckWanted(() => notices.push("check"))

    function state() {
      const snap = store.snapshot()
      // The task list in the store keeps insertion order, the database reads in seq order.
      const ordered = (tasks) => [...tasks].sort((a, b) => a.id.localeCompare(b.id))
      const header = db.prepare("SELECT rev, seq, relay_closed FROM projects WHERE id = ?").get(project.id)
      return JSON.parse(JSON.stringify({
        hot: { rev: snap.rev, seq: snap.seq, closed: snap.relayClosed, tasks: ordered(snap.tasks), messages: snap.messages },
        disk: { rev: header.rev, seq: header.seq, closed: Boolean(header.relay_closed), tasks: ordered(dbLoadTasks(project.id)), messages: dbLoadRecentMessages(project.id) },
        notices,
      }))
    }

    function unchanged(fn, error, message) {
      const before = state()
      assert.throws(fn, error)
      assert.deepEqual(state(), before, message)
    }

    unchanged(() => update("step", { add: ["多加一步"], step: 99, state: "done" }), { status: 404 },
      "无效步骤指向不能改动已提交的待办")
    unchanged(() => update("step", { add: ["多加一步"], step: 1, state: "bad" }), { status: 400 },
      "无效步骤状态不能留下步骤或历史")
    unchanged(() => update("step", { add: ["多加一步"], step: 2, state: "done" }, agent), { status: 403 },
      "拒绝自行验收后不能留下步骤或历史")

    function failHeader(fn) {
      db.exec(`CREATE TEMP TRIGGER fail_task_header BEFORE UPDATE OF seq ON projects
        BEGIN SELECT RAISE(ABORT, 'task test write failure'); END`)
      try {
        unchanged(fn, /task test write failure/, "事务回滚后热缓存、数据库及通知均应保持原样")
      } finally {
        db.exec("DROP TRIGGER fail_task_header")
      }
    }

    failHeader(() => update("review"))
    failHeader(() => update("handoff", { to: "乙" }))
    failHeader(() => update("pass"))
    failHeader(() => update("fork"))
    failHeader(() => store.createTask({ ...human, title: "另一条" }))
    const step = update("step", { add: ["核对清单"], step: 3, state: "done" }).task
    assert.equal(step.steps.length, 3)
    assert.equal(step.steps[2].state, "done")
    assert.deepEqual(step.history.map((entry) => entry.action), ["建立", "加步骤", "做完第 3 步"])
    assert.deepEqual(notices.splice(0), ["room"])
    const submitted = update("review", { note: "清单已整理" }, agent).task
    assert.equal(submitted.check.state, "queued")
    assert.deepEqual(notices.splice(0), ["room", "check"])
    const progress = () => store.setTaskCheck(task.id, submitted.check.at, { state: "error", note: "检查中断" })
    failHeader(progress)
    const beforeProgress = state()
    assert.equal(progress().check.state, "error")
    assert.deepEqual(notices.splice(0), ["room"])
    assert.equal(state().hot.seq, beforeProgress.hot.seq)
    assert.equal(state().hot.rev, beforeProgress.hot.rev)
    failHeader(() => store.runBatchCheck(project.id))
    assert.deepEqual(store.runBatchCheck(project.id), { queued: 1, skipped: [] })
    assert.equal(state().hot.seq, beforeProgress.hot.seq + 1)
    assert.equal(state().hot.rev, beforeProgress.hot.rev + 1)
    assert.deepEqual(notices.splice(0), ["room", "check"])
    const { task: handed, message } = update("handoff", { to: "乙" })
    assert.equal(handed.ownerId, checker.agent.id)
    assert.equal(handed.seq, message.seq)
    assert.equal(store.relayClosed(), false)
    assert.deepEqual(notices.splice(0), ["room", "message"])
    const passed = update("pass")
    assert.equal(passed.task.status, "done")
    assert.equal(passed.task.seq, passed.message.seq)
    assert.deepEqual(notices.splice(0), ["room", "message"])
    const beforeFork = state()
    const copy = update("fork").task
    assert.deepEqual(copy.forkedFrom, { id: task.id, title: task.title })
    assert.equal(copy.seq, beforeFork.hot.seq + 1)
    assert.equal(copy.history.length, 1)
    assert.match(copy.history[0].note, /复制自/)
    assert.ok(copy.steps.every((s) => s.state === "todo"))
    assert.deepEqual(notices, ["room"])
    const after = state()
    assert.deepEqual(after.hot, after.disk)
  })
  console.log("PASS task commit: invalid edits, write rollback, handoff, review, recheck, fork and notifications")
} finally {
  db.close()
  rmSync(dir, { recursive: true, force: true })
}
