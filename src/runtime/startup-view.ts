/** The operator may retain a stop signal even if the rest of the state is
 * withheld. Older replies can omit it. Also embedded in the offline console. */
export function withheldRuntime(state: Record<string, unknown> | null | undefined) {
  if (!state || state.withheld === undefined) return null
  const stopped =
    state.emergency_stopped === true ||
    state.project_stop === true ||
    (state.runtime_stop as Record<string, unknown> | undefined)?.active === true
      ? true
      : state.emergency_stopped === false
        ? false
        : null
  return {
    stopped,
    signal:
      stopped === true
        ? "Emergency stop active"
        : stopped === null
          ? "Stop status unknown"
          : "No emergency stop reported",
    title: "Runtime details withheld",
    action:
      "Check for a credential that matches a runtime ID or field name. Replace or remove it, then restart OpenComms.",
    canStop: state.available === true && state.active !== false,
  }
}

/** A running instance with an interrupted startup is the only active state
 * eligible for an explicit retry. Shared by all three operator interfaces. */
export function startupRetry(state: Record<string, unknown> | null | undefined): string | null {
  if (
    state?.startup_pending !== true ||
    state.activation !== "active" ||
    state.active !== true ||
    state.available !== true ||
    state.ready !== false ||
    state.withheld !== undefined ||
    (state.permissions as Record<string, unknown> | undefined)?.storage_unverified === true ||
    state.project_stop === true ||
    state.emergency_stopped === true ||
    state.settings_unavailable !== undefined ||
    state.console_stop != null ||
    typeof state.startup_revision !== "string" ||
    !state.startup_revision ||
    !Number.isSafeInteger(state.queued_messages) ||
    (state.queued_messages as number) < 0 ||
    state.queued_unknown === true
  )
    return null
  return state.startup_revision
}
