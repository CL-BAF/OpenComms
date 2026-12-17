export const RESPONSIVE = String.raw`
@media (max-width: 1050px) {
  :root {
    --nav: 205px;
    --gutter: 20px;
    --gap: 15px;
    --pad: 15px;
  }
  .version {
    font-size: 10px;
  }
  .brand {
    gap: 0 5px;
    padding: 0 3px;
    font-size: 15px;
  }
  .brand-mark {
    width: 22px;
    height: 22px;
  }
  .project-switch {
    gap: 5px;
    padding-inline: 6px;
  }
  #projectPath {
    font-weight: 500;
  }
  .agent-row,
  .data-row,
  .flow-row {
    flex-wrap: wrap;
  }
  .agent-actions {
    justify-content: flex-start;
  }
}
@media (max-width: 820px) {
  :root {
    --nav: min(270px, 88vw);
    --bar: 57px;
    --gutter: 16px;
  }
  .app-shell {
    grid-template-columns: minmax(0, 1fr);
  }
  .sidebar {
    position: fixed;
    inset: 0 auto auto 0;
    display: none;
    width: var(--nav);
    z-index: 8;
  }
  .nav-open .sidebar {
    display: flex;
  }
  body.nav-open {
    overflow: hidden;
  }
  .nav-open #navShade {
    display: block;
    position: fixed;
    inset: 0;
    background: #03060ad6;
    border: 0;
    border-radius: 0;
    z-index: 7;
  }
  #navToggle {
    display: inline-flex;
    margin-left: -7px;
  }
  .nav button {
    min-height: 39px;
  }
  .join-box {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 660px) {
  :root {
    --gap: 14px;
    --pad: 13px;
    --gutter: 13px;
  }
  .topbar {
    gap: 7px;
  }
  .page-title {
    font-size: 16px;
  }
  .quick-find span,
  .quick-find kbd,
  #emergencyBtn span {
    display: none;
  }
  .quick-find,
  #refreshBtn,
  #emergencyBtn {
    width: 35px;
    padding: 7px;
  }
  .top-actions {
    gap: 6px;
  }
  .toolbar,
  .detail-title-row {
    align-items: flex-start;
    flex-direction: column;
  }
  .toolbar > div:first-child,
  .detail-title-row > div:first-child {
    flex-basis: auto;
  }
  .inline-fields {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }
  .diagnostic-row,
  .integration-row {
    align-items: flex-start;
    flex-direction: column;
    gap: 5px;
  }
  .diagnostic-value,
  .integration-detail {
    max-width: 100%;
    text-align: left;
  }
  .modal-backdrop {
    padding: 9px;
  }
  .modal-body,
  .modal-head,
  .modal-foot {
    padding: 14px;
  }
  .modal {
    max-height: 96vh;
    max-height: 96dvh;
  }
  .detail-actions,
  .agent-actions,
  .join-controls {
    gap: 6px;
  }
  .recent-project {
    flex-wrap: wrap;
  }
  .overview {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 121px), 1fr));
  }
}
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation: none !important;
    transition: none !important;
    scroll-behavior: auto !important;
  }
}
@media (forced-colors: active) {
  .nav button.active,
  .tabbar button.active,
  .palette button.selected {
    outline: 2px solid Highlight;
    outline-offset: -3px;
  }
  .connection-dot {
    border: 2px solid currentColor;
  }
  button {
    border: 1px solid ButtonText;
  }
}
`
