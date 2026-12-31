/** Local channel administration. Read only the roster for inspection. All
 * mutations go through the same locked operations as the operator console. */
import { ArchiveStore } from "../core/archive.js"
import { cleanDisplayLine as clean } from "../core/display.js"
import { StateStore } from "../core/store.js"
import type { Member, Channel } from "../core/types.js"
import { channelOperations, rosterRevision, selectOperatorSession } from "../orchestrator/channels.js"
import { OrchestratorStore } from "../orchestrator/state.js"
import { sessionPositionals } from "./arguments.js"
import { channelSelectionIssue, positiveDecimal } from "./input.js"

// Never turn a redaction or display abbreviation into a routing key.
function presentId(value: string | null) {
  return value && clean(value) === value ? value : null
}
function inspectMember(m: Member) {
  return {
    member_id: presentId(m.session_id),
    host_session_id: presentId(m.host_session_id),
    host: clean(m.host),
    surface: m.surface,
    delivery_mode: m.delivery_mode,
    ...(m.host === "opencode" && m.surface === "cli" && m.delivery_mode === "push" && m.stale_policy?.mode === "window"
      ? { push_window_ms: m.stale_policy.window_ms }
      : {}),
    role: clean(m.role),
    joined_at: m.joined_at,
    stale: m.stale,
  }
}
function channelSummary(channel: Channel) {
  return {
    name: channel.name,
    channel_id: channel.id,
    roster_revision: channel.lifecycle === "active" ? rosterRevision(channel) : null,
    lifecycle: channel.lifecycle,
    paused: channel.paused,
    member_count: channel.members.length,
    max_members: channel.max_members,
    description: clean(channel.description) || null,
    parent_channel_id: channel.parent_channel_id,
  }
}

