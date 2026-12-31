export const CHANNEL_STYLES = String.raw`
.channel-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 32%);
  gap: var(--gap);
  align-items: start;
}
.channel-side {
  min-width: 0;
}
.channel-side .panel {
  padding: 15px;
}
.channel-side .overview {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  font-size: 13px;
}
.member {
  border-top: 1px solid var(--line);
  padding: var(--row) 0;
}
.member:last-child {
  padding-bottom: 0;
}
.member .detail-actions {
  margin-top: 10px;
}
.member .tech-grid {
  grid-template-columns: minmax(0, 1fr);
}
.member-connection {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-top: 6px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
}
.member-connection .badge {
  flex: none;
}
.join-panel .field {
  margin-bottom: 10px;
}
.setup-steps {
  list-style: none;
  counter-reset: setup;
  margin: 12px 0 0;
  padding: 0;
}
.setup-steps > li {
  border-top: 1px solid var(--line);
  padding: var(--row) 0;
}
.setup-step-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
}
.setup-step-head strong::before {
  counter-increment: setup;
  content: counter(setup) ". ";
}
.setup-steps summary {
  position: relative;
  padding-right: 18px;
  cursor: pointer;
}
.setup-steps summary::-webkit-details-marker {
  display: none;
}
.setup-steps summary::after {
  content: "›";
  position: absolute;
  top: 2px;
  right: 2px;
  color: var(--muted);
  font-size: 17px;
  line-height: 1;
}
.setup-steps details[open] > summary::after {
  transform: rotate(90deg);
}
.join-prompt {
  margin-top: 12px;
}
.join-prompt .primary {
  width: 100%;
}
.join-prompt h4 {
  margin: 16px 0 0;
}
.join-prompt pre {
  max-height: 280px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.join-panel .command {
  font-size: 12px;
  margin: 9px 0;
  overflow-wrap: anywhere;
}
.join-panel .cap-warning {
  font-size: 12px;
}
.session-name,
.detail-title {
  display: flex;
  align-items: center;
  gap: 7px;
}
.session-name .icon,
.detail-title .icon {
  color: var(--dim);
}
.session-card .session-desc {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
#conversation {
  height: clamp(520px, calc(100dvh - 205px), 1100px);
  padding: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: sticky;
  top: calc(var(--bar) + 12px);
}
.conversation-title,
.message-head,
.compose-head,
.compose-foot,
.message-tools,
.page-controls,
#replyState,
.trust-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.conversation-title,
.compose-foot,
#replyState {
  justify-content: space-between;
}
.conversation-title {
  border-bottom: 1px solid var(--line);
  padding: 12px var(--pad);
}
.conversation-title .count {
  margin-left: 4px;
}
#messageSearch {
  position: relative;
  flex: 0 1 246px;
}
#messageSearch input {
  padding: 6px 35px 6px 11px;
  min-height: 34px;
}
#messageSearch button {
  position: absolute;
  right: 1px;
  top: 1px;
  min-height: 32px;
  min-width: 32px;
  color: var(--muted);
}
.trust-line,
.composer-locked {
  font-size: 12px;
  color: var(--muted);
  padding: 9px var(--pad);
  background: var(--surface-2);
}
.trust-line {
  flex-wrap: nowrap;
}
.trust-line .icon {
  color: var(--warn);
  width: 14px;
  height: 14px;
}
.composer-locked {
  display: flex;
  align-items: center;
  gap: 8px;
}
#messageReceipt {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 12px var(--pad);
  background: var(--surface-2);
  border-block: 1px solid var(--line);
  border-inline-start: 3px solid var(--warn);
}
#sendState {
  flex: 1 1 240px;
  font-size: 13px;
  color: var(--text);
}
#messageScroll {
  flex: 1 1 auto;
  overflow: auto;
  min-height: 120px;
  overscroll-behavior: contain;
  outline-offset: -3px;
  padding: 0 var(--pad);
}
#historyRows > .empty {
  border: none;
  text-align: center;
  justify-items: center;
  padding: 44px 4%;
}
.message {
  position: relative;
  padding: 15px 0 15px 15px;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.message:first-child {
  border-top: 0;
}
.message::before {
  content: "";
  position: absolute;
  left: 0;
  top: 22px;
  border: 3px solid var(--info);
  border-radius: 50%;
}
.message.operator::before {
  border-color: var(--accent);
}
.message-head {
  font-size: 13px;
  color: var(--muted);
  column-gap: 7px;
}
.message-head strong {
  color: var(--text);
}
.message-head .icon {
  width: 14px;
  height: 14px;
  color: var(--dim);
}
.message-head time {
  color: var(--dim);
  margin-left: auto;
  font-size: 12px;
}
.peer-label {
  color: var(--warn);
  font-size: 11px;
}
.message-body {
  white-space: pre-wrap;
  margin: 7px 0;
  line-height: 1.55;
  user-select: text;
  unicode-bidi: plaintext;
}
.message-tools {
  color: var(--dim);
  font-size: 12px;
  gap: 10px;
}
.message-tools .link,
.page-controls .link {
  font-size: 12px;
}
.message-tools .link:first-of-type {
  margin-left: auto;
}
.reply-parent {
  font: 11.5px var(--mono);
  color: var(--dim);
  margin: 6px 0;
}
.envelope[open] {
  padding: 10px;
  background: var(--page);
  border-radius: 5px;
}
.envelope .tech-grid {
  font: 11.5px var(--mono);
}
.page-controls {
  justify-content: center;
  gap: 14px;
  padding: 6px var(--pad);
  border-top: 1px solid var(--line);
}
#compose {
  margin: 12px var(--pad) var(--pad);
  padding: 0 12px 9px;
  border-radius: 7px;
  background: var(--page);
  border: 1px solid var(--line-strong);
  flex: none;
}
#compose:focus-within {
  border-color: var(--accent);
}
.compose-head {
  border-bottom: 1px solid var(--line);
  padding: 3px 0;
  color: var(--muted);
  font-size: 13px;
}
.compose-head select {
  flex: 1;
  border: 0;
  background: var(--page);
  color: var(--text);
  padding: 4px;
}
#replyState {
  margin-top: 6px;
  padding-left: 9px;
  border-left: 2px solid var(--accent);
  font: 12px var(--mono);
  color: var(--muted);
}
#compose textarea {
  border: 0;
  outline: none;
  display: block;
  min-height: 58px;
  max-height: 170px;
  resize: vertical;
  padding: 10px 0;
  font-size: 14px;
}
#compose textarea:focus-visible {
  box-shadow: inset 0 -1px var(--line-strong);
}
.compose-foot {
  font-size: 12px;
}
.target-list {
  padding: 10px 20px;
}
@media (max-width: 1110px) {
  .channel-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  #conversation {
    position: static;
    height: clamp(580px, 72dvh, 950px);
  }
  .channel-side {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr));
    gap: var(--gap);
    align-items: start;
  }
  .channel-side .panel {
    margin: 0;
  }
}
@media (max-width: 600px) {
  #messageSearch {
    flex-basis: 100%;
  }
  .compose-foot .muted {
    display: none;
  }
  .compose-foot {
    justify-content: flex-end;
  }
  #compose {
    margin: 8px;
  }
  .conversation-title {
    gap: 10px;
  }
  .message {
    padding-left: 12px;
  }
  #conversation {
    height: clamp(590px, 82dvh, 900px);
  }
}

.held-list {
  margin: 14px 0 0;
  padding: 0;
  list-style: none;
}
.held-link {
  margin-top: 10px;
}
.held-row {
  display: grid;
  grid-template-columns: 108px minmax(0, 1fr) minmax(142px, auto) 79px;
  align-items: start;
  gap: 16px;
  padding: var(--row) 0;
  border-top: 1px solid var(--line);
  font-size: 13px;
}
.held-row:last-child {
  padding-bottom: 0;
}
.held-status,
.held-time {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.held-status {
  color: var(--muted);
  font-size: 12px;
}
.held-id {
  font-family: var(--mono, monospace);
  font-variant-numeric: tabular-nums;
  color: var(--text);
}
.held-record p,
.held-record .tech {
  margin-top: 6px;
  color: var(--muted);
}
.held-list .tech-grid {
  margin-top: 8px;
}
@media (max-width: 1040px) {
  .held-row {
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 12px;
  }
  .held-record {
    grid-row: 2;
    grid-column: 1/-1;
  }
  .held-time {
    grid-row: 3;
    grid-column: 1/-1;
    flex-direction: row;
    flex-wrap: wrap;
    gap: 6px 16px;
  }
  .held-status {
    flex-direction: row;
    align-items: center;
    flex-wrap: wrap;
  }
}
@media (max-width: 660px) {
  .channel-tabs {
    gap: 1px;
    flex-wrap: wrap;
  }
  .channel-tabs button {
    padding-inline: 7px;
    font-size: 12px;
  }
}
`
