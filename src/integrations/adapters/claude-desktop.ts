/** The user installs a packaged extension separately in Claude Desktop. */
import {
  DESKTOP_BUNDLE_DIR,
  DESKTOP_CAPABILITIES,
  prepareDesktopBundle,
} from "../../adapters/claude-desktop/package.js"
import { generatedAdapter } from "../generated-adapter.js"

export { DESKTOP_BUNDLE_DIR }

export const claudeDesktopAdapter = generatedAdapter({
  id: "claude-desktop",
  name: "Claude Desktop",
  directory: DESKTOP_BUNDLE_DIR,
  subdirectories: ["server"],
  files: { "manifest.json": "bundle manifest", "server/main.mjs": "bundle server" },
  capabilities: DESKTOP_CAPABILITIES,
  details: [
    "MCPB layout check only. Claude Desktop installation, authentication and message exchange remain unverified.",
  ],
  removalAdvice: "Remove the installed extension separately in Claude Desktop under Settings > Extensions.",
  prepare: prepareDesktopBundle,
})
