// Loaded by the ignored Rust test only. Poll from Rust, since timers in an
// invisible document may be throttled. Advance each form exactly once.
function hiddenWorkflow(project) {
  const find = (selector) => document.querySelector(selector)
  if (document.readyState !== "complete" || !find("#projectBtn")) return "boot"
  const step = (name) => (window.openCommsTestStage = name)
  const state = window.openCommsTestStage || "start"
  const invoke = (cmd) => window.__TAURI__.core.invoke("orchestrator_invoke", { cmd, args: {} })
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
        if (location.hostname !== "tauri.localhost" || window.app.workspace.current_project)
          return step("failed-origin")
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
          step(healthy.ok ? "passed" : "failed-recovery")
        })().catch(() => step("failed-diagnostics"))
    }
    return window.openCommsTestStage
  } catch {
    return step("failed-" + state)
  }
}
