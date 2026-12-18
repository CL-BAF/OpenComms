export const FORMS = String.raw`
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 10;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  place-items: center;
  padding: 18px;
  background: #060911c7;
  backdrop-filter: blur(4px);
}
.modal,
#accessDialog {
  width: min(590px, 100%);
  color: inherit;
  max-height: 92vh;
  max-height: 92dvh;
  overflow: auto;
  overscroll-behavior: contain;
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: 12px;
  box-shadow: 0 22px 70px #0206099c;
}
body.modal-open {
  overflow: hidden;
}
.modal-head,
.modal-foot {
  position: sticky;
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--surface);
  z-index: 2;
}
.modal-head {
  top: 0;
  justify-content: space-between;
  border-bottom: 1px solid var(--line);
  padding: 15px 21px;
}
.modal-foot {
  bottom: 0;
  justify-content: flex-end;
  flex-wrap: wrap;
  border-top: 1px solid var(--line);
  padding: 14px 21px;
}
.modal-body {
  padding: 19px 21px;
}
.modal-body p,
.modal-body .muted,
.field {
  font-size: 13px;
}
.modal-body > .field:last-child {
  margin-bottom: 0;
}
.field {
  margin-bottom: 14px;
  min-width: 0;
}
.field label,
.field-label {
  display: block;
  color: var(--text);
  font-weight: 400;
  margin-bottom: 5px;
}
.field-help {
  font-weight: 400;
  line-height: 1.5;
}
.inline-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 13px;
}
.field .check,
.field .check-row,
.check-row,
.check {
  display: flex;
  align-items: center;
  gap: 9px;
  color: var(--muted);
  font-size: 13px;
  margin: 8px 0;
  cursor: pointer;
}
.recent-project {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-radius: 6px;
  border: 1px solid var(--line);
  margin: 7px 0;
}
.recent-project.invalid {
  opacity: 0.7;
}
.recent-project code {
  color: var(--muted);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.form-error {
  color: var(--bad);
  font-weight: 400;
  font-size: 13px;
  background: #301e26;
  border: 1px solid #59353b;
  padding: 10px 13px;
  border-radius: 6px;
  margin: 12px 0 0;
}
.form-error:empty {
  display: none;
}
#toastRoot {
  position: fixed;
  z-index: 20;
  bottom: 25px;
  left: 50%;
  transform: translateX(-50%);
  width: max-content;
  max-width: min(550px, 94vw);
  pointer-events: none;
}
.toast {
  background: var(--surface-3);
  border: 1px solid var(--line-strong);
  padding: 10px 17px;
  border-radius: 7px;
  box-shadow: 0 6px 25px #0005;
}
#accessDialog {
  width: min(450px, 92vw);
  padding: 25px;
}
#accessDialog::backdrop {
  background: #0a0d12ee;
}
.console-access {
  display: grid;
  gap: 15px;
}
.console-access h2 {
  margin: 0;
  font-size: 1.35rem;
}
.console-access p {
  margin: 0;
  color: var(--muted);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.console-access label {
  display: grid;
  gap: 9px;
}
.palette {
  display: grid;
  max-height: 42vh;
  overflow: auto;
  margin-top: 12px;
  gap: 2px;
  scroll-padding: 4px;
}
.palette button {
  justify-content: space-between;
  border: none;
  background: transparent;
  color: var(--muted);
}
.palette button.selected {
  color: var(--accent);
  background: var(--wash);
}
.palette button:focus-visible {
  outline-offset: -2px;
}
`
