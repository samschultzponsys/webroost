// The game overlay's tab strip at the bottom of an app window.
const tabs = document.getElementById('tabs');

window.obar.onTabs(({ tabs: list, active, hotkey }) => {
  tabs.replaceChildren(...list.map((t) => {
    const b = document.createElement('button');
    b.className = `tab${t.id === active ? ' active' : ''}`;
    b.title = t.name;
    if (t.icon) { const i = document.createElement('img'); i.src = t.icon; i.alt = ''; b.append(i); }
    const n = document.createElement('span'); n.className = 'n'; n.textContent = t.name; b.append(n);
    if (t.unread > 0 && t.id !== active) { const u = document.createElement('span'); u.className = 'u'; u.textContent = String(t.unread); b.append(u); }
    b.addEventListener('click', () => { if (t.id !== active) window.obar.switchTo(t.id); });
    return b;
  }));
  const back = document.getElementById('close');
  back.replaceChildren('Back ');
  const k = document.createElement('kbd'); k.textContent = hotkey; back.append(k);
  back.title = `Back to your game (${hotkey})`;
});
document.getElementById('grid').addEventListener('click', () => window.obar.grid());
document.getElementById('close').addEventListener('click', () => window.obar.close());
