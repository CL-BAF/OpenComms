/** Shared journal and receipt bounds. Extra retained history never increases
 * the number of concurrent work records the scheduler must consider. */
export const MAX_TASKS = 2_000
export const MAX_CONTEXT_RECORDS = 500
export const MAX_TASK_REASSIGNMENTS = 16
export const MAX_RETAINED_TASKS = 2 * MAX_TASKS
export const MAX_RETAINED_CONTEXT = 2 * MAX_CONTEXT_RECORDS
