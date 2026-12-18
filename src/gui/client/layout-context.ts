export const CONTEXT_STYLES = String.raw`
#contextSearch {
  margin: 14px 0;
  padding: 14px 16px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 8px;
}
.ctx-search,
.ctx-controls,
.ctx-pair {
  display: grid;
  align-items: end;
  gap: 12px;
  grid-template-columns: minmax(155px, 1fr) minmax(130px, 180px) auto auto auto;
}
#contextSearch label {
  margin: 0;
  min-width: 0;
}
#contextSearch .ctx-check {
  display: flex;
  gap: 7px;
  align-items: center;
  align-self: end;
  min-height: 36px;
  padding: 4px;
}
.ctx-controls {
  margin-top: 12px;
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
#contextAdvanced {
  margin-top: 10px;
  font-size: 13px;
}
#contextAdvanced summary {
  color: var(--muted);
  width: fit-content;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.ctx-pair {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
}
.ctx-links,
.ctx-page,
.ctx-meta,
.ctx-results,
.ctx-notice {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.ctx-results .ctx-page {
  margin-left: auto;
}
.ctx-notice {
  flex-wrap: nowrap;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
  margin: 10px 0 14px;
}
.ctx-notice svg,
.ctx-conflict svg {
  flex: none;
}
.ctx-log {
  border-block: 1px solid var(--line);
  margin-top: 12px;
}
.ctx-record {
  display: grid;
  grid-template-columns: 106px minmax(0, 1fr) 150px;
  gap: 16px;
  padding: 16px 6px;
  overflow-wrap: anywhere;
}
.ctx-record + .ctx-record,
.handoff-item {
  border-top: 1px solid var(--line);
}
.ctx-record .ctx-type {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  font-size: 13px;
}
.ctx-record time {
  text-align: right;
  font-size: 12px;
}
.ctx-copy h3,
.handoff-item h3 {
  margin: 0 0 6px;
  line-height: 1.4;
  font-size: 15px;
  font-weight: 600;
}
.ctx-copy h4 {
  margin: 12px 0 0;
}
.ctx-prior :is(h3, .ctx-type) {
  color: var(--muted);
}
.ctx-key,
.ctx-meta {
  color: var(--muted);
  font-size: 12px;
}
.ctx-meta {
  margin-bottom: 8px;
  gap: 6px 12px;
}
.ctx-meta .ctx-tag {
  min-height: 22px;
  max-width: 100%;
  font-size: 12px;
  border-radius: 4px;
  padding: 2px 6px;
  color: var(--muted);
  background: var(--surface-2);
}
.ctx-meta button,
.ctx-links button {
  overflow-wrap: anywhere;
  white-space: normal;
  text-align: left;
}
.ctx-links .link,
.ctx-meta .link {
  min-height: 0;
  padding: 0;
  font-size: 12px;
}
.ctx-copy summary {
  font-size: 13px;
  line-height: 1.5;
  color: var(--muted);
  cursor: pointer;
}
.ctx-copy details[open] .ctx-excerpt,
.ctx-copy details:not([open]) .ctx-hide {
  display: none;
}
.ctx-copy details[open] .ctx-hide {
  color: var(--accent);
}
.ctx-text,
.handoff-item,
.ctx-refs,
.handoff-data pre {
  overflow-wrap: anywhere;
}
.ctx-text,
.ctx-refs li,
.handoff-data pre {
  white-space: pre-wrap;
  unicode-bidi: plaintext;
  line-height: 1.6;
}
.ctx-refs {
  font-family: var(--mono);
  font-size: 12px;
  max-height: 300px;
  overflow: auto;
  padding-left: 18px;
}
.ctx-copy .ctx-links {
  margin-top: 10px;
}
.ctx-conflict {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  background: var(--surface-2);
  padding: 10px 12px;
  border-left: 2px solid var(--warning, #ebb86e);
  font-size: 13px;
  margin: 12px 0;
}
.ctx-conflict strong,
.ctx-conflict svg {
  color: var(--warning, #ebb86e);
}
.ctx-conflict .ctx-links {
  margin-top: 4px;
}
.handoff-item,
.handoff-data {
  margin-top: 14px;
  padding-top: 12px;
}
#contextHistoryEdit[open] summary {
  margin-bottom: 8px;
}
.ctx-modal p {
  overflow-wrap: anywhere;
}
@media (max-width: 1120px) {
  .ctx-search {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto auto;
  }
  .ctx-search label:first-child {
    grid-column: 1/-1;
  }
  .ctx-controls {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ctx-record {
    grid-template-columns: 95px minmax(0, 1fr);
    gap: 8px 14px;
  }
  .ctx-record time {
    grid-column: 2;
    text-align: left;
  }
}
@media (max-width: 670px) {
  .ctx-search {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px 6px;
  }
  #contextSearch {
    padding: 10px;
  }
  .ctx-record,
  .ctx-record .ctx-type {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
  }
  .ctx-record time {
    order: 1;
    font-size: 11px;
  }
  .ctx-copy {
    width: 100%;
    order: 2;
  }
  .ctx-record .ctx-type {
    flex-direction: row;
    gap: 8px;
  }
  .ctx-pair,
  .ctx-controls {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }
  .ctx-controls {
    gap: 6px;
  }
}
`
