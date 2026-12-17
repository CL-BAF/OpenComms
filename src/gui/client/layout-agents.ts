export const AGENT_STYLES = String.raw`
.mode-control {
  justify-content: space-between;
  flex-wrap: wrap;
  margin-bottom: var(--gap);
}
.mode-control .tabbar {
  margin: 0;
}
.mode-control input {
  width: min(100%, 310px);
}
.agent-rows {
  border: 1px solid var(--line);
  border-radius: 9px;
  overflow: hidden;
  margin: var(--gap) 0;
  background: var(--surface);
}
.agent-inspect + .agent-inspect {
  border-top: 1px solid var(--line);
}
.agent-info {
  display: grid;
  grid-template-columns: 34px minmax(140px, 1.6fr) minmax(116px, 1fr) minmax(115px, 1fr) 130px 18px;
  list-style: none;
  cursor: pointer;
  padding: var(--pad);
}
.agent-info:hover,
.agent-inspect[open] .agent-info {
  background: var(--surface-2);
}
.agent-info:focus-visible {
  outline-offset: -3px;
}
.agent-info::-webkit-details-marker {
  display: none;
}
.agent-info > * {
  min-width: 0;
  overflow-wrap: anywhere;
}
.agent-info strong,
.agent-info .agent-work {
  font-size: 14px;
  font-weight: 400;
  color: var(--text);
}
.agent-info .agent-title strong {
  font-weight: 600;
}
.agent-info .secondary {
  display: block;
  margin-bottom: 0;
}
.agent-inspect[open] > .agent-info > svg {
  transform: rotate(180deg);
}
.agent-state {
  text-align: right;
}
.agent-detail {
  padding: var(--pad);
  border-top: 1px solid var(--line);
}
.agent-part {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr);
  gap: var(--gap);
}
.agent-part .tech-grid,
.agent-detail-lines .tech-grid {
  margin: 12px 0;
  gap: 12px;
}
.agent-part .tech-grid {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr));
}
.agent-part h3 {
  margin: 0 0 8px;
}
.agent-part .digest-row + h3 {
  margin-top: var(--gap);
}
.agent-detail .detail-actions {
  margin: 12px 0 8px;
}
.agent-detail .secondary {
  max-width: 88ch;
}
.agent-detail-lines {
  border-top: 1px solid var(--line);
  padding-top: var(--pad);
  margin-top: 10px;
}
.agent-rows .empty {
  border: 0;
}
@media (max-width: 1040px) {
  .agent-info {
    grid-template-columns: 34px minmax(0, 1.4fr) minmax(0, 1fr) 120px 16px;
  }
  .agent-work {
    grid-column: 2/-1;
  }
  .agent-work .secondary {
    display: inline;
    margin-left: 12px;
  }
  .agent-state {
    grid-area: 1/4;
  }
  .agent-info > svg {
    grid-area: 1/5;
  }
  .agent-part {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 635px) {
  .agent-info {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 17px;
    gap: 10px;
  }
  .agent-info > .avatar {
    display: none;
  }
  .agent-title {
    grid-area: 1/1;
  }
  .agent-state {
    grid-area: 1/2;
  }
  .agent-info > svg {
    grid-area: 1/3;
  }
  .agent-runtime {
    grid-area: 2/1;
  }
  .agent-info .agent-work {
    grid-area: 2/2;
    text-align: right;
  }
  .agent-work .secondary {
    display: block;
    margin-left: 0;
  }
  .mode-control .tabbar,
  .mode-control input {
    width: 100%;
  }
  .mode-control .grow {
    display: none;
  }
}
`
