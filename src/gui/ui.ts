/** One offline document for the authenticated loopback tab and the isolated native webview.
 * The scripts below run in the same lexical scope. Each view delegates to the shared commands.
 * Keep script source static. Untrusted project data is always fetched after startup. */
import { JOIN_HOSTS } from "../cli/join-command.js"
import { OWNER_METHODS, taskIncluded } from "../network/contract.js"
import { reportCount, validReports } from "../network/model.js"
import {
  networkTaskAccess,
  networkTaskGuide,
  networkTaskReceipt,
  networkTaskLabel,
  networkTaskCapacity,
  networkTaskReview,
} from "./network-tasks.js"
import { PEER_FRAME } from "../network/framing.js"
import { networkBody, networkDelivery, networkPeerDisplay } from "./network-activity.js"
import { networkProfilePreview } from "./network-profile.js"
import { priceView, priceLabel, priceInput, confirmedPrice } from "../runtime/pricing-view.js"
import { SETTING_RANGES, MODEL_PRICE_RANGE, providerReplacementNote, completePrice } from "../runtime/settings.js"
import { containsRedaction } from "../runtime/redaction.js"
import {
  deploymentDefaults,
  deploymentTextIssue,
  deploymentOutcome,
  deploymentEffect,
  workerBudgetNotice,
} from "../runtime/deployment-view.js"
import { TOOL_NAMES, toolGrant, WORKER_TEXT_LIMITS } from "../runtime/tool-policy.js"
import { PROVIDER_PRESETS } from "../runtime/provider-presets.js"
import { providerAddress } from "../runtime/providers/http.js"
import {
  NETWORK_PEER_RECOVERY,
  currentPeerCheck,
  networkPeerGuide,
  networkPeerReceipt,
  networkPeerState,
  networkPeerNotes,
  networkSyncReport,
} from "./network-peers.js"
import {
  networkGuide,
  networkChannelGuide,
  networkReview,
  networkListener,
  networkReceipt,
  networkAuditTitle,
} from "./network-guide.js"
import { NETWORK } from "./client/network.js"
import { NETWORK_AGENTS } from "./client/network-agents.js"
import { NETWORK_CHANNELS } from "./client/network-channels.js"
import { NETWORK_PEERS } from "./client/network-peers.js"
import { NETWORK_ACTIVITY } from "./client/network-activity.js"
import { NETWORK_TASKS } from "./client/network-tasks.js"
import { NETWORK_STYLES } from "./client/layout-network.js"
import { gitView } from "./git-view.js"
import { handoffView } from "./handoff-view.js"
import { lifecycleChoice, matchesLifecycleReceipt } from "./lifecycle-receipt.js"
import { matchesQueueReceipt } from "./message-receipt.js"
import { dispatchView, matchesDispatchReceipt } from "./dispatch-view.js"
import { permissionView } from "./permission-view.js"
import {
  completePermissionReview,
  permissionLines,
  permissionPolicyAdvice,
  permissionReviewInput,
  runtimePermissionReview,
  permissionEffect,
  sessionGrantLabel,
  permissionReceipt,
  permissionFailure,
  permissionObservation,
  permissionRecovery,
  permissionEntryVisible,
  permissionRestrictionPath,
  permissionSnapshotKnown,
} from "../runtime/permission-review.js"
import { startupRetry, withheldRuntime } from "../runtime/startup-view.js"
import { fileScopeIssue } from "../runtime/workspace-policy.js"
import { validHistoryWindow } from "../orchestrator/task-detail-reader.js"
import { cleanDisplayText, showFormatting } from "../core/display.js"
import { ACTION_ROUTES, resolveAction, dispatchAvailability, queueState } from "./contracts.js"
import { WORKFLOW_SCRIPT } from "./workflows.js"
import { TEAM_WORKFLOW_SCRIPT } from "./team-workflows.js"
import { ACCESS_SCRIPT } from "./transport.js"
import { drawIcon, brand, paths } from "./graphics.js"
import { FORMS } from "./client/layout-forms.js"
import { RESPONSIVE } from "./client/layout-responsive.js"
import { CHANNEL_STYLES } from "./client/layout-channels.js"
import { OVERVIEW_STYLES } from "./client/layout-overview.js"
import { AGENT_STYLES } from "./client/layout-agents.js"
import { TASK_STYLES } from "./client/layout-tasks.js"
import { APPROVAL_STYLES } from "./client/layout-approvals.js"
import { CONTEXT_STYLES } from "./client/layout-context.js"
import { ACTIVITY_STYLES } from "./client/layout-activity.js"
import { INTEGRATION_STYLES } from "./client/layout-integrations.js"
import { GIT_STYLES } from "./client/layout-git.js"
import { RUNTIME_STYLES } from "./client/layout-runtime.js"
import { THEME } from "./client/theme.js"
import { REQUESTS } from "./client/requests.js"
import { DIALOGS } from "./client/dialogs.js"
import { ACTIVITY } from "./client/activity.js"
import { BOARD } from "./client/board.js"
import { CHANNELS } from "./client/channels.js"
import { NODES } from "./client/nodes.js"
import { OVERVIEW } from "./client/overview.js"
import { ROSTER } from "./client/roster.js"
import { SETTINGS } from "./client/settings.js"
import { TIMELINE } from "./client/timeline.js"
import { SNAPSHOT } from "./client/snapshot.js"
import { AGENT_SETUP } from "./client/agent-setup.js"
import { TASK_DETAIL } from "./client/task-detail.js"
import { TASK_DISPATCH } from "./client/task-dispatch.js"
import { TASK_EDIT } from "./client/task-edit.js"
import { APPROVALS } from "./client/approvals.js"
import { CONTEXT } from "./client/context.js"
import { CONTEXT_EDIT } from "./client/context-edit.js"
import { DIAGNOSTICS } from "./client/diagnostics.js"
import { INTEGRATIONS } from "./client/integrations.js"
import { HOLDS } from "./client/holds.js"
import { RUNTIME } from "./client/runtime.js"
import { RUNTIME_PRICING } from "./client/runtime-pricing.js"
import { RUNTIME_PERMISSIONS } from "./client/runtime-permissions.js"
import { SHELL } from "./client/shell.js"
import { PLANNING } from "./client/planning.js"
import { WORKSPACE } from "./client/workspace.js"

