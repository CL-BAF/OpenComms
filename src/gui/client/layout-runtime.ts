/** Styles for the native runtime console views (chat, agents, permissions, settings, usage). */
export const RUNTIME_STYLES = String.raw`
.chat-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--gap);
  align-items: start;
}
.chat-grid.with-side {
  grid-template-columns: minmax(0, 1fr) minmax(240px, 340px);
}
.chat-main {
  display: flex;
  flex-direction: column;
  min-height: 62vh;
  max-height: calc(100vh - 190px);
}
.chat-stream {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 4px 2px 12px;
}
.bubble {
  max-width: min(78ch, 92%);
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  padding: 9px 12px;
}
.bubble .who {
  font-size: 11px;
  color: var(--dim);
  margin-bottom: 4px;
  display: flex;
  gap: 8px;
  align-items: center;
}
.bubble.user {
  align-self: flex-end;
  background: var(--surface-3);
}
.bubble.peer,
.bubble.summary {
  align-self: flex-start;
  border-style: dashed;
}
.bubble.assistant {
  align-self: flex-start;
}
.bubble.streamed {
  border-color: var(--accent);
}
.md-p {
  margin: 0 0 6px;
}
.md-p:last-child {
  margin-bottom: 0;
}
.md-h {
  display: block;
  font-weight: 700;
  margin: 6px 0 4px;
}
.md-list {
  margin: 4px 0 8px 18px;
  padding: 0;
}
.md-list li {
  margin: 2px 0;
}
.bubble code,
.md-inline-code {
  font-family: var(--mono);
  font-size: 0.92em;
  background: var(--surface-3);
  border-radius: 4px;
  padding: 1px 4px;
}
.md-code {
  font-family: var(--mono);
  font-size: 12px;
  background: var(--surface-3);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 8px 10px;
  overflow-x: auto;
  margin: 6px 0;
  white-space: pre;
}
.md-code .kw {
  color: var(--violet);
  font-weight: 600;
}
.tool-row {
  align-self: stretch;
  max-width: 92%;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  padding: 0;
}
.tool-row summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 7px 10px;
  font-size: 12.5px;
  color: var(--muted);
}
.tool-row summary::-webkit-details-marker {
  display: none;
}
.tool-row summary .tool-name {
  font-family: var(--mono);
  color: var(--text);
}
.tool-row pre {
  margin: 0;
  border-top: 1px solid var(--line);
  padding: 8px 10px;
  font-family: var(--mono);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 260px;
  overflow-y: auto;
}
.tool-row .bad-mark {
  color: var(--bad);
  font-weight: 600;
}
.tool-row .good-mark {
  color: var(--good);
  font-weight: 600;
}
.chat-composer {
  display: flex;
  gap: 8px;
  align-items: flex-end;
  padding-top: 10px;
  border-top: 1px solid var(--line);
}
.chat-composer textarea {
  flex: 1;
  resize: vertical;
  min-height: 62px;
  max-height: 220px;
}
.rt-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  margin: 0 0 10px;
  padding: 9px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-2);
}
.chat-note {
  font-size: 12px;
  color: var(--dim);
  margin: 6px 2px 0;
}
.chat-side {
  position: sticky;
  top: 8px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: calc(100vh - 190px);
  overflow-y: auto;
}
.chat-side[hidden] {
  display: none;
}
.chat-side .panel-block {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  padding: 10px 12px;
}
.chat-side .panel-block h3 {
  margin: 0 0 6px;
  font-size: 12px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--dim);
}
.chat-side .mini-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  align-items: center;
  font-size: 12.5px;
  padding: 3px 0;
  border-bottom: 1px dashed var(--line);
}
.chat-side .mini-row:last-child {
  border-bottom: 0;
}
.est-badge {
  font-size: 10.5px;
  border: 1px solid var(--warn);
  color: var(--warn);
  border-radius: 999px;
  padding: 0 6px;
}
.rt-agent-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 10px;
}
.rt-agent-card {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  padding: 10px 12px;
  text-align: left;
  cursor: pointer;
  color: inherit;
  font: inherit;
  display: block;
  width: 100%;
}
.rt-agent-card.selected {
  border-color: var(--accent);
  background: var(--surface-3);
}
.rt-agent-card h3 {
  margin: 0 0 2px;
  font-size: 14px;
}
.rt-agent-card p {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
.rt-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 420px);
  gap: var(--gap);
  align-items: start;
}
.rt-net {
  width: 100%;
  height: auto;
  display: block;
}
.rt-net .net-edge {
  stroke: var(--line-strong);
  stroke-width: 1.2;
}
.rt-net .net-label {
  fill: var(--dim);
  font-size: 9px;
}
.rt-net .net-node {
  fill: var(--surface-3);
  stroke: var(--line-strong);
}
.rt-net .net-node.master {
  stroke: var(--accent);
}
.rt-net .net-node.running,
.rt-net .net-node.waiting_message,
.rt-net .net-node.waiting_permission,
.rt-net .net-node.initializing {
  stroke: var(--good);
}
.rt-net .net-node.failed,
.rt-net .net-node.blocked {
  stroke: var(--bad);
}
.rt-net .net-text {
  fill: var(--text);
  font-size: 9.5px;
  text-anchor: middle;
}
.rt-inspector {
  position: sticky;
  top: 8px;
}
.rt-inspector .detail-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.rt-lines {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 340px;
  overflow-y: auto;
}
.rt-lines .line {
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
  padding: 6px 9px;
  font-size: 12.5px;
}
.rt-lines .line .who {
  color: var(--dim);
  font-size: 11px;
}
.rt-lines .line p {
  margin: 2px 0 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.perm-card {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.perm-card .perm-meta {
  overflow-wrap: anywhere;
  font-size: 12px;
  color: var(--muted);
}
.perm-card .permission-body {
  max-height: 180px;
}
.perm-card .permission-buttons {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.rt-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.rt-table th {
  text-align: left;
  color: var(--dim);
  font-weight: 600;
  padding: 6px 8px;
  border-bottom: 1px solid var(--line-strong);
  white-space: nowrap;
}
.rt-table td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
  overflow-wrap: anywhere;
}
/* Provider actions and results stay with their connection at every panel width. */
.rt-settings .table-wrap {
  container-type: inline-size;
}
.rt-provider {
  border-bottom: 1px solid var(--line);
  padding: 12px 0;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.rt-price {
  min-width: 0;
  overflow-wrap: anywhere;
}
.rt-price-owner {
  color: var(--muted);
  margin-top: 0;
}
.rt-price-value {
  display: grid;
  gap: 5px;
  padding: 12px 14px;
  margin: 8px 0;
  border: 1px solid var(--line);
  border-radius: 9px;
  font-size: 13px;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
}
.rt-price-value span {
  color: var(--muted);
  font-size: 12px;
}
.rt-price input,
.rt-price code {
  min-width: 0;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}
.rt-price .inline-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(165px, 100%), 1fr));
}
.rt-price .check-row[hidden] {
  display: none;
}
.rt-price .field-help {
  margin-block: 12px;
}
.rt-price-owner {
  margin-bottom: 12px;
}
.rt-price input:not([type="checkbox"]) {
  width: 100%;
}
.rt-provider-row {
  display: grid;
  grid-template-columns: minmax(120px, 22%) minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px 16px;
}
.rt-provider-name,
.rt-provider-connection {
  min-width: 0;
  display: grid;
  gap: 3px;
}
.rt-provider-connection code {
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}
.rt-provider-name span,
.rt-provider-connection span {
  color: var(--muted);
  font-size: 12px;
}
.rt-provider-connection div,
.rt-provider-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
}
.rt-provider-actions {
  gap: 6px;
}
@container (max-width:650px) {
  .rt-provider-row {
    grid-template-columns: minmax(0, 1fr);
  }
  .rt-provider-name {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 4px 10px;
  }
  .rt-provider-actions button {
    flex: 1 0 auto;
  }
}
.rt-settings .rt-table td {
  min-width: 13ch;
}
[id^="rt-ptest-result-"] > p,
.rt-pick {
  max-width: 100%;
  overflow-wrap: anywhere;
}
.rt-pick {
  display: flex;
  flex-wrap: wrap;
  align-items: end;
  gap: 6px 10px;
  width: fit-content;
  margin: 6px 0;
}
.rt-pick label {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  max-width: 100%;
  font-size: 12px;
  color: var(--muted);
}
.rt-pick select {
  width: 340px;
  max-width: 100%;
}
/* Keep the preset picker separate from the saved connections. */
.rt-pick.rt-preset {
  position: static;
  max-width: 100%;
  margin-top: 12px;
}
#rtPresetNote p {
  margin: 4px 0;
  max-width: 80ch;
  overflow-wrap: anywhere;
}
.rt-table .num {
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.rt-settings {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
}
.rt-settings .panel-block {
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  padding: 12px 14px;
}
.rt-settings .panel-block h3 {
  margin: 0 0 8px;
  font-size: 13px;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--dim);
}
.rt-form {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px 10px;
  align-items: end;
}
.rt-form label {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
  color: var(--muted);
}
.rt-form [hidden] {
  display: none;
}
#rtProviderPanel {
  container-type: inline-size;
}
#rtProviderEditBar:not([hidden]) {
  grid-column: 1/-1;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  justify-content: space-between;
  align-items: center;
  overflow-wrap: anywhere;
}
#rtProviderEditBar span {
  min-width: 0;
}
#rtProviderForm input[readonly] {
  color: var(--muted);
}
@container (min-width:360px) {
  #rtProviderForm {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .rt-provider-url {
    grid-column: span 2;
  }
}
@container (min-width:740px) {
  #rtProviderForm {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
.rt-form textarea {
  min-height: 88px;
}
.rt-checks {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  font-size: 12.5px;
}
.rt-checks label {
  flex-direction: row;
  align-items: center;
  gap: 5px;
  color: var(--text);
}
.rt-json {
  font-family: var(--mono);
  font-size: 12px;
  min-height: 140px;
  width: 100%;
}
.rt-template-preview,
.review-box {
  font-family: var(--mono);
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--surface-3);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 10px;
  max-height: 46vh;
  overflow-y: auto;
}
.rt-template-preview {
  font: inherit;
  line-height: 1.5;
  margin: 6px 0 14px;
  max-height: 24vh;
}
.rt-facts {
  display: grid;
  grid-template-columns: minmax(110px, 30%) minmax(0, 1fr);
  gap: 4px 14px;
  margin: 6px 0 14px;
  font-size: 13px;
}
.rt-facts dt {
  color: var(--muted);
}
.rt-facts dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.rt-settings .rt-policy-warning {
  border-inline-start: 3px solid var(--warn);
  overflow-wrap: anywhere;
}
.rt-policy-warning button,
.rt-policy-note button {
  margin-top: 10px;
}
.rt-policy-section {
  margin: 18px 0 6px;
}
.rt-decision-find {
  display: grid;
  gap: 6px;
  max-width: 30rem;
  font-size: 13px;
}
.rt-decision-find input {
  min-width: 0;
  width: 100%;
}
#rtDecisionHistory summary {
  cursor: pointer;
  color: var(--muted);
}
#rtDecisionHistory code {
  user-select: all;
}
.rt-settings .rt-policy-warning h3,
.rt-policy-note p {
  color: var(--warn);
}
.rt-policy-warning p {
  max-width: 76ch;
  line-height: 1.5;
}
.rt-perm-facts dd,
.rt-scope {
  white-space: break-spaces;
  overflow-wrap: anywhere;
  font-family: var(--mono);
}
.rt-perm-facts .rt-full-line {
  grid-column: 1 / -1;
}
.rt-perm-facts dd.rt-full-line {
  border-inline-start: 3px solid var(--line);
  padding-inline-start: 12px;
}
#rtGrantEffect {
  border-inline-start: 3px solid var(--line);
  padding-inline-start: 12px;
}
.modal form:is([data-rt-permission], [data-rt-rule-form]) label:not(.check, [hidden]) {
  display: grid;
  gap: 6px;
  margin-bottom: 14px;
  grid-template-columns: minmax(0, 1fr);
}
@media (max-width: 480px) {
  .rt-perm-facts {
    grid-template-columns: minmax(0, 1fr);
  }
  .rt-perm-facts dd {
    margin-bottom: 6px;
  }
}
.rt-facts ins {
  text-decoration: none;
}
.rt-facts del {
  color: var(--muted);
}
.usage-null {
  color: var(--warn);
  font-style: italic;
}
@media (max-width: 900px) {
  .chat-grid.with-side {
    grid-template-columns: minmax(0, 1fr);
  }
  .chat-side {
    position: static;
    max-height: none;
  }
  .rt-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .rt-inspector {
    position: static;
  }
}
`
