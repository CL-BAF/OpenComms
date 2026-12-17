/** The user installs a packaged extension separately in Claude Desktop. */
import {
  DESKTOP_BUNDLE_DIR,
  DESKTOP_CAPABILITIES,
  prepareDesktopBundle,
} from "../../adapters/claude-desktop/package.js"
import { generatedAdapter } from "../generated-adapter.js"

export { DESKTOP_BUNDLE_DIR }
const files = { "manifest.json": "bundle manifest", "server/main.mjs": "bundle server" }

export const claudeDesktopAdapter = generatedAdapter({
  id: "claude-desktop",
  name: "Claude Desktop",
  directory: DESKTOP_BUNDLE_DIR,
  subdirectories: ["server"],
  files,
  capabilities: DESKTOP_CAPABILITIES,
  details: [
    "MCPB layout check only. Claude Desktop installation, authentication and message exchange remain unverified.",
    "Review the two generated files. Optionally run mcpb validate opencomms-claude-desktop with a trusted MCPB CLI.",
    "Run opencomms pack claude-desktop in the selected project for a local, unsigned archive.",
    "Register a unique ID with opencomms install-member --host claude-desktop --id <member>. Configure it with the project directory in the approved extension.",
    "In Claude Desktop, open Settings > Desktop app > Extensions > Manage > Advanced settings > Install Extension. Check your organisation's policy first.",
    "Verify opencomms_join and opencomms_pull in the intended conversation. The member represents the extension instance.",
  ],
  removalAdvice:
    "Remove the installed extension separately under Settings > Desktop app > Extensions > Manage (or Settings > Extensions in older versions).",
  prepare(projectDir, action) {
    const plan = prepareDesktopBundle(projectDir, action)
    // A normal uninstall also removes the receipt. With a surviving receipt,
    // a lost directory is repairable even when no artifact remains to detect.
    if (action === "detect" && plan.recorded && plan.missing.length === Object.keys(files).length)
      throw new Error(
        "The generated Desktop bundle is missing. Inspect the output folder before running opencomms install claude-desktop.",
      )
    return plan
  },
})
