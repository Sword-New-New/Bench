import type { WorkflowRun } from "@/lib/types"

// The engine and restart recovery use the same fan-in and approval rules.
export function recomputeStage(run: WorkflowRun, stageIndex: number, now = Date.now()): "advance" | "stay" {
  const stage = run.stages[stageIndex]
  if (!stage || run.status === "paused" || run.status === "stopped") return "stay"

  const states = stage.nodes.map((node) => node.status)
  if (states.some((state) => state === "running" || state === "waiting_help")) {
    run.status = "running"
  } else if (states.includes("failed")) {
    run.status = "failed"
  } else if (states.every((state) => state === "done")) {
    if (stage.gate && stage.gateStatus !== "approved") {
      stage.gateStatus = "pending"
      run.status = "waiting_gate"
    } else if (stageIndex + 1 < run.stages.length) {
      return "advance"
    } else {
      run.status = "done"
      run.endedAt = now
    }
  }
  return "stay"
}

export function interruptWorkflowRun(run: WorkflowRun, now: number) {
  for (const [index, stage] of run.stages.entries()) {
    const current = index === run.currentStage
    for (const node of stage.nodes) {
      const inFlight = node.status === "running" || node.status === "waiting_help"
      const unfinished = current && (node.status === "idle" || node.status === "stopped")
      if (inFlight || unfinished) {
        node.status = "failed"
        node.error = "房间已重启，请重试这个节点"
        node.endedAt = now
      }
    }
    // A restart can land between saving a finished stage and dispatching the next.
    if (current && recomputeStage(run, index, now) === "advance") run.currentStage += 1
  }
  run.updatedAt = now
}
