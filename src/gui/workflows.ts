export const WORKFLOW_SCRIPT = String.raw`
var taskDetailId = null,
  taskFilter = ""
var lines = function (value) {
  return String(value || "")
    .split(/\r?\n/)
    .map(function (x) {
      return x.trim()
    })
    .filter(Boolean)
}
var openEmergencyModal = function () {
  var isStopped = capabilityData.coordination_stopped
  modal(
    isStopped ? "Resume coordination" : "Emergency coordination stop",
    isStopped
      ? '<p>Resume delivery in the sessions this coordinator paused. Managed agents remain stopped until you explicitly restart them. Sessions already paused before the stop stay paused.</p><p class="form-error"></p>'
      : '<p>Pause OpenComms message delivery across this project. Linked host processes continue running. Queued messages remain stored.</p><label><input type="checkbox" name="interrupt_managed" /> Also interrupt managed agents, including the Lead</label><p>Already accepted prompts may be in flight. Failed host interruptions will be reported.</p><p class="form-error"></p>',
    isStopped ? "Resume delivery" : "Stop coordination",
    async function (fd) {
      var x = await api("/api/emergency-stop", {
        method: "POST",
        body: JSON.stringify({ resume: !!isStopped, interrupt_managed: fd.get("interrupt_managed") === "on" }),
      })
      await loadCapabilities()
      if (!x.ok) {
        formError(x.message + " " + JSON.stringify((x.data && x.data.outcomes) || []))
        return
      }
      closeModal()
      toast(x.message)
      refreshCurrent()
    },
  )
}
`
