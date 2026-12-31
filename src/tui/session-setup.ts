/** Terminal view of the shared setup steps. Only the intended host runs them. */
import { isDeepStrictEqual } from "node:util"
import {
  completeJoinStep,
  joinCommandFor,
  joinRosterIssue,
  joinSessionPrompt,
  joinStepRecord,
  type JoinInput,
} from "../cli/join-command.js"
import { normalizeRole } from "../core/engine.js"
import type { Fields } from "./backend.js"
import { date, entries, object, strings, text } from "./data.js"

const needed: Record<JoinInput, string> = { role: "a role", member_id: "a member ID", instructions: "instructions" }

export interface SessionPrompt {
  body: string
  id: string
  revision: string
  name: string
  member: string
  role: string
  host: string
}

/** Only copy a complete response matching the local templates and visible form.
 * A fallback guide or a redacted command is never promoted to a prompt. */
export function sessionPrompt(
  setup: Fields,
  values: Fields,
  room: Fields | undefined,
): SessionPrompt | string | undefined {
  const { channel, member_id, instructions, host, role } = values
  if (
    (host !== "claude-code" && host !== "codex") ||
    typeof channel !== "string" ||
    typeof member_id !== "string" ||
    typeof instructions !== "string" ||
    typeof role !== "string"
  )
    return
  const expected = joinCommandFor(channel, host, role)
  if (
    "error" in expected ||
    !expected.role ||
    setup.host !== host ||
    setup.role !== expected.role ||
    !isDeepStrictEqual(setup.steps, expected.steps)
  )
    return "Setup changed. Refresh before copying."
  if (
    !room ||
    room.name !== channel ||
    typeof room.id !== "string" ||
    !room.id ||
    typeof room.roster_revision !== "string" ||
    !room.roster_revision
  )
    return "Channel unavailable. Refresh before copying."
  const issue = joinRosterIssue(room, host, member_id, expected.role)
  if (issue) return issue
  const body = joinSessionPrompt(
    channel,
    host === "codex" ? "Codex" : "Claude Code",
    expected.steps.map((step) => ({
      step,
      completed: completeJoinStep(step, { member_id, instructions }),
    })),
  )
  if (body)
    return {
      body,
      name: channel,
      id: room.id,
      revision: room.roster_revision,
      member: member_id,
      host,
      role: expected.role,
    }
}

export function currentSessionPrompt(view: unknown, project: string, prompt: SessionPrompt) {
  const data = object(view)
  const rooms = entries(data.live).filter((row) => row.name === prompt.name)
  const room = rooms[0]
  return (
    data.project === project &&
    rooms.length === 1 &&
    room?.id === prompt.id &&
    room.roster_revision === prompt.revision &&
    room.lifecycle === "active" &&
    !joinRosterIssue(room, prompt.host, prompt.member, prompt.role)
  )
}

/** Refuse unsafe text while the form is still open, so it never reaches a command on screen. */
export function setupRequest(values: Fields): Fields {
  const { invalid } = completeJoinStep(
    { command: null, needs_input: ["member_id", "instructions"] },
    { member_id: text(values.member_id, ""), instructions: text(values.instructions, "") },
  )
  if (invalid.includes("member_id"))
    throw new Error(
      "Member ID: use letters, digits, hyphens and underscores, starting with a letter or digit. Reserved names such as operator are refused.",
    )
  if (values.role !== undefined && !normalizeRole(String(values.role)))
    throw new Error("Role: use 1 to 32 letters, digits, spaces, hyphens or underscores, starting with a letter.")
  if (invalid.includes("instructions"))
    throw new Error(
      "Instructions: use letters, digits and basic punctuation. Leave out double quotes and shell symbols.",
    )
  return { name: values.channel, host: values.host, ...(values.role === undefined ? {} : { role: values.role }) }
}

export function setupLines(setup: Fields, values: Fields, member?: Fields): string[] {
  const connection = member && object(member.connection)
  const steps = entries(setup.steps).map((step) => ({
    step,
    completed: completeJoinStep(
      {
        command: typeof step.command === "string" ? step.command : null,
        needs_input: strings(step.needs_input) as JoinInput[],
        note: text(step.note, ""),
      },
      { member_id: text(values.member_id, ""), instructions: text(values.instructions, "") },
    ),
  }))
  return [
    "Work through these in order. Nothing has been run for you.",
    "",
    ...steps.flatMap(({ step, completed }, index) => {
      const record = joinStepRecord(text(step.id), connection)
      const { command, missing, note } = completed
      return [
        `${index + 1}. ${text(step.title)}${record ? " · " + record : ""}`,
        text(step.where),
        ...(command === null
          ? []
          : missing.length
            ? [
                "Not ready · Enter " + missing.map((name) => needed[name]).join(" and ") + " in this form first.",
                "Template · " + command,
              ]
            : ["", command, ""]),
        note,
        "",
      ]
    }),
    ...(steps.length > 1
      ? [
          "Run every command from the project root. If opencomms is not on the PATH, use the full path to the same OpenComms build.",
        ]
      : []),
    "A long command wraps on this screen. Join its lines into one when you copy it.",
    "Verify a distinct reply through OpenComms after joining.",
  ]
}

/** Recorded configuration and past observations. None of this says that a session is online. */
export function connectionLines(value: unknown): string[] {
  const connection = object(value)
  if (!connection.state) return ["A linked member may be waiting for a hook or an explicit pull."]
  const notice = object(connection.notice)
  return [
    "Connection · " + text(connection.label),
    ...(connection.detail ? [text(connection.detail)] : []),
    ...(connection.last_observed_at ? ["Receiver last observed · " + date(connection.last_observed_at)] : []),
    ...(notice.message_at ? ["First waiting message · " + date(notice.message_at)] : []),
  ]
}