const sections = [
  [
    "Runtime",
    [
      ["chat", "Chat", "message"],
      ["runtime-agents", "Runtime agents", "team"],
      ["runtime-permissions", "Permissions", "lock"],
      ["runtime-settings", "Runtime settings", "settings"],
      ["runtime-usage", "Usage", "clock"],
    ],
  ],
  [
    "Workspace",
    [
      ["overview", "Overview", "overview"],
      ["team", "Agents", "team"],
      ["sessions", "Channels", "sessions"],
      ["tasks", "Tasks", "tasks"],
      ["workflows", "Workflows", "workflows"],
      ["context", "Project context", "context"],
      ["workspace", "Git & ownership", "workspace"],
    ],
  ],
  [
    "Operations",
    [
      ["settings-integrations", "Integrations", "integrations"],
      ["activity", "Activity", "activity"],
      ["approvals", "Approvals", "approvals"],
      ["nodes", "Project nodes", "nodes"],
      ["settings", "Settings", "settings"],
    ],
  ],
] as const

const navigation = sections
  .map(
    ([label, items]) =>
      '<div class="nav-group"><div class="nav-label">' +
      label +
      "</div>" +
      items
        .map(
          ([route, name, key]) =>
            '<button type="button" data-nav="' +
            route +
            '">' +
            drawIcon(key) +
            "<span>" +
            name +
            '</span><span class="nav-counter" hidden></span></button>',
        )
        .join("") +
      "</div>",
  )
  .join("")

