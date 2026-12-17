export const TASK_STYLES = String.raw`
.board-filters {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: var(--gap);
}
.board-filters input {
  flex: 2 1 230px;
  min-width: 0;
}
.board-filters select {
  flex: 1 1 130px;
  min-width: 0;
  max-width: 210px;
}
.mode-control select {
  width: auto;
  max-width: 100%;
}
.task-lines {
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--surface);
  overflow: hidden;
}
.task-line {
  display: grid;
  grid-template-columns: minmax(0, 2.2fr) minmax(0, 1fr) minmax(0, 1fr) 90px;
  gap: 14px;
  padding: var(--pad);
  font-size: 13px;
  align-items: center;
}
.task-line + .task-line {
  border-top: 1px solid var(--line);
}
.task-line:hover:not(.task-column-labels) {
  background: var(--surface-2);
}
.task-line .task-title,
.task-tile .task-title,
.dep-focus .task-title {
  color: var(--text);
  display: block;
  max-width: 100%;
  white-space: normal;
  text-align: left;
  font-weight: 600;
  font-size: 14px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.task-title:hover {
  color: var(--accent) !important;
}
.task-line .eyebrow,
.task-tile .eyebrow {
  margin-bottom: 5px;
  overflow-wrap: anywhere;
}
.task-who,
.task-main,
.task-state,
.task-indicators {
  min-width: 0;
  overflow-wrap: anywhere;
}
.task-line time,
.task-tile time,
.task-indicators,
.board-hint {
  color: var(--dim);
  font-size: 12px;
}
.task-line time,
.task-line > span:last-of-type {
  text-align: right;
}
.task-indicators {
  display: flex;
  gap: 4px 12px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.task-blocker {
  margin-top: 8px;
  font-size: 12px;
  color: var(--warn);
  display: flex;
  gap: 6px;
  align-items: flex-start;
}
.task-blocker svg {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  margin-top: 1px;
}
.task-column-labels {
  font-size: 12px;
  color: var(--muted);
  padding-block: 10px;
  background: var(--surface-2);
}
.board-hint {
  margin-top: var(--gap);
}
.kanban {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  overflow-x: auto;
  padding-bottom: 18px;
}
.lane {
  flex: 1 0 clamp(188px, 17vw, 204px);
  min-width: 0;
  max-width: 420px;
}
.lane h3 {
  display: flex;
  gap: 9px;
  align-items: center;
  font-size: 13px;
  margin: 5px 0 11px;
}
.lane .count {
  margin-left: auto;
}
.lane-tasks {
  display: grid;
  gap: 10px;
  align-content: start;
  min-height: 140px;
  max-height: max(350px, calc(100vh - 345px));
  overflow: auto;
}
.lane .quiet {
  text-align: center;
  border: 1px dashed var(--line);
  border-radius: 8px;
  padding: var(--pad);
}
.task-tile {
  font-size: 13px;
  padding: 14px;
  border: 1px solid var(--line);
  background: var(--surface);
  border-radius: 8px;
  display: grid;
  gap: 12px;
  min-width: 0;
}
.task-tile:hover {
  border-color: var(--dim);
}
.task-tile > .task-who {
  border-top: 1px solid var(--line);
  padding-top: 10px;
}
.task-tile > .task-state {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.graph-pick {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 14px 0 6px;
}
.graph-pick select {
  flex: 1;
  min-width: 0;
}
.dep-graph {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 20px minmax(0, 1.1fr) 20px minmax(0, 1fr);
  gap: 14px;
  align-items: center;
  padding: 24px 0;
}
.dep-graph > svg {
  color: var(--muted);
}
.dep-side,
.dep-focus {
  display: grid;
  gap: 12px;
  align-content: start;
  overflow-wrap: anywhere;
}
.dep-side {
  max-height: 65vh;
  overflow: auto;
  padding: 4px;
}
.dep-node {
  justify-content: flex-start;
  gap: 10px;
  font-size: 13px;
  align-items: center;
  text-align: left;
  white-space: normal;
  padding: 12px;
  height: auto;
  min-width: 0;
}
.dep-node .pip {
  flex-shrink: 0;
}
.dep-node span:nth-child(2) {
  min-width: 0;
  flex: 1;
  overflow-wrap: anywhere;
}
.dep-node .secondary {
  display: block;
  font-weight: 400;
}
.dep-focus {
  border: 1px solid var(--accent);
  border-radius: 9px;
  background: var(--surface);
  padding: var(--pad);
  justify-items: start;
}
.dep-focus h3,
.dep-side h3 {
  font-size: 13px;
  color: var(--muted);
}
@media (max-width: 1030px) {
  .task-line {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 10px;
  }
  .task-main {
    grid-column: 1/-1;
  }
  .task-column-labels {
    display: none;
  }
  .task-line time {
    text-align: left;
  }
  .task-state {
    text-align: right;
  }
}
@media (max-width: 760px) {
  .dep-graph {
    grid-template-columns: minmax(0, 1fr);
  }
  .dep-graph > svg {
    justify-self: center;
    transform: rotate(90deg);
  }
  .board-filters select {
    max-width: 100%;
  }
  .task-line {
    padding: var(--pad);
  }
}

.task-detail > div,
.task-facts,
.proof,
.evidence-line {
  display: grid;
  min-width: 0;
  align-content: start;
  gap: 12px;
}
.task-detail > div {
  gap: var(--gap, 16px);
}
.task-detail .panel {
  margin: 0;
  overflow-wrap: anywhere;
  min-width: 0;
}
.task-detail .panel > h3 {
  margin: 0 0 12px;
}
.task-detail .panel p {
  margin: 8px 0;
}
#taskHistory {
  scroll-margin-top: calc(var(--bar) + 12px);
}
.history-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 12px 0;
}
.task-detail .panel .context {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.65;
  max-height: 32rem;
}
.task-detail .digest-row {
  align-items: start;
  gap: 8px;
  flex-wrap: wrap;
}
.task-detail .digest-row .grow {
  min-width: min(12rem, 100%);
}
.execution-line {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--muted);
  margin-top: 6px;
}
.task-detail .task-meta {
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 0.6fr);
}
.execution-line [data-execution] {
  text-transform: capitalize;
  color: var(--text);
  font-weight: 600;
}
.task-facts {
  margin-top: 12px;
  justify-items: start;
}
.task-facts .link {
  word-break: break-word;
  text-align: left;
}
.evidence-block {
  border-top: 1px solid var(--line);
  padding: 12px 0;
}
.evidence-block .section-head strong {
  flex: 1;
  min-width: min(12rem, 100%);
  font-size: 13px;
}
.evidence-block .section-head {
  align-items: start;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 6px;
}
.evidence-line {
  gap: 7px;
  justify-items: start;
  padding: 12px 0;
}
.task-detail .evidence-line p {
  white-space: pre-wrap;
  margin: 0;
}
.reference-row {
  display: flex;
  gap: 8px;
  align-items: center;
  width: 100%;
  min-width: 0;
  padding: 5px 8px 5px 12px;
  border-radius: 6px;
  background: var(--page);
  border: 1px solid var(--line);
}
.reference-row code {
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.reference-row .square {
  flex-shrink: 0;
}
.prior-proof summary {
  font-size: 12px;
  color: var(--accent);
  cursor: pointer;
}
.proof {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 14px;
  margin: 14px 0;
}
.proof legend {
  font-size: 13px;
  padding: 0 6px;
  font-weight: 600;
  white-space: normal;
  overflow-wrap: anywhere;
  max-width: 100%;
}
.proof .field {
  margin: 0;
}
.proof + .proof {
  margin-top: 22px;
}
#moreProof {
  align-self: center;
}
#decisionField {
  border-top: 1px solid var(--line);
  padding-top: 12px;
}
@media (max-width: 650px) {
  .task-detail .reference-row {
    padding: 5px;
  }
  .task-detail .tech-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

.task-recovery {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px;
  margin: var(--gap) 0;
  padding: 14px 16px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-left: 3px solid var(--warn);
  border-radius: 6px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.task-recovery h3 {
  color: var(--warn);
  font-size: 14px;
  margin: 0;
}
.task-recovery p {
  margin: 6px 0;
}
.task-recovery > div {
  flex: 1 1 330px;
  min-width: 0;
}
.task-recovery summary {
  cursor: pointer;
  color: var(--accent);
}
.handoff-facts {
  margin: 12px 0;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
}
.handoff-facts > div {
  min-width: 0;
}
.handoff-facts .kv-value {
  font-size: 12px;
  overflow-wrap: anywhere;
  font-family: var(--mono);
}
.handoff-facts > div:nth-child(3) {
  grid-column: 1/-1;
}
@media (max-width: 580px) {
  .handoff-facts {
    grid-template-columns: minmax(0, 1fr);
  }
}
`
