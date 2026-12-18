/** Initial dispatch recovery uses a distinct journal ID. A projected queue
 * observation alone cannot authorize an operator decision. */
export const TASK_DISPATCH = String.raw`
function dispatchStatus(task) {
  return task.dispatch_state === "sent"
    ? "Queue record observed · awaiting operator confirmation"
    : "Initial assignment interrupted"
}
function dispatchAlert(view) {
  if (!view) return ""
  const action = view.choice && allowed("task_recover")
  return (
    '<section class="task-recovery" aria-label="Interrupted initial assignment"><div><h3>Interrupted initial assignment</h3>' +
    "<p>" +
    esc(view.reason) +
    "</p>" +
    (!view.choice
      ? "<p>" + esc(view.warning) + "</p>"
      : !action
        ? "<p>" + esc(capabilityReason("task_recover")) + "</p>"
        : "") +
    '<details id="dispatchFacts"><summary>Original owner and dispatch IDs</summary>' +
    recoveryFacts(view) +
    "</details></div>" +
    (action ? '<button id="dispatchRecover">Review assignment</button>' : "") +
    "</section>"
  )
}
function recoverDispatch(view, token) {
  if (!view.choice || !allowed("task_recover")) return
  const { label, task_id, ...selection } = view.choice
  const project = projectEpoch
  const { form } = modal(
    label,
    "<p>" +
      esc(view.reason) +
      "</p>" +
      recoveryFacts(view) +
      "<p>" +
      esc(view.warning) +
      "</p>" +
      '<label class="check"><input id="reviewDispatchRecovery" name="confirm" type="checkbox" required> I independently checked the original host session and queue against these assignment details.</label>',
    label,
    async (fd) => {
      if (form.dataset.requiresRefresh) return formError("Close and refresh the task before another decision.")
      if (!fd.has("confirm")) return formError("Check the original host and queue before confirming.")
      form.dataset.requiresRefresh = "true"
      const current = () =>
        form.isConnected &&
        projectEpoch === project &&
        viewToken === token &&
        app.route === "tasks" &&
        taskDetailId === task_id &&
        allowed("task_recover")
      const latest = current() ? await readTaskDetail(task_id, token) : null
      if (!form.isConnected) return
      // Re-read the operator preview; the coordinator still validates both
      // journals under its write lock before accepting the decision.
      if (
        !current() ||
        !latest?.ok ||
        JSON.stringify(dispatchView(latest.data, cleanDisplayLine)) !== JSON.stringify(view)
      )
        return formError(
          "Assignment details changed or could not be verified. Close and refresh the task before acting.",
        )
      const result = await postJson("/api/orchestrator/tasks/" + encodeURIComponent(task_id) + "/recover", {
        ...selection,
        actor_id: "operator",
        confirm: true,
      })
      if (!form.isConnected) return
      if (!result.ok) return formError(result.message + " Close and refresh the task before another decision.")
      if (!matchesDispatchReceipt(view.choice, result.data))
        return formError(
          "The recovery receipt could not be confirmed. Inspect the task history and Diagnostics before acting again.",
        )
      closeModal()
      if (projectEpoch !== project || viewToken !== token || taskDetailId !== task_id || app.route !== "tasks") return
      toast(result.message)
      await openTaskDetail(task_id)
    },
  )
}
`
