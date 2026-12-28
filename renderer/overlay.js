// The game overlay's grid: one tile per app with a live preview.
// Click a tile (or press its number) to bring that app up; Esc goes back.
const grid = document.getElementById('grid');
let apps = [];

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v);
  }
  for (const k of kids) if (k != null) e.append(k);
  return e;
}

function open(a, tile) {
  if (!a.running && tile) tile.classList.add('starting');
  window.overlay.open(a.id);
}

function render() {
  const keep = document.activeElement?.dataset?.id;
  grid.replaceChildren(...apps.map((a, i) => {
    const badges = [];
    if (a.call) badges.push(el('span', { class: 'badge call' }, 'Call'));
    if (a.signedOut) badges.push(el('span', { class: 'badge out' }, 'Signed out'));
    if (a.unread > 0) badges.push(el('span', { class: 'badge' }, String(a.unread)));
    const shot = el('div', { class: 'shot' }, a.running ? (a.thumb ? el('img', { src: a.thumb, alt: '' }) : 'Preview coming…') : 'Not running: click to start');
    const tile = el('button', { class: `tile${a.running ? '' : ' off'}`, 'data-id': a.id, title: a.running ? `Open ${a.name}` : `Start ${a.name}` },
      el('div', { class: 'top' },
        a.icon ? el('img', { src: a.icon, alt: '' }) : null,
        el('span', { class: 'name' }, a.name),
        ...badges,
        i < 9 ? el('span', { class: 'num' }, String(i + 1)) : null),
      shot);
    tile.addEventListener('click', (e) => { e.stopPropagation(); open(a, tile); });
    return tile;
  }));
  if (keep) grid.querySelector(`[data-id="${CSS.escape(keep)}"]`)?.focus();
}

window.overlay.onApps(({ apps: list, hotkey }) => {
  // Running apps first, in their configured order.
  apps = [...list.filter((a) => a.running), ...list.filter((a) => !a.running)];
  document.getElementById('hint').replaceChildren('Pick an app (or press its number). ', el('kbd', {}, hotkey), ' or ', el('kbd', {}, 'Esc'), ' goes back to your game.');
  render();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); window.overlay.close(); return; }
  const n = Number(e.key);
  if (n >= 1 && n <= 9 && apps[n - 1]) { e.preventDefault(); open(apps[n - 1], grid.children[n - 1]); }
});
// A click on the background (not on a tile) goes back too.
document.getElementById('root').addEventListener('click', (e) => { if (e.target === e.currentTarget || e.target === grid) window.overlay.close(); });