const client = [
  '"use strict"',
  "var ACTION_ROUTES=" + JSON.stringify(ACTION_ROUTES),
  "var resolveAction=" + resolveAction.toString(),
  "var dispatchAvailability=" + dispatchAvailability.toString(),
  "var queueState=" + queueState.toString(),
  "var permissionView=" + permissionView.toString(),
  "var runtimePermissionReview=" + runtimePermissionReview.toString(),
  "var permissionReviewInput=" + permissionReviewInput.toString(),
  "var completePermissionReview=" + completePermissionReview.toString(),
  "var permissionLines=" + permissionLines.toString(),
  "var permissionPolicyAdvice=" + permissionPolicyAdvice.toString(),
  "var permissionEffect=" + permissionEffect.toString(),
  "var sessionGrantLabel=" + sessionGrantLabel.toString(),
  "var rtPermissionReceipt=" + permissionReceipt.toString(),
  "var rtPermissionFailure=" + permissionFailure.toString(),
  "var rtPermissionObservation=" + permissionObservation.toString(),
  "var rtPermissionRecovery=" + permissionRecovery.toString(),
  "var rtPermissionEntryVisible=" + permissionEntryVisible.toString(),
  "var rtPermissionRestrictionPath=" + permissionRestrictionPath.toString(),
  "var rtPermissionSnapshotKnown=" + permissionSnapshotKnown.toString(),
  "var rtStartupRetry=" + startupRetry.toString(),
  "var rtWithheldRuntime=" + withheldRuntime.toString(),
  "var rtFileScopeIssue=" + fileScopeIssue.toString(),
  "var gitView=" + gitView.toString(),
  "var handoffView=" + handoffView.toString(),
  "var dispatchView=" + dispatchView.toString(),
  "var lifecycleChoice=" + lifecycleChoice.toString(),
  "var matchesLifecycleReceipt=" + matchesLifecycleReceipt.toString(),
  "var matchesQueueReceipt=" + matchesQueueReceipt.toString(),
  "var matchesDispatchReceipt=" + matchesDispatchReceipt.toString(),
  "var validHistoryWindow=" + validHistoryWindow.toString(),
  "var cleanDisplayText=" + cleanDisplayText.toString(),
  "var showFormatting=" + showFormatting.toString(),
  "var cleanDisplayLine=(value)=>cleanDisplayText(value)",
  "var iconPaths=" + JSON.stringify(paths) + ", drawIcon=" + drawIcon.toString(),
  "var icon=function(key){return drawIcon(key,iconPaths)}",
  "var hosts=" + JSON.stringify(JOIN_HOSTS),
  "var networkMethods=" + JSON.stringify(OWNER_METHODS),
  "var netFrame=" + JSON.stringify(PEER_FRAME),
  "var networkBody=" + networkBody.toString(),
  "var networkPeerDisplay=" + networkPeerDisplay.toString(),
  "var networkDelivery=" + networkDelivery.toString(),
  "var taskIncluded=" + taskIncluded.toString(),
  "var networkTaskAccess=" + networkTaskAccess.toString(),
  "var networkTaskGuide=" + networkTaskGuide.toString(),
  "var networkTaskReview=" + networkTaskReview.toString(),
  "var networkReportCount=" + reportCount.toString(),
  "var networkValidReports=" + validReports.toString(),
  "var networkTaskReceipt=" + networkTaskReceipt.toString(),
  "var networkTaskLabel=" + networkTaskLabel.toString(),
  "var networkTaskCapacity=" + networkTaskCapacity.toString(),
  "var rtSettingRanges=" + JSON.stringify(SETTING_RANGES),
  "var rtPresets=" + JSON.stringify(PROVIDER_PRESETS),
  "var rtProviderAddress=" + providerAddress.toString(),
  "var rtProviderReplacementNote=" + providerReplacementNote.toString(),
  "var rtHidden=" + containsRedaction.toString(),
  "var deploymentOutcome=" + deploymentOutcome.toString(),
  "var deploymentTextIssue=" + deploymentTextIssue.toString(),
  "var deploymentEffect=" + deploymentEffect.toString(),
  "var workerBudgetNotice=" + workerBudgetNotice.toString(),
  "var rtCompletePrice=" + completePrice.toString(),
  "var rtPriceView=" + priceView.toString(),
  "var rtPriceMax=" + MODEL_PRICE_RANGE[1],
  "var rtPriceLabel=" + priceLabel.toString(),
  "var rtPriceInput=" + priceInput.toString(),
  "var rtConfirmedPrice=" + confirmedPrice.toString(),
  "var deploymentDefaults=" + deploymentDefaults.toString(),
  "var rtToolNames=" + JSON.stringify(TOOL_NAMES),
  "var rtWorkerTextLimits=" + JSON.stringify(WORKER_TEXT_LIMITS),
  "var rtToolGrant=" + toolGrant.toString(),
  "var networkGuide=" + networkGuide.toString(),
  "var networkChannelGuide=" + networkChannelGuide.toString(),
  "var networkPeerGuide=" + networkPeerGuide.toString(),
  "var netPeerRecovery=" + JSON.stringify(NETWORK_PEER_RECOVERY),
  "var networkPeerReceipt=" + networkPeerReceipt.toString(),
  "var netPeerState=" + networkPeerState.toString(),
  "var currentPeerCheck=" + currentPeerCheck.toString(),
  "var networkPeerNotes=" + networkPeerNotes.toString(),
  "var networkSyncReport=" + networkSyncReport.toString(),
  "var networkReview=" + networkReview.toString(),
  "var networkListener=" + networkListener.toString(),
  "var networkReceipt=" + networkReceipt.toString(),
  "var networkProfilePreview=" + networkProfilePreview.toString(),
  "var networkAuditTitle=" + networkAuditTitle.toString(),
  REQUESTS,
  ACCESS_SCRIPT,
  DIALOGS,
  WORKFLOW_SCRIPT,
  TEAM_WORKFLOW_SCRIPT,
  ROSTER,
  CHANNELS,
  BOARD,
  ACTIVITY,
  NODES,
  OVERVIEW,
  SETTINGS,
  PLANNING,
  WORKSPACE,
  TIMELINE,
  SNAPSHOT,
  AGENT_SETUP,
  TASK_DETAIL,
  TASK_DISPATCH,
  TASK_EDIT,
  APPROVALS,
  CONTEXT,
  CONTEXT_EDIT,
  DIAGNOSTICS,
  INTEGRATIONS,
  HOLDS,
  RUNTIME,
  RUNTIME_PRICING,
  RUNTIME_PERMISSIONS,
  NETWORK,
  NETWORK_AGENTS,
  NETWORK_CHANNELS,
  NETWORK_PEERS,
  NETWORK_ACTIVITY,
  NETWORK_TASKS,
  SHELL,
  "consoleLink.connect()",
].join(";\n")
if (/<\/script/i.test(client)) throw new Error("The offline console contains an unexpected script terminator.")

