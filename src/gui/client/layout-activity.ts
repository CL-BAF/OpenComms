export const ACTIVITY_STYLES = String.raw`
.queue-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(118px, 1fr));
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--line);
  gap: 1px;
  margin: 14px 0;
}
.queue-stats > div {
  padding: 11px 13px;
  display: grid;
  gap: 4px;
  background: var(--surface);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.queue-stats strong {
  font-size: 18px;
  font-weight: 600;
}
.queue-stats small {
  font-size: 11px;
  color: var(--muted);
  min-height: 14px;
}
#logFilters {
  display: grid;
  grid-template-columns: minmax(175px, 1fr) minmax(90px, 130px) minmax(120px, 160px) minmax(100px, 230px) auto;
  align-items: end;
  gap: 10px;
  margin-top: 10px;
}
#logFilters label {
  min-width: 0;
  margin: 0;
}
#logFilters select {
  text-overflow: ellipsis;
}
.log-caption {
  margin: 12px 0;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 16px;
  color: var(--muted);
  font-size: 12px;
}
#logMatches {
  color: var(--text);
}
.log-warning {
  padding: 10px;
  border-left: 2px solid var(--warn);
  background: var(--surface);
}
.event-row {
  border-bottom: 1px solid var(--line);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.event-row summary {
  display: grid;
  align-items: center;
  gap: 12px;
  grid-template-columns: 12px 150px 48px minmax(86px, 115px) minmax(150px, 1fr) minmax(92px, 165px);
  padding: 9px 6px;
  line-height: 1.4;
  cursor: pointer;
}
.event-row summary::-webkit-details-marker {
  display: none;
}
.event-row summary:before {
  content: "›";
  color: var(--muted);
  font-size: 17px;
  line-height: 1;
  text-align: center;
}
.event-row[open] summary:before {
  transform: rotate(90deg);
}
.event-row summary:hover,
.event-row[open] {
  background: var(--surface);
}
.event-row time,
.event-kind,
.event-topic {
  color: var(--muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.event-message,
.event-topic {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.event-topic {
  text-align: right;
}
.event-detail {
  background: var(--surface-2);
  padding: 12px 18px 14px 30px;
}
.event-detail p {
  white-space: pre-wrap;
  margin: 0;
}
.event-detail > div {
  display: flex;
  gap: 6px 16px;
  flex-wrap: wrap;
  font-size: 12px;
  margin-top: 8px;
}
.event-detail .link {
  padding: 0;
  min-height: 0;
  font-size: 12px;
}
.log-level {
  text-transform: uppercase;
  font-size: 10px;
  letter-spacing: 0.05em;
  font-weight: 700;
  color: var(--muted);
}
.log-info {
  color: var(--accent);
}
.log-warn {
  color: var(--warn);
}
.log-error {
  color: var(--danger, #ff929c);
}
#moreLog {
  display: block;
  margin: 18px auto;
}
.modal .event-row summary {
  grid-template-columns: 10px 1fr auto auto;
  gap: 5px 9px;
}
.modal .event-message {
  grid-column: 2/-1;
}
.modal .event-topic {
  display: none;
}
.health-data {
  margin: 10px 0;
}
.health-data > div {
  display: grid;
  grid-template-columns: minmax(85px, 0.68fr) minmax(100px, 1fr);
  padding: 8px 0;
  gap: 12px;
  border-bottom: 1px solid var(--line);
  font-size: 13px;
  overflow-wrap: anywhere;
}
.health-data dt,
.pref-toggle small {
  color: var(--muted);
}
.health-data dd {
  margin: 0;
}
.health-layout {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  margin: 12px 0;
}
.health-layout .panel {
  margin: 0;
}
.health-layout p {
  margin: 8px 0 14px;
  line-height: 1.55;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.health-layout .panel button + h3 {
  margin-top: 20px;
}
.health-layout .selected-project {
  color: var(--text);
}
#displayPreferences .pref-toggle {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  margin: 16px 0;
}
.pref-toggle small {
  display: block;
  font-size: 12px;
  font-weight: 400;
  margin-top: 2px;
}
#displayResult {
  color: var(--accent);
  font-size: 13px;
}
#diagnosticJson {
  font-size: 12px;
  white-space: pre;
  margin: 12px 0;
}
.compact .event-row summary {
  padding-block: 5px;
}
@media (max-width: 1150px) {
  #logFilters {
    grid-template-columns: 1fr 1fr 1fr auto;
  }
  #logFilters label:first-child {
    grid-column: 1/-1;
  }
  .event-row summary {
    grid-template-columns: 12px 140px 44px minmax(86px, 108px) minmax(110px, 1fr);
    gap: 7px;
  }
  .event-topic {
    display: none;
  }
}
@media (max-width: 890px) {
  .queue-stats {
    display: flex;
    overflow-x: auto;
    scroll-snap-type: x proximity;
  }
  .queue-stats > div {
    flex: 1 0 118px;
    min-width: 0;
    padding: 8px 10px;
    overflow-wrap: anywhere;
    scroll-snap-align: start;
  }
  .queue-stats strong {
    font-size: 16px;
  }
  .health-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .event-row summary {
    grid-template-columns: 10px 1fr auto auto;
  }
  .event-message {
    grid-column: 2/-1;
  }
}
@media (max-width: 560px) {
  #logFilters {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .event-row summary {
    grid-template-columns: 10px minmax(0, 1fr) 42px;
    gap: 5px 8px;
  }
  .event-kind {
    display: none;
  }
  .event-detail {
    padding: 10px;
  }
  .event-row time {
    white-space: normal;
  }
  .modal .event-row summary {
    grid-template-columns: 10px minmax(0, 1fr) 42px;
  }
}
`