export async function runSession(tokens: string[], projectDir: string) {
  const implicit = !tokens[0] || tokens[0].startsWith("--")
  const sub = implicit ? "list" : tokens[0]!
  const rest = implicit ? tokens : tokens.slice(1)
  const json = rest.includes("--json")
  const value = (key: string) => {
    const i = rest.indexOf("--" + key)
    return i === -1 ? undefined : rest[i + 1]
  }
  const failure = (message: string, code = 1) => ({
    code,
    output: json ? JSON.stringify({ ok: false, message }) : message,
  })
  const read = (data: unknown, lines: string[]) => ({
    code: 0,
    output: json ? JSON.stringify({ ok: true, data }) : lines.join("\n"),
  })
  const name = value("channel") ?? value("name") ?? sessionPositionals(sub, rest)[0] ?? ""
  if (sub !== "list" && !name) return failure("Choose a session name.", 2)
  const channel_id = value("channel-id"),
    expected_roster = value("expected-roster"),
    lifecycle = value("lifecycle")
  const issue = channelSelectionIssue(channel_id, expected_roster, lifecycle)
  if (issue) return failure(issue, 2)
  const numeric = (key: string) => positiveDecimal(value(key))
  if (
    sub === "push-window" &&
    (!channel_id || !expected_roster || !value("member") || !numeric("expected-window-ms") || !numeric("minutes"))
  ) {
    return failure(
      "Use --member, --channel-id, --expected-roster and --expected-window-ms from session get --json and supply --minutes.",
      2,
    )
  }
  for (const key of ["max-members", "max-hops", "rate-limit"]) {
    if (value(key) !== undefined && numeric(key) === undefined)
      return failure("Use a positive decimal integer for --" + key + ".", 2)
  }
  try {
    const store = new StateStore(projectDir)
    const archives = new ArchiveStore(store.projectDir)
    if (sub !== "list" && sub !== "get") {
      const channels = channelOperations(store, archives, new OrchestratorStore(store.projectDir, store))
      const selected = {
        name,
        channel_id,
        expected_roster,
        expected_lifecycle: !channel_id ? undefined : sub === "resume" ? "saved" : (lifecycle ?? "active"),
      }
      let result
      switch (sub) {
        case "push-window":
          result = await channels.setPushWindow({
            ...selected,
            member_id: value("member"),
            expected_window_ms: numeric("expected-window-ms"),
            minutes: numeric("minutes"),
          })
          break
        case "create":
          result = await channels.sessionCreate({
            name,
            max_members: numeric("max-members"),
            max_hops: numeric("max-hops"),
            rate_limit: numeric("rate-limit"),
          })
          break
        case "save":
          result = await channels.sessionSave({ ...selected, summary: value("summary") })
          break
        case "resume":
          result = await channels.sessionResume({ ...selected, new_name: value("as") })
          break
        case "delete":
          result = await channels.sessionDelete({ ...selected, confirm: rest.includes("--confirm") })
          break
        case "pause":
        case "unpause":
          result = await channels.setSessionPaused(selected, sub === "pause")
          break
        default:
          return failure("Choose a supported session command.", 2)
      }
      return { code: result.ok ? 0 : 1, output: json ? JSON.stringify(result) : clean(result.message) }
    }
    return await store.withLock(() => {
      const state = store.load()
      if (state.recovery_required) return failure("Repair project state before inspecting channels.")
      if (sub === "list") {
        const summaries = Object.values(state.channels).map(channelSummary)
        const live = summaries.filter((s) => s.lifecycle === "active")
        const inactive = summaries.filter((s) => s.lifecycle !== "active")
        const saved = archives.list().map((a) => ({
          channel_id: a.channel_id,
          name: clean(a.name),
          lifecycle: "saved",
          description: clean(a.description) || null,
          member_count: a.member_count,
          message_count: a.message_count,
          saved_at: a.saved_at,
          parent_channel_id: a.parent_channel_id,
        }))
        return read({ live, saved, inactive }, [
          "Live sessions:",
          ...(live.length
            ? live.map(
                (s) =>
                  `  ${s.name} [${s.lifecycle}] ${s.member_count}/${s.max_members} agents — ${s.description ?? "No description yet"}`,
              )
            : ["  (none)"]),
          "",
          ...(inactive.length
            ? [
                "Retained inactive records (read only):",
                ...inactive.map((s) => "  " + s.name + " [" + s.lifecycle + "]"),
                "",
              ]
            : []),
          "Archived sessions:",
          ...(saved.length
            ? saved.map(
                (a) =>
                  `  ${a.name} [saved ${new Date(a.saved_at).toISOString().slice(0, 10)}] ${a.message_count} messages — ${a.description ?? "No description yet"}`,
              )
            : ["  (none)"]),
        ])
      }
      const changed = () =>
        failure("Channel identity changed. Inspect the current roster or select a saved archive ID.")
      const { live: ch, saved: archive } = selectOperatorSession(state, archives, name, channel_id)
      if (ch) {
        if (channel_id && ch.id !== channel_id) return changed()
        const detail = {
          ...channelSummary(ch),
          members: ch.members.map(inspectMember),
          rate_limit: ch.rate_limit,
          max_hops: ch.max_hops,
          budgets: ch.budgets,
        }
        return read(detail, [
          `Session: ${ch.name} [${ch.lifecycle}]`,
          "Description: " + (detail.description ?? "No description yet"),
          `Members (${ch.members.length}/${ch.max_members}):`,
          ...detail.members.map(
            (m) =>
              `  ${m.member_id ?? "[unavailable]"} | ${m.role} | ${m.host} | ${m.delivery_mode}${m.stale ? " | STALE" : ""}`,
          ),
        ])
      }
      if (!archive) return failure("No live or archived session matches the requested name or ID.")
      if (channel_id && archive.channel_id !== channel_id) return changed()
      const detail = {
        name: clean(archive.name),
        channel_id: archive.channel_id,
        lifecycle: "saved",
        roster_revision: null,
        description: clean(archive.description) || null,
        summary: clean(archive.summary),
        members: archive.members.map(inspectMember),
        message_count: archive.message_count,
        saved_at: archive.saved_at,
        parent_channel_id: archive.parent_channel_id,
      }
      return read(detail, [
        "Archived session: " + detail.name + " (saved " + new Date(archive.saved_at).toISOString() + ")",
        "Description: " + (detail.description ?? "No description yet"),
        "Summary: " + (detail.summary || "(none recorded)"),
        "Messages archived: " +
          archive.message_count +
          " | Roster: " +
          detail.members.map((m) => m.role + "(" + m.host + ")").join(", "),
      ])
    })
  } catch (error) {
    return failure(
      "Session command failed. " + clean(error instanceof Error ? error.message : "Check project access and state."),
    )
  }
}
