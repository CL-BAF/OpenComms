export const APPROVAL_STYLES = String.raw`
.permission-list {
  padding: 0 16px;
}
.permission-list article {
  display: grid;
  grid-template-columns: minmax(180px, 1fr) minmax(200px, 2fr) auto;
  align-items: center;
  gap: 12px;
  padding: 16px 0;
  overflow-wrap: anywhere;
}
.permission-list article + article {
  border-top: 1px solid var(--line);
}
.permission-list article :is(h3, p) {
  margin: 0;
}
.permission-list article strong {
  color: var(--accent);
}
.permission-buttons,
.permission-index,
.permission-index div {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.permission-index {
  justify-content: space-between;
}
.permission-buttons {
  justify-content: flex-end;
}
.permission-body {
  margin: 12px 0;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  white-space: pre-wrap;
  overflow: auto;
  max-height: 45vh;
  word-break: break-word;
  line-height: 1.55;
  unicode-bidi: plaintext;
}
@media (max-width: 740px) {
  .permission-list article {
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }
  .permission-list article button {
    justify-self: start;
  }
  .permission-index {
    align-items: flex-start;
  }
}
.permission-ref {
  overflow-wrap: anywhere;
}
`
