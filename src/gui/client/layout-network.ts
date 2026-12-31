/** The same visual scale as the rest of the offline console. */
export const NETWORK_STYLES = String.raw`
.entry-options {
  max-width: 660px;
  margin: clamp(12px, 9vh, 112px) auto 0;
}
.entry-options h2 {
  font-size: clamp(26px, 3vw, 36px);
  letter-spacing: -0.035em;
  line-height: 1.16;
  margin-bottom: 10px;
}
.entry-options p {
  margin-bottom: 26px;
  font-size: 15px;
}
.entry-options button {
  display: grid;
  width: 100%;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: clamp(12px, 2vw, 20px);
  margin-bottom: 12px;
  padding: var(--pad);
  border-color: var(--line);
  border-radius: 12px;
  background: var(--surface);
  text-align: left;
  white-space: normal;
  color: var(--text);
}
.entry-options button:hover:enabled,
.entry-options button:focus-visible {
  border-color: var(--accent);
  background: var(--surface-2);
}
.entry-options strong {
  display: block;
  margin-bottom: 3px;
  font-size: 16px;
}
.entry-options strong + span {
  color: var(--muted);
  font-size: 14px;
  font-weight: 400;
}
.entry-options button > .icon {
  color: var(--muted);
}
.entry-options button:not(:first-of-type) .net-emblem {
  background: var(--surface-3);
  color: var(--muted);
}
@media (max-width: 520px), (max-height: 660px) {
  .entry-options {
    margin-top: 0;
  }
  .entry-options button {
    padding: 12px;
  }
  .entry-options .net-emblem {
    width: 34px;
    height: 34px;
    border-radius: 9px;
  }
  .entry-options .net-emblem .icon {
    width: 18px;
    height: 18px;
  }
}
#networkView {
  max-width: 1160px;
  margin: 0 auto;
  min-width: 0;
}
#networkView :where(nav, article, header, section, div, code) {
  min-width: 0;
}
.net-welcome {
  display: grid;
  grid-template-columns: minmax(0, 1.13fr) minmax(280px, 0.87fr);
  align-items: center;
  gap: clamp(30px, 6vw, 92px);
  max-width: 960px;
  margin: clamp(28px, 10vh, 128px) auto 0;
}
.net-emblem,
.net-avatar {
  display: inline-grid;
  place-items: center;
  width: 44px;
  height: 44px;
  flex: none;
  border-radius: 12px;
  background: var(--wash);
  color: var(--accent);
}
.net-emblem .icon {
  width: 22px;
  height: 22px;
}
.net-hero .net-emblem {
  width: 64px;
  height: 64px;
  border-radius: 18px;
}
.net-hero .net-emblem .icon {
  width: 32px;
  height: 32px;
}
.net-hero h2 {
  font-size: clamp(26px, 3vw, 39px);
  letter-spacing: -0.035em;
  line-height: 1.12;
  max-width: 18ch;
  margin: 22px 0 14px;
}
.net-hero p {
  max-width: 49ch;
  font-size: 15px;
  line-height: 1.65;
  margin-bottom: 26px;
}
.net-hero .primary {
  min-height: 42px;
  padding: 9px 16px;
  flex-direction: row-reverse;
}
.net-local {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 16px;
  color: var(--muted);
  font-size: 12px;
}
.net-local .icon {
  width: 14px;
  height: 14px;
}
.net-tutorial,
.net-card,
.net-overview,
.net-list {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 12px;
}
.net-card,
.net-overview {
  padding: var(--pad);
}
.net-card h2,
.net-card p {
  margin-bottom: 10px;
}
.net-tutorial {
  padding: clamp(20px, 2.8vw, 34px);
}
.net-tutorial h3 {
  font-size: 17px;
  margin-bottom: 22px;
}
.net-tutorial ol {
  padding: 0;
  list-style: none;
  counter-reset: steps;
  display: grid;
  gap: 22px;
}
.net-tutorial li {
  display: grid;
  position: relative;
  grid-template-columns: 32px 1fr;
  gap: 12px;
}
.net-tutorial li::before {
  counter-increment: steps;
  content: counter(steps);
  border-radius: 50%;
  border: 1px solid var(--line-strong);
  background: var(--surface-2);
  color: var(--accent);
  font: 600 13px var(--mono);
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
}
.net-tutorial li:not(:last-child)::after {
  content: "";
  position: absolute;
  left: 16px;
  top: 37px;
  bottom: -16px;
  border-left: 1px solid var(--line-strong);
}
.net-tutorial p,
.net-agent p,
.net-section p,
.net-footnote {
  font-size: 13px;
  margin-top: 4px;
}
.net-heading,
.net-row,
.net-label,
.net-brand,
.net-node-id,
.net-controls,
.net-hint {
  display: flex;
  align-items: center;
  gap: 10px;
}
.net-brand {
  gap: 12px;
}
.net-heading,
.net-row {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px;
}
.net-controls,
.net-label,
.net-node-id {
  flex-wrap: wrap;
  gap: 8px;
}
.net-overview h2 {
  font-size: 20px;
}
.net-overview code,
.net-node-id,
.net-expected {
  color: var(--muted);
}
.net-node-id {
  margin-top: 12px;
  font-size: 12px;
  line-height: 1.5;
}
.net-node-id code,
.net-expected {
  overflow-wrap: anywhere;
  user-select: all;
}
.net-node-id button {
  padding: 2px 6px;
  min-height: 26px;
}
.net-node-id .icon {
  width: 14px;
  height: 14px;
}
.net-tag,
.net-tabs button span {
  display: inline-flex;
  align-items: center;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.35;
  gap: 6px;
  letter-spacing: normal;
  border-radius: 5px;
  padding: 2px 6px;
  background: var(--surface-3);
  color: var(--muted);
}
.net-tag:first-letter {
  text-transform: uppercase;
}
.net-tag::before {
  content: "";
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: currentColor;
}
.net-good {
  color: var(--good);
  background: var(--wash);
}
.net-info {
  color: var(--info);
}
.net-warn,
.net-hint.attention {
  color: var(--warn);
}
.net-bad {
  color: var(--bad);
}
.net-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 0 18px;
  border-bottom: 1px solid var(--line);
  margin: 16px 0 20px;
}
.net-tabs button {
  align-items: center;
  color: var(--muted);
  background: none;
  border: 0;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  padding: 10px 3px;
  margin-bottom: -1px;
}
.net-tabs button:enabled:hover {
  background: var(--surface-2);
}
.net-tabs button[aria-current="page"] {
  border-bottom-color: var(--accent);
  color: var(--accent);
}
.net-steps {
  display: flex;
  align-items: center;
  gap: 10px 24px;
  list-style: none;
  padding: 0;
  margin: 0 0 22px;
  flex-wrap: wrap;
}
.net-steps li {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
  font-size: 13px;
}
.net-steps li > span {
  display: grid;
  place-items: center;
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--surface-2);
  border: 1px solid var(--line-strong);
  font: 12px var(--mono);
}
.net-steps .done > span,
.net-steps [aria-current="step"] > span {
  color: var(--accent);
  background: var(--wash);
  border-color: var(--wash);
}
.net-steps [aria-current="step"] {
  color: var(--text);
  font-weight: 600;
}
.net-steps [aria-current="step"] > span {
  border-color: var(--accent);
}
.net-steps .icon {
  width: 15px;
  height: 15px;
}
.net-section {
  margin: 22px 0 14px;
}
.net-empty {
  text-align: center;
  border-radius: 10px;
  padding: 42px 20px;
  border: 1px dashed var(--line-strong);
}
.net-empty > .icon {
  width: 28px;
  height: 28px;
  margin-bottom: 14px;
  color: var(--dim);
}
.net-empty p {
  max-width: 50ch;
  margin: 6px auto 0;
  font-size: 13px;
}
.net-list > article,
.net-list > p {
  padding: var(--pad);
}
.net-list > article + article {
  border-top: 1px solid var(--line);
}
.net-room-chooser {
  display: grid;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  max-width: 480px;
}
.net-room-chooser select {
  min-width: 0;
  width: 100%;
  font-family: var(--mono);
}
#netRoomPanel {
  scroll-margin-top: 88px;
}
.net-records,
.net-pager,
.net-page-error {
  margin-top: 16px;
}
.net-pager,
.net-page-error {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 13px;
  color: var(--muted);
}
.net-pager {
  justify-content: flex-end;
}
.net-records article {
  overflow-wrap: anywhere;
}
.net-coordinator {
  margin-top: 16px;
  overflow-wrap: anywhere;
}
.net-coordinator h3,
#netRoomPanel .net-heading h3 {
  font-size: 15px;
}
.net-coordinator code {
  display: block;
  margin-top: 6px;
  font-size: 13px;
}
.net-coordinator p {
  margin-bottom: 0;
}
.net-coordinator .net-footnote {
  margin-top: 10px;
}
.net-task-filters button[aria-pressed="true"] {
  color: var(--accent);
  border-color: var(--accent);
  background: var(--wash);
}
.net-task-filters button span {
  font-variant-numeric: tabular-nums;
  font-size: 12px;
}
.net-task .net-label {
  font-size: 12px;
  color: var(--muted);
}
.net-task progress {
  max-width: 120px;
  height: 8px;
  accent-color: var(--accent);
}
.net-task > .net-controls {
  margin-top: 16px;
}
.net-task details .net-peer-text,
#modalForm .net-peer-text {
  overflow-wrap: anywhere;
}
#modalForm .net-peer-text + .net-hint {
  margin-top: 16px;
}
.net-records .net-label {
  margin-top: 8px;
}
.net-records h3 {
  font-size: 15px;
  line-height: 1.5;
}
.net-records h3 span,
.net-records time {
  font-size: 12px;
  font-weight: 400;
  color: var(--muted);
}
.net-records .net-row strong {
  font: 12px/1.5 var(--mono);
  user-select: all;
}
.net-peer-text {
  margin: 14px 0 0;
  padding: 11px 14px;
  background: var(--surface-2);
  border-inline-start: 3px solid var(--line-strong);
  border-radius: 2px 8px 8px 2px;
  min-width: 0;
}
.net-peer-text span {
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
}
.net-peer-text div {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  unicode-bidi: plaintext;
  margin-top: 6px;
  font-size: 14px;
  line-height: 1.6;
  color: var(--text);
  user-select: text;
}
.net-member p {
  color: var(--muted);
  font-size: 12px;
  margin-top: 6px;
}
#networkView :where(h3, code, strong, button),
.net-summary li {
  overflow-wrap: anywhere;
}
.net-member code {
  font-size: 12px;
}
.net-folder {
  margin: 16px 0 20px;
  font-size: 13px;
}
.net-folder summary {
  cursor: pointer;
  color: var(--accent);
  width: fit-content;
  padding: 5px 0;
}
.net-folder ol {
  padding-left: 20px;
  max-width: 76ch;
}
.net-folder li + li {
  margin-top: 7px;
}
.net-peer p,
.net-folder li,
#netPeerResult p {
  color: var(--muted);
  font-size: 13px;
  line-height: 1.55;
}
.net-peer p {
  margin-top: 8px;
}
.net-peer h3 {
  overflow-wrap: anywhere;
}
.net-node-id.net-file {
  margin-top: 12px;
  background: var(--page);
  border: 1px solid var(--line);
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12px;
}
.net-file code {
  flex: 1 1 185px;
  overflow-wrap: anywhere;
  min-width: 0;
}
.net-file button {
  flex: none;
}
#netDelivery .net-row {
  max-width: 630px;
}
#netDelivery .net-summary {
  max-height: 16rem;
  overflow: auto;
  user-select: text;
}
#netDeliveryHeading {
  margin-bottom: 8px;
}
#net-sync {
  margin-top: 8px;
}
#netPeerResult .net-row strong {
  overflow-wrap: anywhere;
}
.net-audit {
  margin-top: 26px;
  padding-top: 16px;
  border-top: 1px solid var(--line);
}
.net-audit summary {
  font-size: 14px;
  width: fit-content;
  cursor: pointer;
  font-weight: 600;
}
.net-audit ol {
  padding: 0;
  margin: 12px 0;
  max-height: 420px;
  overflow: auto;
  list-style: none;
}
.net-audit ol > li {
  display: grid;
  gap: 12px;
  grid-template-columns: 150px minmax(0, 1fr);
  padding: 12px 0;
  border-top: 1px solid var(--line);
  font-size: 13px;
}
.net-audit time,
.net-audit code {
  font-size: 12px;
  color: var(--muted);
}
.net-audit code {
  display: block;
  margin-top: 4px;
}
#netOpenMembership.ghost {
  color: var(--accent);
  padding: 5px;
}
#netOpenMembership.primary {
  padding: 10px 14px;
  margin-top: 16px;
}
.net-list details {
  margin-top: 10px;
  font-size: 13px;
  color: var(--muted);
}
.net-list summary {
  cursor: pointer;
  width: fit-content;
  padding: 4px 0;
}
.net-list summary:hover {
  color: var(--text);
}
.net-list details .net-controls {
  margin-top: 10px;
}
.net-avatar {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  font: 600 14px var(--mono);
  background: var(--surface-3);
  color: var(--info);
}
.net-agent .net-caps {
  font-family: var(--mono);
  margin-top: 10px;
}
.net-footnote {
  margin-top: 16px;
  color: var(--dim);
}
.net-intro {
  margin-bottom: 16px;
}
.net-summary {
  padding: 0;
  list-style: none;
  font-size: 13px;
  background: var(--page);
  border: 1px solid var(--line);
  border-radius: 8px;
  margin: 14px 0;
}
.net-summary li {
  padding: 9px 12px;
  white-space: pre-wrap;
}
.net-summary li + li {
  border-top: 1px solid var(--line);
}
.net-row {
  padding: 10px 0;
  color: var(--muted);
  font-size: 13px;
  gap: 4px 12px;
}
.net-row + .net-row {
  border-top: 1px solid var(--line);
}
.net-row strong {
  color: var(--text);
}
.net-expected {
  display: block;
  margin-top: 8px;
}
.net-hint {
  gap: 8px;
  align-items: flex-start;
  padding: 12px 14px;
  border-radius: 8px;
  margin-top: 14px;
  color: var(--muted);
  font-size: 13px;
  background: var(--surface-2);
}
.net-hint .icon {
  margin-top: 2px;
}
#netSettingsText {
  font: 12.5px/1.45 var(--mono);
  height: clamp(112px, 25vh, 260px);
  margin-bottom: 14px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
#netExport {
  font-size: 13px;
}
@media (max-width: 940px) {
  .net-welcome {
    margin-top: 22px;
    grid-template-columns: 1fr;
    gap: 30px;
    max-width: 540px;
  }
  .net-hero h2 {
    max-width: 22ch;
  }
}
@media (max-width: 560px) {
  .net-audit ol > li {
    grid-template-columns: 1fr;
    gap: 5px;
  }
  .net-member .net-controls {
    width: 100%;
  }
  .net-member .net-controls button {
    flex: auto;
  }
  .net-task-filters {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .net-task-filters button {
    justify-content: space-between;
  }
  .net-welcome {
    margin-top: 4px;
  }
  .net-hero .net-emblem {
    width: 48px;
    height: 48px;
    border-radius: 13px;
  }
  .net-hero .net-emblem .icon {
    height: 24px;
    width: 24px;
  }
  .net-hero h2 {
    margin-top: 15px;
  }
  .net-steps {
    display: grid;
    gap: 8px;
  }
  .net-tabs {
    gap: 0 5px;
    justify-content: space-between;
  }
  .net-tabs button {
    font-size: 12px;
    padding: 10px 2px;
  }
  .net-tabs button:not(#netPanel-tasks) span {
    display: none;
  }
  .net-heading {
    align-items: flex-start;
  }
  .net-agent .net-brand {
    flex: 1 1 180px;
  }
  .net-controls > button,
  .net-overview button {
    font-size: 12px;
    padding: 7px 9px;
  }
  .net-node-id {
    gap: 4px 8px;
  }
  .net-tag {
    white-space: normal;
  }
  .net-list > article,
  .net-overview {
    padding: 14px;
  }
}
`
