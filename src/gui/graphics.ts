/** Small, dependency-free line icons for the offline document. Decorative
 * SVGs never carry a label on their own. */
export const paths = {
  overview: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  team: "M8 4a3 3 0 1 1 0 6 3 3 0 0 1 0-6Zm8 0a3 3 0 1 1 0 6M2 20v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2m2-7a5 5 0 0 1 6 5v2",
  sessions: "M9 3 5 21M19 3l-4 18M4 8h17M3 16h17",
  network:
    "M12 3a3 3 0 1 1 0 6 3 3 0 1 1 0-6M5 15a3 3 0 1 1 0 6 3 3 0 1 1 0-6M19 15a3 3 0 1 1 0 6 3 3 0 1 1 0-6M12 9v3m0 0-5 4m5-4 5 4M8 18h8",
  tasks: "M3 6l2 2 4-5M3 14l2 2 4-5M13 6h8M13 14h8M13 20h8M4 20h3",
  workflows: "M3 3h6v6H3zM15 15h6v6h-6zM15 3h6v6h-6zM9 6h6M6 9v5a4 4 0 0 0 4 4h5",
  context: "M4 4h6l2 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM3 10h18M7 15h6",
  workspace:
    "M7 4a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Zm0 12a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5ZM7 9v7m0-2c7 0 11-1 11-6m0-5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z",
  integrations: "M14 3v5M9 3v5M6 8h11v4a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5V8ZM4 8h15m-7 9v4",
  activity: "M2 13h5l3-9 4 16 3-10 2 3h3",
  settings:
    "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h3m4 0h11M9 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm6 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4Zm-7 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4Z",
  approvals: "m12 2 8 3v6c0 6-5 9-8 11-3-2-8-5-8-11V5l8-3Zm-4 9 3 3 5-5",
  nodes:
    "M12 3a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM5 15a3 3 0 1 1 0 6 3 3 0 0 1 0-6Zm14 0a3 3 0 1 1 0 6 3 3 0 0 1 0-6ZM12 9v3m-7 3v-3h14v3",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  back: "M19 12H5m6 6-6-6 6-6",
  down: "m6 9 6 6 6-6",
  more: "m7 9 5-5 5 5M7 15l5 5 5-5",
  search: "M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14Zm5 12 5 5",
  add: "M12 5v14M5 12h14",
  close: "M5 5l14 14M19 5 5 19",
  check: "m4 12 5 5 11-11",
  warn: "M12 3 2 21h20L12 3Zm0 6v5m0 3v.5",
  refresh: "M4 11a8 8 0 0 1 14-5l2 3m0-6v6h-6m6 4a8 8 0 0 1-14 5l-2-3m6 0H4v6",
  play: "m6 4 14 8-14 8z",
  pause: "M8 4v16m8-16v16",
  stop: "M5 5h14v14H5z",
  inbox: "M3 14 6 4h12l3 10v6H3v-6h6l1 2h4l1-2h6",
  clock: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm0 4v5l3 2",
  lock: "M6 10h12v11H6zM8 10V7a4 4 0 1 1 8 0v3m-4 4v3",
  send: "M3 4l18 8-18 8 3-8-3-8Zm3 8h15",
  list: "M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5",
  board: "M4 4h4v16H4zm6 0h4v10h-4zm6 0h4v13h-4z",
  menu: "M4 6h16M4 12h16M4 18h16",
  message: "M21 15a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v9zM8 9h8m-8 4h5",
  copy: "M9 9h11v12H9zM5 16H4V4h11v1",
  terminal: "m4 6 6 6-6 6m9 0h7",
  file: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h4",
} as const

export function drawIcon(key: keyof typeof paths, map: typeof paths = paths) {
  return (
    '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
    map[key] +
    '"/></svg>'
  )
}
export const brand =
  '<svg class="brand-mark" aria-hidden="true" viewBox="0 0 32 32" fill="none"><path d="M16 2 28 9v14l-12 7-12-7V9z" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/><path d="M4 9l12 7 12-7m-12 7v14" stroke="currentColor" stroke-width="2.6"/><circle cx="16" cy="16" r="4" fill="currentColor"/></svg>'
