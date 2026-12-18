export const GIT_STYLES = String.raw`
.git-toolbar h2,
.git-risk h3 {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.git-toolbar h2 svg,
.git-risk h3 svg {
  flex-shrink: 0;
}
#scanGit[aria-busy] {
  color: var(--muted);
  cursor: progress;
}
.git-trees,
#gitWarnings {
  margin-bottom: var(--gap);
}
#gitWarnings {
  display: grid;
  gap: 6px;
}
.git-tree,
.git-grid-head,
.git-line,
.git-range {
  display: grid;
  gap: 16px;
  align-items: center;
  padding-block: 13px;
  border-top: 1px solid var(--line);
}
.git-tree {
  grid-template-columns: minmax(160px, 1.3fr) minmax(120px, 1fr) auto;
}
.git-state {
  text-align: right;
}
.git-tree .mono,
.git-state .muted {
  font-size: 12px;
}
.git-range {
  grid-template-columns: minmax(0, 1fr) minmax(10em, 1fr);
}
.git-range > span {
  text-align: right;
  color: var(--muted);
  font-size: 12px;
}
.git-group,
.git-risk {
  margin-bottom: 10px;
}
.git-group summary {
  cursor: pointer;
  font-weight: 600;
}
.git-group[open] summary {
  margin-bottom: 12px;
}
.git-group .mono,
.git-tree .mono {
  overflow-wrap: anywhere;
}
.git-group .git-claims {
  margin-bottom: 12px;
}
.git-risk p {
  margin: 6px 0;
}
.git-file {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: 12.5px/1.45 var(--mono);
  color: var(--text);
  unicode-bidi: plaintext;
  background: none;
  padding: 0;
}
#gitSearch {
  display: grid;
  align-items: end;
  grid-template-columns: minmax(170px, 1fr) minmax(170px, 0.68fr) auto 85px;
  gap: 12px;
}
#gitSearch .field {
  margin: 0;
  min-width: 0;
}
#gitCounts {
  align-self: end;
  line-height: 36px;
  text-align: right;
  font-size: 12px;
}
#gitFilters {
  display: flex;
  flex-wrap: wrap;
  margin: 16px 0;
}
.git-grid {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 9px;
}
.git-grid-head,
.git-line {
  grid-template-columns: minmax(130px, 1.7fr) minmax(100px, 1.1fr) 86px 86px minmax(110px, 1.3fr);
  padding-inline: 14px;
  font-size: 12.5px;
}
.git-grid-head {
  color: var(--muted);
  border: none;
  background: var(--surface-2);
  border-radius: 9px 9px 0 0;
}
.git-line:hover {
  background: var(--surface-2);
}
.git-line > *,
.git-tree > * {
  min-width: 0;
  overflow-wrap: anywhere;
}
.git-path {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 6px 8px;
  align-items: center;
}
.git-path .warning:last-child {
  grid-column: 2;
  justify-self: start;
}
.git-agents {
  color: var(--muted);
}
.git-claims {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
  align-items: center;
}
.git-claims .link {
  min-height: 26px;
  padding: 0;
  font-size: 12px;
}
@media (max-width: 1000px) {
  #gitSearch {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
  }
  #gitCounts {
    grid-column: 1/-1;
    text-align: left;
    line-height: 1.4;
  }
  .git-grid-head {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .git-line {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .git-grid-head + .git-line {
    border: none;
  }
  .git-line .git-path,
  .git-line [data-caption="Claims"] {
    grid-column: 1/-1;
  }
  .git-line [data-caption]::before {
    content: attr(data-caption);
    display: block;
    color: var(--muted);
    margin-bottom: 3px;
    font:
      12px/1.5 system-ui,
      sans-serif;
  }
}
@media (max-width: 610px) {
  .git-tree,
  .git-range {
    grid-template-columns: minmax(0, 1fr);
    gap: 8px;
  }
  .git-state,
  .git-range > span {
    text-align: left;
  }
  #gitSearch {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  #gitSearch .field:first-child {
    grid-column: 1/-1;
  }
  .git-line {
    grid-template-columns: 1fr 1fr;
  }
  .git-line [data-caption="Worktree"] {
    grid-column: 1/-1;
  }
  #gitFilters button {
    flex: 1 1 42%;
  }
}
`
