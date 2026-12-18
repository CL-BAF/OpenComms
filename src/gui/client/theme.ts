export const THEME = String.raw`
:root {
  color-scheme: dark;
  --page: #0e1116;
  --rail: #12161c;
  --surface: #151a21;
  --surface-2: #1b212a;
  --surface-3: #232c37;
  --line: #2a323e;
  --line-strong: #404c5c;
  --text: #edf2f8;
  --muted: #aab6c7;
  --dim: #94a2b5;
  --accent: #58e1c1;
  --wash: #16332f;
  --good: #78e2ae;
  --warn: #efbd73;
  --bad: #ff999b;
  --info: #91bbff;
  --violet: #c6b2ff;
  --mono: "Cascadia Code", "SFMono-Regular", Consolas, "Liberation Mono", monospace;
  --gutter: clamp(18px, 3vw, 48px);
  --gap: 20px;
  --pad: 19px;
  --row: 13px;
  --nav: 224px;
  --bar: 64px;
}
:root.compact {
  --pad: 12px;
  --row: 8px;
  --gap: 12px;
  --bar: 54px;
}
:root.contrast {
  --page: #030406;
  --surface: #10151b;
  --line: #59697a;
  --line-strong: #9caec5;
  --text: #fff;
  --muted: #d0dcec;
  --dim: #c2cfe0;
  --accent: #72ffdd;
}
* {
  box-sizing: border-box;
  scrollbar-width: thin;
  scrollbar-color: var(--line-strong) transparent;
}
[hidden] {
  display: none !important;
}
html {
  min-height: 100%;
  scroll-padding-top: calc(var(--bar) + 12px);
}
body {
  margin: 0;
  background: var(--page);
  color: var(--text);
  font:
    14px/1.5 system-ui,
    "Segoe UI",
    sans-serif;
  overflow-wrap: anywhere;
}
:where(h1, h2, h3, h4, p, ul, ol, dl, pre, figure) {
  margin: 0;
}
:where(h1, h2, h3, h4) {
  line-height: 1.3;
  letter-spacing: -0.015em;
  font-weight: 600;
}
h1 {
  font-size: 19px;
}
h2 {
  font-size: 17px;
}
h3 {
  font-size: 15px;
}
h4 {
  font-size: 14px;
}
p + p {
  margin-top: 8px;
}
p,
small {
  color: var(--muted);
}
a {
  color: var(--accent);
  text-underline-offset: 3px;
}
strong,
b {
  font-weight: 600;
}
code,
kbd,
pre,
.mono,
.command,
.diagnostic-value {
  font: 12.5px/1.55 var(--mono);
  font-variant-numeric: tabular-nums;
}
pre,
.context,
.summary {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
kbd {
  font-size: 11px;
  line-height: 18px;
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  border-radius: 4px;
  padding: 0 5px;
  color: var(--muted);
}
::selection {
  background: #1a655b;
  color: #fff;
}
.icon,
.brand-mark {
  display: inline-block;
  width: 17px;
  height: 17px;
  flex: none;
  vertical-align: middle;
  pointer-events: none;
}
button,
input,
select,
textarea {
  margin: 0;
  max-width: 100%;
  min-width: 0;
  color: inherit;
  font-family: inherit;
  font-size: inherit;
  font-weight: inherit;
  font-style: inherit;
  line-height: inherit;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
}
button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  background: var(--surface-2);
  padding: 7px 12px;
  cursor: pointer;
  font-weight: 600;
  font-size: 13px;
  line-height: 1.45;
  min-height: 35px;
  transition:
    background-color 0.12s,
    border-color 0.12s,
    color 0.12s;
}
button:hover:enabled {
  border-color: #64758b;
  background: var(--surface-3);
}
button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
button.primary {
  background: var(--accent);
  color: #082720;
  font-weight: 700;
  border-color: transparent;
}
button.primary:enabled:hover {
  background: #90f3d9;
  border-color: transparent;
}
button.ghost {
  background: transparent;
  border-color: transparent;
  color: var(--muted);
}
button.ghost:hover:enabled {
  color: var(--text);
  background: var(--surface-2);
  border-color: transparent;
}
button.square {
  padding: 7px;
  aspect-ratio: 1/1;
  min-width: 35px;
}
button.danger {
  color: var(--bad);
  background: #241a20;
  border-color: #5d343c;
}
button.danger:enabled:hover {
  color: #ffc3c4;
  border-color: #a55b65;
  background: #351f27;
}
button.resuming {
  color: var(--good);
  border-color: #355a50;
  background: var(--wash);
}
button.small {
  font-size: 12px;
  min-height: 29px;
  padding: 4px 9px;
}
button.small .icon,
.link .icon {
  width: 14px;
  height: 14px;
}
button.link,
.back {
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  gap: 6px;
  background: none;
  border: none;
  cursor: pointer;
  min-height: 24px;
  padding: 0;
  border-radius: 3px;
  text-align: left;
  color: var(--accent);
  font-weight: 600;
  font-size: 13px;
  text-decoration: none;
}
button.link:hover:enabled,
.back:hover {
  color: var(--text);
  background: none;
  text-decoration: underline;
  text-underline-offset: 4px;
}
.back {
  color: var(--muted);
  margin-bottom: 16px;
}
input:not([type="checkbox"], [type="radio"], [type="range"]),
select,
textarea {
  width: 100%;
  background: var(--page);
  font-size: 13px;
  padding: 8px 10px;
  min-height: 36px;
}
input[type="checkbox"],
input[type="radio"] {
  accent-color: var(--accent);
  width: 16px;
  height: 16px;
  flex: none;
}
input::placeholder,
textarea::placeholder {
  color: var(--dim);
}
input:disabled,
textarea:disabled,
select:disabled {
  opacity: 0.7;
  cursor: not-allowed;
}
textarea {
  min-height: 116px;
  resize: vertical;
}
:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
input:focus-visible,
textarea:focus-visible,
select:focus-visible {
  outline-offset: 0;
}
#view:focus {
  outline: none;
}
.skip-link:not(:focus),
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  pointer-events: none;
}
.skip-link:focus {
  z-index: 50;
  position: fixed;
  top: 8px;
  left: 8px;
  background: var(--page);
  padding: 10px;
}
summary {
  cursor: pointer;
  font-weight: 600;
}
summary:hover {
  color: var(--text);
}
.muted,
.loading {
  color: var(--muted);
}
.dim {
  color: var(--dim);
}
.good,
.state.Idle {
  color: var(--good);
}
.warning,
.cap-warning,
.state.Queued {
  color: var(--warn);
}
.error,
.state.Offline {
  color: var(--bad);
}
.info,
.state.Working {
  color: var(--info);
}
.eyebrow,
.section-label,
.waits,
.kv-label,
.nav-label,
.project-label,
.diagnostic-key {
  font-size: 11px;
  font-weight: 600;
  color: var(--dim);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}
.section-label {
  margin: 22px 0 9px;
}
.grow {
  flex: 1;
  min-width: 0;
}
.app-shell {
  display: grid;
  grid-template-columns: var(--nav) minmax(0, 1fr);
  min-height: 100vh;
}
.sidebar {
  position: sticky;
  top: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  height: 100vh;
  height: 100dvh;
  gap: 18px;
  border-right: 1px solid var(--line);
  background: var(--rail);
  padding: 0 12px;
  z-index: 6;
}
.brand {
  display: flex;
  flex-wrap: wrap;
  align-content: center;
  align-items: center;
  gap: 0 6px;
  white-space: nowrap;
  min-height: var(--bar);
  margin-bottom: -10px;
  padding: 0 5px;
  font-weight: 600;
  font-size: 16px;
  letter-spacing: -0.04em;
}
.brand-mark {
  color: var(--accent);
  width: 24px;
  height: 24px;
}
.version {
  color: var(--dim);
  margin-left: auto;
  font: 11px var(--mono);
  letter-spacing: normal;
}
.project-switch {
  background: var(--surface);
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  text-align: left;
  align-items: center;
  gap: 7px;
  padding: 10px 8px;
  border-color: var(--line);
  width: 100%;
  min-height: 59px;
}
.project-switch .icon {
  color: var(--muted);
}
.project-switch .icon:first-child {
  color: var(--accent);
  width: 19px;
  height: 19px;
}
.project-label {
  display: block;
  font-size: 10px;
  margin-bottom: 2px;
}
#projectPath {
  display: block;
  text-overflow: ellipsis;
  overflow: hidden;
  white-space: nowrap;
  font-size: 13px;
}
.nav,
.nav-group {
  display: grid;
  gap: 2px;
}
.nav-group + .nav-group {
  margin-top: 16px;
}
.nav-label {
  margin: 2px 10px 6px;
  color: var(--dim);
  font-size: 10.5px;
  letter-spacing: 0.1em;
}
.nav button {
  background: none;
  border: 1px solid transparent;
  color: var(--muted);
  border-radius: 6px;
  padding: 7px 10px;
  justify-content: flex-start;
  gap: 11px;
  font-size: 13.5px;
  font-weight: 400;
  text-align: left;
}
.nav button:hover:enabled {
  background: var(--surface-2);
  color: var(--text);
  border-color: transparent;
}
.nav button.active,
.nav button.active:hover {
  background: var(--wash);
  color: var(--accent);
  font-weight: 600;
}
.nav-counter,
.count {
  margin-left: auto;
  min-width: 20px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--surface-3);
  color: var(--muted);
  font: 12px var(--mono);
  text-align: center;
}
.sidebar-footer {
  margin-top: auto;
  border-top: 1px solid var(--line);
  padding: 14px 8px 15px;
  font-size: 12px;
  color: var(--muted);
}
.connection {
  display: flex;
  align-items: center;
  gap: 7px;
  color: var(--good);
}
.connection-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.connection.offline {
  color: var(--bad);
}
.connection.reconnecting {
  color: var(--warn);
}
.connection span:nth-child(2) {
  color: var(--text);
}
#connectionText {
  margin-left: auto;
}
#healthBtn {
  color: var(--dim);
  font-size: 12px;
  margin-top: 5px;
}
#navToggle,
#navShade {
  display: none;
}
.main {
  min-width: 0;
}
.topbar,
.top-actions {
  display: flex;
  align-items: center;
}
.topbar {
  min-height: var(--bar);
  gap: 10px;
  position: sticky;
  top: 0;
  z-index: 4;
  border-bottom: 1px solid var(--line);
  padding: 10px var(--gutter);
  background: var(--page);
}
.page-title {
  font-size: 18px;
  font-weight: 600;
}
.top-actions {
  margin-left: auto;
  gap: 9px;
}
.quick-find {
  font-size: 13px;
  font-weight: 400;
  background: var(--surface);
  color: var(--muted);
  padding: 6px 8px 6px 10px;
  border-color: var(--line);
}
.quick-find kbd {
  margin-left: 20px;
}
#refreshBtn.rotating .icon {
  animation: rotate 1.1s linear infinite;
}
@keyframes rotate {
  to {
    transform: rotate(360deg);
  }
}
#emergencyStatus {
  display: flex;
  align-items: center;
  gap: 12px;
  background: #30271d;
  color: var(--warn);
  border-bottom: 1px solid #755d3a;
  padding: 10px var(--gutter);
  font-size: 13px;
}
#emergencyStatus strong {
  margin-right: 6px;
}
.content {
  max-width: 1590px;
  margin: 0 auto;
  padding: calc(var(--gap) + 4px) var(--gutter) 64px;
}
.start {
  padding: clamp(50px, 13vh, 160px) 0 24px;
  max-width: 440px;
  margin: auto;
  text-align: center;
}
.start-emblem {
  display: inline-grid;
  place-items: center;
  width: 52px;
  height: 52px;
  border-radius: 14px;
  background: var(--wash);
  color: var(--accent);
  margin-bottom: 22px;
}
.start-emblem .icon {
  width: 26px;
  height: 26px;
}
.start h2 {
  margin: 9px 0;
  font-size: 24px;
}
.start p {
  margin-bottom: 20px;
}
.toolbar,
.detail-title-row,
.section-head,
.session-head,
.session-meta,
.agent-row,
.data-row,
.diagnostic-row,
.integration-row,
.flow-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
}
.toolbar,
.detail-title-row {
  margin-bottom: var(--gap);
  flex-wrap: wrap;
}
.toolbar > div:first-child,
.detail-title-row > div:first-child {
  flex: 1 1 260px;
}
.toolbar p,
.detail-desc {
  margin-top: 5px;
  color: var(--muted);
  font-size: 13px;
  max-width: 78ch;
}
.toolbar h2,
.detail-title {
  font-size: 18px;
}
.detail-actions,
.agent-actions,
.join-controls,
.inline-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.agent-actions {
  justify-content: flex-end;
}
.section-head {
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.section-head h2,
.section-head h3 {
  margin: 0;
  font-size: 15px;
}
.section-head .count {
  margin-left: 8px;
}
.grid,
.overview,
.tech-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 270px), 1fr));
  gap: 14px;
}
.overview {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr));
}
.tech-grid {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr));
  margin-top: 10px;
}
.panel,
.session-card,
.agent,
.surface-disabled,
.empty {
  min-width: 0;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--surface);
  padding: var(--pad);
}
.panel {
  margin-top: var(--gap);
}
.panel:first-child,
.grid > .panel {
  margin-top: 0;
}
.panel > h3 {
  margin-bottom: 12px;
}
.empty,
.surface-disabled {
  display: grid;
  justify-items: start;
  gap: 8px;
  color: var(--muted);
  border-style: dashed;
  border-color: var(--line-strong);
  background: transparent;
}
.empty strong,
.surface-disabled strong {
  color: var(--text);
}
.empty p {
  max-width: 75ch;
}
.empty button {
  margin-top: 5px;
}
.data-row,
.diagnostic-row,
.integration-row,
.flow-row {
  padding: var(--row) 0;
  border-top: 1px solid var(--line);
  font-size: 13px;
}
.data-row:first-child,
.diagnostic-row:first-child,
.integration-row:first-child,
.flow-row:first-child {
  border-top: 0;
  padding-top: 0;
}
.data-row:last-child,
.diagnostic-row:last-child,
.integration-row:last-child,
.flow-row:last-child {
  padding-bottom: 0;
}
table {
  border-collapse: collapse;
  width: 100%;
  font-size: 13px;
  text-align: left;
}
.table-wrap {
  max-width: 100%;
  overflow: auto;
}
th {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--dim);
}
th,
td {
  padding: var(--row) 12px;
  vertical-align: middle;
}
td {
  border-top: 1px solid var(--line);
}
td:first-child,
th:first-child {
  padding-left: 0;
}
td:last-child,
th:last-child {
  padding-right: 0;
}
tr:hover td {
  background: var(--surface-2);
}
.kv-value {
  margin-top: 4px;
}
.agent,
.recent-project {
  padding: var(--row) 14px;
}
.panel .agent {
  background: var(--surface-2);
}
.agents,
.integration-list,
.diagnostic-list {
  display: grid;
  gap: 8px;
}
.agent-role,
.integration-name,
.session-name {
  font-weight: 600;
}
.agent-identity,
.role-line,
.session-meta,
.join-where,
.field-help,
.cap-warning,
.context,
details.tech {
  color: var(--muted);
  font-size: 12px;
  margin-top: 5px;
}
.cap-warning {
  color: var(--warn);
}
.context {
  max-height: 280px;
  overflow: auto;
}
.session-card {
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: stretch;
  flex-direction: column;
  justify-content: flex-start;
  gap: 9px;
  font-size: 14px;
  font-weight: 400;
}
.session-card:hover {
  border-color: var(--line-strong);
  background: var(--surface-2);
}
.session-name {
  font-size: 15px;
}
.session-desc {
  color: var(--muted);
  flex: 1;
  font-size: 13px;
}
.session-meta {
  padding-top: 10px;
  border-top: 1px solid var(--line);
  gap: 6px;
  flex-wrap: wrap;
}
.state {
  color: var(--muted);
  font-size: 12px;
}
.badge,
.pill,
.lead-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  vertical-align: middle;
  max-width: 100%;
  width: fit-content;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0;
  padding: 2px 7px;
  border: 1px solid var(--line-strong);
  border-radius: 5px;
  line-height: 1.45;
  color: var(--muted);
  background: var(--surface-2);
  overflow-wrap: anywhere;
}
.badge.active,
.badge.good,
.pill.running,
.pill.idle {
  color: var(--good);
  background: #142b26;
  border-color: #2d5146;
}
.badge.paused,
.badge.warning,
.pill.starting,
.pill.stale {
  color: var(--warn);
  background: #2a241b;
  border-color: #5e4930;
}
.badge.error,
.pill.failed,
.pill.offline,
.pill.stopped {
  color: var(--bad);
  background: #2e1d25;
  border-color: #583441;
}
.badge.info {
  color: var(--info);
  background: #19273e;
  border-color: #304669;
}
.badge.review {
  color: var(--violet);
  background: #282239;
  border-color: #453760;
}
.lead-chip {
  color: var(--accent);
  background: var(--wash);
  margin-left: 6px;
}
.lead-card {
  border-color: #366758;
}
.join-box {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 12px;
  align-items: end;
}
.join-controls {
  margin-bottom: 5px;
}
.command,
.summary {
  color: var(--text);
  background: var(--page);
  border: 1px solid var(--line);
  padding: 12px;
  border-radius: 6px;
}
.command {
  user-select: all;
}
.notice {
  border-left: 2px solid var(--accent);
  color: var(--muted);
  font-size: 13px;
  padding: 10px 13px;
  background: var(--surface-2);
  margin-top: 12px;
}
.notice.warning {
  border-color: var(--warn);
  color: var(--warn);
}
.settings-note {
  max-width: 80ch;
  color: var(--muted);
  font-size: 13px;
}
.diagnostic-value,
.integration-detail {
  color: var(--muted);
  text-align: right;
  max-width: 65%;
}
.tabbar {
  display: flex;
  gap: 7px;
  border-bottom: 1px solid var(--line);
  margin-bottom: var(--gap);
  overflow: auto;
  padding: 0 3px;
}
.tabbar button {
  flex: none;
  background: none;
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  color: var(--muted);
  padding: 9px 12px;
}
.tabbar button.active {
  color: var(--accent);
  border-color: var(--accent);
}
.tabbar button:focus-visible {
  outline-offset: -3px;
}
.inline-stats {
  gap: 9px 20px;
  color: var(--muted);
  font-size: 13px;
}
.inline-stats strong {
  color: var(--text);
}
.scheduler .section-head h3 {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.scheduler .inline-stats + p {
  margin-top: 8px;
}
.flow-row {
  display: grid;
  grid-template-columns: minmax(180px, 2fr) minmax(0, 3fr);
  gap: 12px 20px;
}
.flow-info strong {
  display: block;
  margin-top: 5px;
}
.stages {
  list-style: none;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 166px), 1fr));
  gap: 8px;
  padding: 0;
  margin: 0;
}
.stage {
  display: flex;
  text-align: left;
  gap: 8px;
  font-size: 12px;
  padding: 7px 9px;
  width: 100%;
  height: 100%;
}
.stage-index {
  color: var(--dim);
  font-variant-numeric: tabular-nums;
}
.stage-identity {
  flex: 1;
  min-width: 0;
}
.stage-roles {
  margin: 10px 0;
}
.stage-roles summary span {
  margin-left: 8px;
  font-weight: normal;
}
#stageRoleGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr));
  gap: 0 15px;
}
#stageRoleGrid label,
.stage-identity {
  overflow-wrap: anywhere;
}
.stage-role {
  display: block;
  font-size: 11px;
  font-weight: normal;
  margin-top: 4px;
  color: var(--dim);
}
.stage .pill {
  max-width: 45%;
}
@media (max-width: 1080px) {
  .flow-row {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 660px) {
  .stages {
    grid-template-columns: minmax(0, 1fr);
  }
}
.scheduler,
.form-extra {
  margin-top: 14px;
}
`
