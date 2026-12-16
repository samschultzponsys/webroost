/* Incoming-call popup — talks to the app process through window.callpopup. */
'use strict';
const $ = (id) => document.getElementById(id);
window.callpopup.onInfo((info) => {
  $('app').textContent = info.app;
  $('title').textContent = info.title || 'Incoming call';
  $('body').textContent = info.body || '';
  if (info.icon) $('icon').src = info.icon; else $('icon').remove();
  document.title = `${info.app}: ${info.title || 'incoming call'}`;
});
$('answer').addEventListener('click', () => window.callpopup.act('answer'));
$('decline').addEventListener('click', () => window.callpopup.act('decline'));
$('open').addEventListener('click', () => window.callpopup.act('open'));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.callpopup.act('open'); });
