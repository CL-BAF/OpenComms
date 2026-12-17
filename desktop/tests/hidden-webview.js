// Loaded by the ignored Rust test only. Poll from Rust, since timers in an
// invisible document may be throttled. Advance each form exactly once.
function hiddenWorkflow(project, replacement, expectedOrigin) {
  const find = (selector) => document.querySelector(selector)
  if (document.readyState !== "complete" || !find("#projectBtn")) return "boot"
  const step = (name) => (window.openCommsTestStage = name)
  const state = window.openCommsTestStage || "start"
  const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke("orchestrator_invoke", { cmd, args })
  const reloadMarker = "fixture.expected.reload"
  function fillAndSubmit(selector, text) {
    const input = find(selector)
    input.value = text
    input.dispatchEvent(new Event("input", { bubbles: true }))
    input.form.requestSubmit()
  }
  try {
    switch (state) {
      case "start":
        if (!window.__TAURI__?.core?.invoke || !window.app?.workspace) return "bootstrap"
        // WebKit's custom scheme can report an opaque location.origin.
        if (location.protocol + "//" + location.host !== expectedOrigin) return step("failed-origin")
        if (sessionStorage.getItem(reloadMarker) === "yes") {
          if (!find("#teamStrip")) return "reloading"
          if (window.app.workspace.current_project !== replacement || find("#accessDialog"))
            return step("failed-reload")
          if (find("#connectionText")?.textContent !== "Connected") return step("failed-status")
          sessionStorage.removeItem(reloadMarker)
          return step("passed")
        }
        if (window.app.workspace.current_project) return step("failed-origin")
        step("project")
        find("#projectBtn").click()
        break
      case "project":
        if (!find("#projectPathInput")) break
        step("selected")
        fillAndSubmit("#projectPathInput", project)
        break
      case "selected":
        if (find("#modalForm") || window.app.workspace.current_project !== project) break
        step("channels")
        find('[data-nav="sessions"]').click()
        break
      case "channels":
        if (!find("#newBtnInline")) break
        step("create")
        find("#newBtnInline").click()
        break
      case "create":
        if (!find("#sessionName")) break
        step("persist")
        fillAndSubmit("#sessionName", "hidden-check")
        break
      case "persist":
        if (!find('[data-open="hidden-check"]')) break
        step("diagnostics")
        void (async () => {
          const result = await invoke("diagnostics")
          if (!result.ok || result.data.port !== null || !result.request_id) throw Error()
          let denied = false
          try {
            await invoke("unsupported_fixture")
          } catch (e) {
            denied = e?.code === "unsupported" && e?.outcome === "not_executed"
          }
          if (!denied) return step("failed-allowlist")
          const healthy = await invoke("sessions_list")
          if (!healthy.ok) return step("failed-recovery")
          // A second client selects another disposable root on this coordinator.
          // The visible application still holds the first workspace epoch.
          const previous = window.app.workspace.project_epoch
          const moved = await invoke("workspace_select", { path: replacement, __workspace_epoch: previous })
          if (!moved.ok || !moved.data?.project_epoch || moved.data.project_epoch === previous)
            return step("failed-alternate")
          await refreshCurrent(true)
          if (!find("#accessDialog") || find("#connectionText")?.textContent !== "Offline") return step("failed-stale")
          const refused = await api("/api/workspace", { method: "POST", body: JSON.stringify({ path: project }) })
          if (refused.ok || refused.outcome !== "not_executed") return step("failed-write")
          const active = await invoke("workspace_state")
          if (!active.ok || active.data.current_project !== replacement) return step("failed-binding")
          step("confirm-reload")
        })().catch(() => step("failed-diagnostics"))
        break
      case "confirm-reload":
        sessionStorage.setItem(reloadMarker, "yes")
        step("reloading")
        find("#accessDialog button").click()
        break
    }
    return window.openCommsTestStage
  } catch {
    return step("failed-" + state)
  }
}
