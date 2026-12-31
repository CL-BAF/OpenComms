/** The operator supplies portable, workspace-relative names. Shared with the
 * offline rule form. Never convert an ambiguous spelling into a broader allow. */
export function fileScopeIssue(tool: string, scope: string): string {
  if (
    !["*", "read_file", "write_file", "edit_file", "list_directory", "search_files", "git_status", "git_diff"].includes(
      tool,
    )
  )
    return ""
  if (scope === "*" || scope === ".") return ""
  const prefix = scope.endsWith("*")
  const target = prefix ? scope.slice(0, -1) : scope
  const parts = target.split("/")
  if (prefix && parts.length > 1 && parts.at(-1) === "") parts.pop()
  if (
    !target ||
    /[\\:*\x00-\x1f\x7f-\x9f]/.test(target) ||
    parts.some(
      (name, i) =>
        !name ||
        name === "." ||
        name === ".." ||
        (/[\s.]$/.test(name) && !(prefix && i === parts.length - 1 && !target.endsWith("/"))) ||
        /^[^.]{1,6}~\d+(?:\.[^.]{1,3})?$/i.test(name),
    )
  )
    return "Use a workspace-relative file path such as docs/report.txt or docs/*, with forward slashes and no drive, leading slash or dot segments. For command text, select run_command."
  return ""
}

/** Restrictive rules include equivalent case and Unicode spellings. Retain
 * earlier broad denial semantics. Old paths which cannot safely be mapped
 * apply to all matching file calls until the operator replaces the rule. */
export function fileRestriction(pattern: string, value: string, deny: boolean): boolean {
  const relative = pattern.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "")
  if (relative === "*" || fileScopeIssue("*", relative)) return true
  const fold = (text: string) => text.normalize("NFC").toUpperCase()
  const name = fold(value)
  const prefix = relative.endsWith("*")
  const target = fold(prefix ? relative.slice(0, -1) : relative)
  if (deny && target === ".") return true
  if (prefix && target.endsWith("/") && name + "/" === target) return true
  if (deny) return name.includes(target)
  return prefix ? name.startsWith(target) : name === target
}
