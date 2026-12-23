'use strict';
/*
 * Skins: the looks a person can choose in Settings. The choice is kept on this phone only, in its own
 * storage key, so it survives signing out and updates, and works offline.
 * This file loads before the page is drawn, so the right skin is there from the first moment.
 * The styles themselves are in skins.css. "Original" is styles.css on its own.
 *
 *   bar     colour of the phone's status bar (bars: a different one on some screens)
 *   layout  how Lists is laid out. tabs: one list at a time; accordion: opening a list closes the others;
 *           columns: two columns of lists
 *   tones   list colours, used in turn
 *   mini    the small picture in the picker: background, text, field, button
 */
window.Skins = (() => {
  const KEY = 'notes-skin';
  const all = [
    { id: 'original', name: 'Original', bar: '#F6F5F2', mini: ['#F6F5F2', '#1C1B19', '#FFFFFF', '#0F766E'] },
    { id: 'blank', name: 'Blank', bar: '#ffffff', mini: ['#ffffff', '#0e1016', '#e3e4ea', '#1f3bff'] },
    { id: 'night', name: 'Night', bar: '#1c0f21', layout: 'tabs', mini: ['#1c0f21', '#f9eef4', '#352139', '#ff9d8a'] },
    {
      id: 'colour', name: 'Colour', bar: '#ffffff', layout: 'accordion', tones: ['#ffcf33', '#ff8562', '#f7a8d8', '#86b6ff', '#8fdcae'],
      mini: ['linear-gradient(#ffcf33 40%, #ff8562 40% 60%, #f7a8d8 60% 80%, #86b6ff 80%)', '#14120f', '#14120f', '#14120f'],
    },
    { id: 'board', name: 'Board', bar: '#e9def0', layout: 'columns', mini: ['#e9def0', '#241834', '#ffffff', '#5a35e8'] },
    { id: 'grid', name: 'Grid', bar: '#e8e8e8', square: true, mini: ['#e8e8e8', '#111111', '#111111', '#d1280f'] },
    { id: 'ruled', name: 'Ruled', bar: '#fdfdfd', mini: ['repeating-linear-gradient(#fdfdfd 0 9px, #b9d0ee 9px 10px)', '#1f2f7a', '#b9d0ee', '#ffe45c'] },
    { id: 'coast', name: 'Coast', bar: '#d6eff8', mini: ['linear-gradient(#d6eff8 52%, #4aa3b5 52% 62%, #0d5a6e 62%)', '#0d3442', '#3c8295', '#ffffff'] },
    { id: 'pocket', name: 'Pocket', bar: '#c8d3a0', bars: { lists: '#1f2b14' }, square: true, mini: ['#c8d3a0', '#1f2b14', '#dbe4ba', '#1f2b14'] },
    { id: 'ticket', name: 'Ticket', bar: '#0b4a45', mini: ['#0b4a45', '#ffffff', '#f1f8f4', '#ff9a3d'] },
    { id: 'press', name: 'Press', bar: '#f3f3f1', square: true, mini: ['#f3f3f1', '#141414', '#141414', '#141414'] },
  ];
  const find = (id) => all.find((s) => s.id === id) || all[0];

  let current = all[0];
  try { current = find(localStorage.getItem(KEY)); } catch { /* storage is blocked: stay on Original */ }

  function apply() {
    const root = document.documentElement;
    if (current === all[0]) root.removeAttribute('data-skin'); else root.setAttribute('data-skin', current.id);
    paintBar();
  }
  // tone: the number of the colour that fills the screen, if one does.
  function paintBar(screen, tone) {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) return;
    meta.content = (current.tones && tone != null && current.tones[tone]) || (current.bars && current.bars[screen]) || current.bar;
  }
  function choose(id) {
    current = find(id);
    try { localStorage.setItem(KEY, current.id); } catch { /* it still changes until the app is closed */ }
    apply();
  }
  apply();
  return { all, choose, paintBar, get current() { return current; } };
})();
