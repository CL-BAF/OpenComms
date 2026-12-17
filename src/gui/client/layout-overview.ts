export const OVERVIEW_STYLES = String.raw`
.setup-line,
.digest-row,
.info-pair,
.task-meter,
.meter-name,
.meter-track,
.agent-info,
.agent-stats,
.mode-control {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.setup-line {
  border-left: 2px solid var(--accent);
  background: var(--surface);
  padding: 10px 14px;
  margin: 0 0 var(--gap);
  font-size: 13px;
  color: var(--muted);
}
.setup-line > svg {
  color: var(--accent);
}
.task-meter {
  position: relative;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 9px;
  overflow: hidden;
  gap: 0;
  align-items: stretch;
}
.task-meter button {
  display: block;
  flex: 1 1 0;
  height: auto;
  background: none;
  text-align: left;
  padding: 16px var(--pad);
  border: 0;
  border-right: 1px solid var(--line);
  border-radius: 0;
}
.task-meter button:last-of-type {
  border: 0;
}
.task-meter button:hover {
  background: var(--surface-2);
}
.task-meter button:focus-visible {
  outline-offset: -4px;
}
.meter-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--muted);
  gap: 8px;
  white-space: nowrap;
}
.task-meter strong {
  display: block;
  margin-top: 4px;
  font-size: 24px;
  line-height: 1.25;
  font-weight: 600;
  letter-spacing: -0.6px;
  font-variant-numeric: tabular-nums;
}
.pip {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dim);
}
.pip.running {
  background: var(--info);
}
.pip.blocked {
  background: var(--warn);
}
.pip.review {
  background: var(--violet);
}
.pip.verified_complete {
  background: var(--accent);
}
.pip.failed {
  background: var(--bad);
}
.meter-track {
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 3px;
  gap: 2px;
}
.meter-track span {
  height: 100%;
  min-width: 2px;
  border-radius: 0;
}
.digest {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(310px, 1fr);
  gap: var(--gap);
  margin-top: var(--gap);
}
.digest > * {
  min-width: 0;
}
.digest .panel .section-head {
  margin-bottom: 12px;
}
.digest h3 {
  font-size: 15px;
}
.digest .section-head .link {
  white-space: nowrap;
}
.digest-row {
  padding: var(--row) 0;
  border-top: 1px solid var(--line);
  font-size: 13px;
}
.digest-row:last-child {
  padding-bottom: 0;
}
.digest-row .grow {
  overflow-wrap: anywhere;
}
.digest-row .link {
  max-width: 100%;
  white-space: normal;
  line-height: 1.5;
  text-align: left;
  overflow-wrap: anywhere;
}
.digest-row .link:not(.agent-name) {
  font-size: 13px;
}
.digest-row .agent-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--text);
}
.digest-end {
  text-align: right;
  font-size: 12px;
  color: var(--dim);
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
}
.digest-end time {
  white-space: nowrap;
}
.avatar {
  width: 34px;
  height: 34px;
  flex: none;
  border: 1px solid var(--line);
  border-radius: 9px;
  display: grid;
  place-items: center;
  font-family: var(--mono);
  font-size: 15px;
  font-weight: 500;
  color: var(--info);
  background: #1c2b40;
}
.digest-row:nth-child(3n + 2) .avatar,
.agent-info:nth-child(3n + 2) .avatar {
  background: var(--wash);
  color: var(--accent);
}
.digest-row:nth-child(3n + 3) .avatar,
.agent-info:nth-child(3n + 3) .avatar {
  background: #2e2645;
  color: var(--violet);
}
.secondary,
.quiet,
.info-pair {
  font-size: 12px;
  line-height: 1.55;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.secondary {
  margin: 2px 0;
}
.quiet {
  padding: var(--pad) 0;
  font-size: 13px;
}
.info-pair {
  justify-content: space-between;
  padding: 5px 0;
  gap: 18px;
  font-size: 13px;
}
.info-pair strong {
  text-align: right;
  font-weight: 500;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.sub-rule {
  height: 1px;
  background: var(--line);
  margin: 10px 0;
}
.health-lines + .secondary {
  margin-top: 12px;
}
.digest .empty {
  border: 0;
  padding: var(--pad) 0;
}
@media (max-width: 1100px) {
  .task-meter {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(105px, 1fr));
  }
  .task-meter button {
    padding: 12px;
  }
  .digest {
    grid-template-columns: minmax(0, 1.15fr) minmax(280px, 1fr);
  }
}
@media (max-width: 970px) {
  .digest {
    grid-template-columns: 1fr;
  }
}
@media (max-width: 600px) {
  .task-meter {
    grid-template-columns: repeat(6, 1fr);
  }
  .task-meter button {
    border-bottom: 1px solid var(--line);
    padding: 11px;
  }
  .task-meter button {
    grid-column: span 2;
  }
  .task-meter button:nth-of-type(4):nth-last-of-type(2),
  .task-meter button:nth-of-type(5):last-of-type {
    grid-column: span 3;
  }
  .task-meter button:nth-child(3n) {
    border-right: 0;
  }
  .meter-name {
    font-size: 12px;
    gap: 5px;
  }
  .task-meter strong {
    font-size: 20px;
  }
  .setup-line {
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .setup-line .grow {
    flex: 1 1 72%;
  }
  .digest-row {
    gap: 10px;
  }
  .digest-end {
    max-width: 100px;
  }
}
@media (max-width: 370px) {
  .task-meter {
    grid-template-columns: repeat(4, 1fr);
  }
  .task-meter button:nth-of-type(4):nth-last-of-type(2) {
    grid-column: span 2;
  }
  .task-meter button:nth-of-type(5):last-of-type {
    grid-column: span 4;
  }
  .digest-row > .avatar {
    display: none;
  }
}
`
