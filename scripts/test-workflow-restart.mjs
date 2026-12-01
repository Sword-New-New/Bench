// Exercise the production workflow runner across two processes sharing a temporary room.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { register } from "node:module"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const phase = process.env.BENCH_WORKFLOW_RESTART_TEST
if (phase === "prepare" || phase === "recover") {
  assert.equal(process.env.BENCH_DATA_DIR, path.join(process.cwd(), "data"))
  register("./ts-alias.mjs", import.meta.url)
  const { createProject, inProject, join, snapshot } = await import("../lib/store.ts")
  const { ensureSummon, pauseQueue } = await import("../lib/summon.ts")
  const { pauseWorkflowRun, retryWorkflowNode, startWorkflowRun } = await import("../lib/workflow-engine.ts")
  const { dbSaveWorkflowRun } = await import("../lib/db.ts")

  ensureSummon()
  const pid = phase === "prepare"
    ? createProject({ name: "WorkflowRestart", dir: process.cwd() }).project.id
    : readFileSync("project-id", "utf8")
  const room = () => inProject(pid, snapshot)
  const current = (requirement = "并行测试") => room().workflowRuns.find((run) => run.requirement === requirement)

  async function waitFor(predicate, message) {
    const until = Date.now() + 5000
    while (!predicate()) {
      assert.ok(Date.now() < until, message)
      await delay(20)
    }
  }

  if (phase === "prepare") {
    writeFileSync("project-id", pid)
    const names = ["Finished", "Executing", "Queued"]
    inProject(pid, () => {
      for (const name of names) {
        const { agent } = join({ name, model: "test", agentName: "restartmock", uuid: name })
        if (name === "Queued") pauseQueue(agent.id, true)
      }
    })
    startWorkflowRun(pid, { requirement: "并行测试", stages: [{ title: "并行", seats: names }] })
    startWorkflowRun(pid, {
      requirement: "等待拍板",
      stages: [{ title: "方案", seats: ["Finished"], gate: true }, { title: "执行", seats: ["Queued"] }],
    })
    const paused = startWorkflowRun(pid, { requirement: "用户暂停", stages: [{ title: "暂停", seats: ["Queued"] }] })
    pauseWorkflowRun(pid, paused.id)
    await waitFor(() => current("等待拍板").status === "waiting_gate", "first stage did not reach its gate")
    // Exactly the durable state between approving the gate and dispatching the next stage.
    const between = current("等待拍板")
    between.id = "restart-between-stages"
    between.requirement = "阶段切换中断"
    between.status = "running"
    between.stages[0].gateStatus = "approved"
    dbSaveWorkflowRun(between)
    // A later request in this process must leave both live and queued work alone.
    ensureSummon()
    const [finished, executing, queued] = current().stages[0].nodes
    assert.equal(current().status, "running")
    assert.equal(finished.output, "Finished output")
    assert.equal(executing.status, "running")
    assert.ok(executing.runId)
    assert.equal(queued.status, "running")
    assert.equal(queued.runId, undefined)
    // A project with only queued jobs has no CLI wake or pulse to advance its revision.
    const onlyQueued = createProject({ name: "OnlyQueued" }).project.id
    inProject(onlyQueued, () => {
      const { agent } = join({ name: "Held", model: "test", agentName: "restartmock", uuid: "Held" })
      pauseQueue(agent.id, true)
      startWorkflowRun(onlyQueued, { requirement: "仅排队", stages: [{ seats: ["Held"] }] })
      const shown = snapshot()
      assert.equal(shown.workflowRuns[0].status, "running")
      assert.equal(shown.workflowRuns[0].stages[0].nodes[0].runId, undefined)
      writeFileSync("viewer-snapshot.json", JSON.stringify({ project: onlyQueued, rev: shown.rev }))
    })
    // Drop the server's in-memory queue and callbacks before the second seat finishes.
    process.exit(0)
  }

  const run = current()
  assert.equal(run.status, "failed", "重启后失去作业的工作流应可重试")
  const viewer = JSON.parse(readFileSync("viewer-snapshot.json", "utf8"))
  const recovered = inProject(viewer.project, snapshot)
  assert.equal(recovered.workflowRuns[0].status, "failed")
  assert.ok(recovered.rev >= viewer.rev, `重连后的快照版本回退 ${viewer.rev} → ${recovered.rev}，页面会丢弃恢复结果`)
  const [finished, executing, queued] = run.stages[0].nodes
  assert.equal(finished.status, "done")
  assert.equal(finished.output, "Finished output")
  assert.equal(executing.status, "failed")
  assert.equal(queued.status, "failed")
  assert.ok(executing.error && queued.error)
  assert.ok(!room().messages.some((m) => m.interrupted?.some((item) => item.purpose === "workflow")))

  const waiting = current("等待拍板")
  assert.equal(waiting.status, "waiting_gate")
  assert.equal(waiting.stages[0].gateStatus, "pending")
  assert.equal(waiting.stages[1].nodes[0].status, "idle")
  assert.equal(current("用户暂停").status, "paused")
  const between = current("阶段切换中断")
  assert.equal(between.status, "failed")
  assert.equal(between.currentStage, 1)
  assert.equal(between.stages[0].gateStatus, "approved")
  assert.equal(between.stages[0].nodes[0].output, "Finished output")
  assert.equal(between.stages[1].nodes[0].status, "failed")

  inProject(pid, () => pauseQueue(queued.seatId, false))
  for (const node of [executing, queued]) retryWorkflowNode(pid, run.id, 0, node.id)
  retryWorkflowNode(pid, between.id, 1, between.stages[1].nodes[0].id)
  await waitFor(() => current().status === "done" && current("阶段切换中断").status === "done", "retries did not finish")
  assert.equal(current("阶段切换中断").stages[1].nodes[0].output, "Queued output")
  const nodes = current().stages[0].nodes
  assert.deepEqual(nodes.map((n) => n.output), ["Finished output", "Executing output", "Queued output"])
  assert.deepEqual(nodes.map((n) => n.attempt), [1, 2, 2])
} else {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bench-workflow-restart-"))
  try {
    writeFileSync(path.join(dir, "agents.json"), JSON.stringify({
      agents: [{ name: "restartmock", command: "node fake.mjs {uuid}", reply: "stdout" }],
    }))
    writeFileSync(path.join(dir, "hold"), "")
    writeFileSync(path.join(dir, "fake.mjs"), `
      import { existsSync } from "node:fs"
      import { setTimeout as delay } from "node:timers/promises"
      const name = process.argv[2]
      if (name === "Executing" && process.env.BENCH_WORKFLOW_RESTART_TEST === "prepare") {
        const until = Date.now() + 15000
        while (existsSync("hold") && Date.now() < until) await delay(20)
      } else {
        console.log(name + " output")
      }
    `)
    for (const phase of ["prepare", "recover"]) {
      execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
        cwd: dir,
        env: {
          ...process.env,
          BENCH_WORKFLOW_RESTART_TEST: phase,
          BENCH_DATA_DIR: path.join(dir, "data"),
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        stdio: "inherit",
        timeout: 15000,
      })
      if (phase === "prepare") rmSync(path.join(dir, "hold"))
    }
    console.log("PASS workflow restart: executing/queued nodes, hot boot, gate transitions, pause, retry")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
