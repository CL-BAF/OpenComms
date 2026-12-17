export const INTEGRATION_STYLES = String.raw`
.setup-modes {
  margin-top: -4px;
  overflow-x: auto;
  scrollbar-width: thin;
  flex-wrap: nowrap;
}
.setup-modes button {
  flex-shrink: 0;
  gap: 8px;
}
.setup-modes span {
  color: var(--muted);
  font-size: 11px;
}
.setup-split {
  display: grid;
  grid-template-columns: minmax(336px, 0.85fr) minmax(0, 1.45fr);
  gap: var(--gap);
  align-items: start;
}
.setup-choices {
  min-width: 0;
  border-radius: 8px;
  border: 1px solid var(--line);
  overflow: hidden;
  background: var(--surface);
}
.setup-choices .integration-row.setup-choice {
  text-align: left;
  border: 0;
  border-radius: 0;
  width: 100%;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 7px;
  color: var(--text);
  white-space: normal;
  padding: var(--row) 15px;
  background: transparent;
  border-left: 3px solid transparent;
}
.setup-choices .setup-choice + .setup-choice {
  border-top: 1px solid var(--line);
}
.setup-choices .setup-choice:hover {
  background: var(--surface-2);
}
.setup-choices .setup-choice:focus-visible {
  outline-offset: -3px;
}
.setup-choices .setup-choice[aria-pressed="true"] {
  border-left-color: var(--accent);
  background: var(--wash);
}
.setup-label,
.setup-heading {
  display: flex;
  align-items: baseline;
  gap: 5px 12px;
  justify-content: space-between;
  flex-wrap: wrap;
  overflow-wrap: anywhere;
}
.setup-label {
  font-size: 14px;
  font-weight: 600;
}
.setup-label small,
.setup-heading small {
  font-size: 12px;
  color: var(--muted);
  font-weight: 400;
}
.setup-label .setup-installed,
.observed-verified,
.setup-change {
  color: var(--accent);
}
.setup-label .setup-broken,
.setup-label .setup-outdated,
.setup-issues {
  color: var(--warn);
}
.setup-stages {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 15px;
  color: var(--muted);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.setup-stages b {
  font-weight: 400;
  color: var(--text);
}
#setupGuide {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 13px;
  line-height: 1.55;
  scroll-margin-top: calc(var(--bar) + 12px);
}
.setup-heading h3 {
  font-size: 17px;
  margin-bottom: 0;
}
#setupGuide p {
  margin: 6px 0;
}
#setupGuide .setup-heading p {
  margin: 2px 0;
  color: var(--muted);
}
.setup-evidence {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1px;
  border: 1px solid var(--line);
  border-radius: 7px;
  overflow: hidden;
  background: var(--line);
  margin: 14px 0 10px;
}
.setup-evidence > div {
  background: var(--surface-2);
  padding: 10px 12px;
}
.setup-evidence dt,
.setup-caps dt {
  font-size: 12px;
  color: var(--muted);
}
.setup-evidence dd,
.setup-caps dd {
  margin: 0;
}
.setup-evidence dd {
  font-weight: 600;
  font-size: 14px;
}
.setup-caps {
  display: grid;
  gap: 3px;
  margin: 0 0 10px;
}
.setup-caps > div {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: 6px;
}
.setup-caps dd {
  font-size: 12px;
}
.setup-block,
.setup-info {
  border-top: 1px solid var(--line);
  padding-top: 12px;
  margin-top: 14px;
}
.setup-block h4 {
  font-size: 14px;
  margin: 0 0 6px;
}
.setup-block ol,
.setup-block ul {
  margin: 0;
  padding-left: 18px;
}
.setup-block li + li {
  margin-top: 5px;
}
.setup-block li::marker {
  color: var(--dim);
}
.setup-block .detail-actions {
  margin: 14px 0;
}
.setup-trust,
.setup-change {
  border-left: 2px solid var(--accent);
  padding: 6px 12px;
  background: var(--wash);
}
.setup-command {
  background: var(--page);
  padding: 12px 14px;
  margin: 14px 0;
  border-radius: 6px;
}
.setup-command label {
  margin-bottom: 5px;
}
.setup-command pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  color: var(--text);
  max-width: 100%;
  font: 12px/1.45 var(--mono);
}
.setup-info,
#setupReference,
.setup-command p {
  font-size: 12px;
  color: var(--muted);
}
#setupReference summary {
  cursor: pointer;
  color: var(--accent);
  margin-top: 12px;
}
@media (max-width: 1220px) {
  .setup-split {
    grid-template-columns: minmax(305px, 0.85fr) minmax(0, 1.4fr);
  }
}
@media (max-width: 1080px) {
  .setup-split {
    grid-template-columns: minmax(0, 1fr);
  }
  .setup-choices {
    display: flex;
    overflow-x: auto;
    scroll-snap-type: x proximity;
    scrollbar-width: thin;
  }
  .setup-choices .integration-row.setup-choice {
    flex: 1 0 290px;
    scroll-snap-align: start;
  }
  .setup-choices .setup-choice + .setup-choice {
    border-top: 0;
  }
}
@media (max-width: 550px) {
  .setup-evidence {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .setup-evidence > div {
    padding: 8px 10px;
  }
  .setup-evidence dd {
    font-size: 13px;
  }
  .setup-choices .integration-row.setup-choice {
    flex-basis: min(288px, 88%);
  }
}
`
