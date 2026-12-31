/** Local identities and read-only profile exports. Never write to a host's settings. */
export const NETWORK_AGENTS = String.raw`
let netClient = ""
function netProfile(s, a) {
  const pairs = Object.entries(s.clients)
  const current = pairs.some(([key]) => key === netClient) ? netClient : ""
  const handle = modal(
    "Connect " + a.name,
    '<div class="field"><label for="netClient">Application or interface</label><select id="netClient">' +
      netOptions([["", "Choose a client…"], ...pairs], current) +
      "</select></div>" +
      '<div id="netExport" aria-live="polite"></div><p class="form-error"></p>',
    "",
    null,
  )
  const select = $("#netClient"),
    output = $("#netExport")
  const copy = document.createElement("button")
  copy.type = "button"
  copy.className = "primary"
  copy.id = "netCopySettings"
  copy.disabled = true
  copy.textContent = "Copy settings"
  $("#modalCancel").after(copy)
  let seq = 0,
    shown = null
  function invalidate() {
    ++seq
    if (document.activeElement === copy) select.focus()
    copy.disabled = true
    copy.removeAttribute("aria-disabled")
    shown = null
    output.replaceChildren()
  }
  async function load(copyNow) {
    const client = select.value
    const previous = shown
    const count = ++seq
    // Keep the keyboard inside the dialog during the check. A disabled focused
    // button would otherwise send focus to the document body.
    if (copyNow) copy.setAttribute("aria-disabled", "true")
    else copy.disabled = true
    shown = null
    formError("")
    copy.textContent = client === "aider" ? "Copy command" : "Copy settings"
    output.replaceChildren()
    if (!client) return
    output.textContent = copyNow ? "Checking settings…" : "Preparing settings…"
    const query = new URLSearchParams({ agent: a.name, client, policy: s.policy })
    const result = await api("/api/network/profile?" + query)
    if (!handle.form.isConnected || count !== seq || select.value !== client || consoleLink.closed) return
    output.replaceChildren()
    if (result.ok !== true || result.code != null || result.outcome != null || result.error != null) {
      invalidate()
      formError(result.message || "Refresh the network view and check this agent.")
      return
    }
    const p = networkProfilePreview(result.data, s, a, client)
    if (!p) {
      invalidate()
      formError("The settings could not be verified. Check the agent and local installation.")
      return
    }
    netClient = client
    const manual = client === "aider"
    output.innerHTML =
      '<p class="net-intro">' +
      esc(p.destination) +
      "</p>" +
      '<label class="field-label" for="netSettingsText">' +
      esc(p.format.toUpperCase()) +
      "</label>" +
      '<textarea readonly spellcheck="false" class="mono" rows="8" id="netSettingsText"></textarea>' +
      "<p>" +
      esc(p.instruction) +
      '</p><code class="net-expected">' +
      esc(a.address) +
      "</code>" +
      netHint(p.fileHint)
    $("#netSettingsText").value = p.content
    if (copyNow) {
      if (
        previous?.client !== client ||
        previous.content !== p.content ||
        previous.destination !== p.destination ||
        previous.format !== p.format
      )
        formError("Settings changed. Review the new settings before copying.")
      else await copyText(p.content, manual ? "Command copied" : "Connection settings copied")
    }
    if (handle.form.isConnected && count === seq && select.value === client) {
      shown = p
      copy.removeAttribute("aria-disabled")
      copy.disabled = false
    }
  }
  select.oninput = invalidate
  select.onchange = () => load(false)
  copy.onclick = () => {
    if (!copy.disabled && shown) load(true)
  }
  if (current) load(false)
}
function netAgentItem(a, s) {
  const active = a.status === "active"
  const tag = netTag(
    active ? words(a.presence) : words(a.status),
    active && a.presence === "ready" ? "good" : active && a.presence === "offline" ? "dim" : active ? "info" : "warn",
  )
  const memberships = s.channels.filter((c) => c.members.some((m) => m.member === a.address)).length
  const capabilities = a.capabilities.length
    ? '<p class="net-caps">' + a.capabilities.map(esc).join(" · ") + "</p>"
    : ""
  const actions = active
    ? '<button type="button" class="small" id="netConnect-' +
      esc(a.name) +
      '" data-net-profile="' +
      esc(a.name) +
      '">' +
      icon("integrations") +
      "Connect</button>"
    : ""
  return (
    '<article class="net-agent" aria-label="' +
    esc(a.name) +
    '"><div class="net-heading"><div class="net-brand"><span class="net-avatar">' +
    esc(a.name.slice(0, 2).toUpperCase()) +
    '</span><div><div class="net-label"><h3>' +
    esc(a.name) +
    "</h3>" +
    tag +
    "</div><p>" +
    plural(memberships, "channel") +
    (a.expires ? " · " + (active ? "Expires " : "Expired ") + esc(stamp(a.expires)) : "") +
    "</p></div></div>" +
    '<div class="net-controls">' +
    actions +
    (!active ? netButton("rotate", a.status === "expired" ? "Renew" : "Restore", "refresh", "small", a.name) : "") +
    "</div></div>" +
    capabilities +
    '<details id="netIdentity-' +
    esc(a.name) +
    '"><summary id="netAddress-' +
    esc(a.name) +
    '">Address and access</summary>' +
    '<div class="net-node-id"><code>' +
    esc(a.address) +
    "</code>" +
    netCopy(a.address, "address of " + a.name) +
    "</div>" +
    '<div class="net-controls">' +
    (active ? netButton("rotate", "Replace credential", "refresh", "small", a.name) : "") +
    (a.status !== "revoked" ? netButton("revoke", "Revoke agent", "lock", "small danger", a.name) : "") +
    "</div></details></article>"
  )
}
let netFilter = ""
netPanels.set("agents", {
  title: "Agents",
  count: (s) => s.agents.filter((a) => a.status === "active").length,
  reset: () => {
    netClient = ""
    netFilter = ""
  },
  render(s) {
    const heading =
      '<div class="net-heading net-section"><div><h2>Local agents</h2><p>One address per agent across projects.</p></div>' +
      netButton("register", "Add agent", "add", s.agents.length ? "" : "primary") +
      "</div>"
    if (!s.agents.length)
      return (
        heading +
        '<div class="net-empty">' +
        icon("team") +
        "<h3>Give your first agent an address</h3><p>Add a name, then choose an app to get its connection settings. Your agent keeps its own tools and permissions.</p></div>"
      )
    const filter =
      s.agents.length > 8
        ? '<label class="field"><span class="sr-only">Find local agent</span><input type="search" autocomplete="off" id="netFindAgent" placeholder="Find by name or capability" value="' +
          esc(netFilter) +
          '"></label>'
        : ""
    return (
      heading +
      filter +
      '<div id="netRoster" class="net-list"></div><p class="net-footnote">Presence reflects recent agent reports. An agent can receive messages while offline.</p>'
    )
  },
  bind(s, page, root) {
    const list = $("#netRoster")
    if (!list) return
    const filter = $("#netFindAgent")
    const draw = () => {
      const match = netFilter.trim().toLowerCase()
      const all = s.agents.filter(
        (a) => !match || a.name.includes(match) || a.capabilities.some((c) => c.includes(match)),
      )
      list.innerHTML = all.length ? all.map((a) => netAgentItem(a, s)).join("") : "<p>No matching agents.</p>"
      bindAll("[data-net-action]", (el) => netChange(s, el.dataset.netAction, el.dataset.target), list)
      bindAll(
        "[data-net-profile]",
        (el) => {
          const a = s.agents.find((a) => a.name === el.dataset.netProfile)
          if (a) netProfile(s, a)
        },
        list,
      )
      bindAll("[data-net-copy]", (el) => copyText(el.dataset.netCopy, "Address copied"), list)
    }
    if (filter)
      filter.oninput = () => {
        netFilter = filter.value
        draw()
      }
    draw()
  },
})
`