export const GUI_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>OpenComms</title>
<style>${THEME}${RUNTIME_STYLES}${FORMS}${CHANNEL_STYLES}${OVERVIEW_STYLES}${AGENT_STYLES}${TASK_STYLES}${APPROVAL_STYLES}${CONTEXT_STYLES}${ACTIVITY_STYLES}${INTEGRATION_STYLES}${GIT_STYLES}${NETWORK_STYLES}${RESPONSIVE}</style>
</head>
<body>
<a href="#view" class="skip-link">Skip to content</a>
<div class="app-shell" inert>
<aside class="sidebar" id="sidebar" aria-label="Workspace navigation">
  <div class="brand">${brand}<span>OpenComms</span><span class="version" id="version"></span></div>
  <button class="project-switch" id="projectBtn">${drawIcon("context")}<span><span class="project-label">Project</span><span id="projectPath">Choose a project</span></span>${drawIcon("more")}</button>
  <nav class="nav" aria-label="Primary"><div class="nav-group"><button type="button" data-nav="network">${drawIcon("network")}<span>Network</span><span class="nav-counter" hidden></span></button></div>${navigation}</nav>
  <div class="sidebar-footer">
    <div class="connection offline" id="connection"><span class="connection-dot"></span><span>Coordinator</span><span id="connectionText">Connecting</span></div>
    <button class="link" id="healthBtn">Local diagnostics ${drawIcon("arrow")}</button>
  </div>
</aside>
<button id="navShade" tabindex="-1" aria-label="Dismiss navigation" hidden></button>
<main class="main">
  <header class="topbar">
    <button id="navToggle" type="button" class="ghost square" aria-label="Open navigation" aria-controls="sidebar" aria-expanded="false">${drawIcon("menu")}</button>
    <h1 class="page-title" id="pageTitle">Overview</h1>
    <div class="top-actions">
      <span class="sr-only" id="topConnection" role="status">Connecting</span>
      <button type="button" id="quickFind" class="quick-find" aria-label="Find a view or command">${drawIcon("search")}<span>Go to</span><kbd>Ctrl K</kbd></button>
      <button id="refreshBtn" type="button" class="ghost square" aria-label="Refresh current view" title="Refresh current view">${drawIcon("refresh")}</button>
      <button class="danger" id="emergencyBtn">Stop coordination</button>
    </div>
  </header>
  <div id="emergencyStatus" hidden></div>
  <div class="content" id="view" tabindex="-1"></div>
</main>
</div>
<div id="modalRoot"></div>
<div id="toastRoot" role="status" aria-live="polite"></div>
<script>${client}</script>
</body>
</html>`
