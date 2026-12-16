/* Find bar (Ctrl+F) — talks to the app process through window.findbar. */
'use strict';
const q = document.getElementById('q');
const count = document.getElementById('count');
let timer = null;

const run = (forward = true) => window.findbar.query(q.value, forward);
q.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => run(true), 120); });
q.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); run(!e.shiftKey); }
  else if (e.key === 'Escape') { e.preventDefault(); window.findbar.close(); }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.findbar.close();
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); q.select(); }
});
document.getElementById('next').addEventListener('click', () => run(true));
document.getElementById('prev').addEventListener('click', () => run(false));
document.getElementById('close').addEventListener('click', () => window.findbar.close());

window.findbar.onOpen((last) => {
  if (last && !q.value) q.value = last;
  q.focus();
  q.select();
  if (q.value) run(true);
});
window.findbar.onResult((active, total) => {
  count.textContent = q.value ? `${active}/${total}` : '';
  count.classList.toggle('none', !!q.value && total === 0);
});
