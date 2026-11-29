// Bespoke precision-crafted icons (24px optical grid, subtle rounded geometry).
const P = {
  check: '<path d="M5.5 12.6l4.1 4.1 8.9-9.2"/>',
  x: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  skip: '<path d="M6.5 12h11"/>',
  pause: '<rect x="7" y="5.5" width="3.2" height="13" rx="1.2"/><rect x="13.8" y="5.5" width="3.2" height="13" rx="1.2"/>',
  lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="3"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"/><circle cx="12" cy="15.2" r="1" fill="currentColor" stroke="none"/>',
  key: '<circle cx="8" cy="14.5" r="3.8"/><path d="M10.8 11.7l7.7-7.7M16 6.5l2.2 2.2M13.8 8.7l1.8 1.8"/>',
  folder: '<path d="M3.5 7.5a2.5 2.5 0 0 1 2.5-2.5h3.6l1.9 2h6.5a2.5 2.5 0 0 1 2.5 2.5v7a2.5 2.5 0 0 1-2.5 2.5H6a2.5 2.5 0 0 1-2.5-2.5z"/>',
  copy: '<rect x="9" y="8.5" width="11" height="11.5" rx="2.5"/><path d="M5.5 15V6.5A2.5 2.5 0 0 1 8 4h7.5"/>',
  play: '<path d="M8.5 6.4c0-.8.9-1.3 1.6-.9l8.2 5.1c.6.4.6 1.4 0 1.8l-8.2 5.1c-.7.4-1.6-.1-1.6-.9z"/>',
  trash: '<path d="M4.5 7h15M9.5 7V5a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 5v2M7 7l.9 11.2A2.2 2.2 0 0 0 10.1 20h3.8a2.2 2.2 0 0 0 2.2-1.8L17 7"/><path d="M10.5 11v5M13.5 11v5"/>',
  eye: '<path d="M2.5 12c2.2-4 5.5-6 9.5-6s7.3 2 9.5 6c-2.2 4-5.5 6-9.5 6s-7.3-2-9.5-6z"/><circle cx="12" cy="12" r="2.8"/>',
  alert: '<path d="M12 4.2l8.5 14.8a1.2 1.2 0 0 1-1 1.8H4.5a1.2 1.2 0 0 1-1-1.8z"/><path d="M12 10v4.2"/><circle cx="12" cy="17.2" r=".9" fill="currentColor" stroke="none"/>',
};

/** SVG markup for an icon name. */
export function icon(name, size = 14) {
  return `<svg class="i" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ''}</svg>`;
}
