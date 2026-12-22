/* GTD — local-first PWA (IndexedDB), optional sync through Supabase. No build step. */
'use strict';
(() => {
const VERSION = '0.7.4';

/* ---------- small helpers ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));
const now = () => new Date().toISOString();
const pad = n => String(n).padStart(2, '0');
const dstr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => dstr(new Date());
const parseD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseD(s); d.setDate(d.getDate() + n); return dstr(d); };
const diffDays = (a, b) => Math.round((Date.UTC(...ymd(b)) - Date.UTC(...ymd(a))) / 864e5); // b - a
const ymd = s => { const [y, m, d] = s.split('-').map(Number); return [y, m - 1, d]; };
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const md = s => { const d = parseD(s); return `${d.getMonth() + 1}/${d.getDate()}`; };
const mdw = s => { const d = parseD(s); return `${d.getMonth() + 1}/${d.getDate()} ${WD[d.getDay()]}`; };
const ime = e => e.isComposing || e.keyCode === 229; // Safari fires Enter after IME commit (WebKit 165004)
const LEADS = [[3, '3日前'], [7, '1週間前'], [14, '2週間前'], [30, '1ヶ月前']];
const leadLabel = n => (LEADS.find(l => l[0] === n) || [0, `${n}日前`])[1];

/* ---------- IndexedDB ---------- */
const DB_NAME = 'gtd', DB_VER = 4, STORES = ['tasks', 'projects', 'areas', 'labels', 'audio', 'meta', 'outbox', 'days', 'months'];
// stores that are shared between devices; every local write to them also leaves a note in 'outbox' until it is sent
const SYNC_STORES = ['tasks', 'projects', 'labels', 'days', 'months'];
let db;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VER);
    r.onupgradeneeded = () => { const d = r.result; STORES.forEach(s => { if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: 'id' }); }); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const tx = (store, mode, fn) => new Promise((res, rej) => {
  const t = db.transaction(store, mode); const s = t.objectStore(store); let out;
  const r = fn(s); if (r) r.onsuccess = () => { out = r.result; };
  t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
});
const getAll = s => tx(s, 'readonly', st => st.getAll());
const put = (s, v) => (SYNC_STORES.includes(s) ? putQ(s, v) : tx(s, 'readwrite', st => st.put(v))).catch(e => { console.error(e); toast('保存に失敗しました'); });
const qEntry = (s, v) => ({ id: s + ':' + v.id, store: s, rid: v.id, at: v.updatedAt });
function putQ(s, v) {
  return new Promise((res, rej) => {
    const t = db.transaction([s, 'outbox'], 'readwrite');
    t.objectStore(s).put(v); t.objectStore('outbox').put(qEntry(s, v));
    t.oncomplete = () => { res(); kick(); }; t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
const getOne = (s, id) => tx(s, 'readonly', st => st.get(id));

/* ---------- state ----------
   Task: which list it is in is decided by "いつ" only (when + list), never by project or label.
   list: 'inbox' (いつ未定) | 'anytime' (いつでも) | 'someday' (いつか); when: date → 今日/予定 */
const S = { tasks: new Map(), projects: new Map(), labels: new Map(), days: new Map(), months: new Map(), // days: Daily Log, id YYYY-MM-DD; months: 来月は… notes, id YYYY-MM
 
  meta: { id: 'settings', schema: 2, defaultLead: 3, lastExport: null, collapsed: {}, backupPlan: 'monthEnd', backupAudio: false, backupSnooze: null, since: null, filter: null, anyOpen: false } };
const live = x => x && !x.deletedAt;
const T = () => [...S.tasks.values()].filter(live);
function saveTask(t) { t.updatedAt = now(); S.tasks.set(t.id, t); return put('tasks', t); }
function saveProject(p) { p.updatedAt = now(); S.projects.set(p.id, p); return put('projects', p); }
function saveLabel(l) { l.updatedAt = now(); S.labels.set(l.id, l); return put('labels', l); }
function saveDay(d) { d.updatedAt = now(); S.days.set(d.id, d); return put('days', d); }
function saveMeta() { return put('meta', S.meta); }
function newTask(f = {}) {
  return { id: uid(), title: '', notes: '', when: null, deadline: null, leadDays: null, list: 'inbox', labelId: null, projectId: null, parentId: null,
    audioId: null, repeat: null, completedAt: null, createdAt: now(), updatedAt: now(), deletedAt: null, order: Date.now(), ...f };
}
function newProject(f = {}) {
  return { id: uid(), title: '', notes: '', labelId: null, deadline: null, leadDays: null, completedAt: null, order: Date.now(), createdAt: now(), updatedAt: now(), deletedAt: null, ...f };
}

/* ---------- label colours: store what the user picked, show a version that is readable on the dark background ---------- */
const PRESETS = ['#7AA7F0', '#5EC2C6', '#7CC495', '#D9C36A', '#A99AE8', '#C8A888'];
function hexToHsl(h) {
  let r = parseInt(h.slice(1, 3), 16) / 255, g = parseInt(h.slice(3, 5), 16) / 255, b = parseInt(h.slice(5, 7), 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b); let hh = 0, s = 0; const l = (mx + mn) / 2;
  if (mx !== mn) { const d = mx - mn; s = l > .5 ? d / (2 - mx - mn) : d / (mx + mn);
    hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; hh *= 60; }
  return [hh, s, l];
}
function hslToHex(h, s, l) {
  const f = n => { const k = (n + h / 30) % 12, a = s * Math.min(l, 1 - l); const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); return Math.round(c * 255).toString(16).padStart(2, '0'); };
  return '#' + f(0) + f(8) + f(4);
}
const lum = h => { const c = [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
function showColor(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || '')) return '#86857f';
  let [h, s, l] = hexToHsl(hex); s = Math.min(s, .7); let out = hslToHex(h, s, l);
  while (contrast(out, '#0d0d0d') < 4.5 && l < .95) { l += .02; out = hslToHex(h, s, l); }
  return out;
}
const nearRose = hex => { const [h, s] = hexToHsl(hex); return (h >= 330 || h <= 25) && s > .35; };
const labelOf = t => { const id = t.labelId || (t.projectId && S.projects.get(t.projectId)?.labelId); const l = id && S.labels.get(id); return live(l) ? l : null; };
const labelTag = l => l ? `<span class="lab"><i style="background:${showColor(l.color)}"></i>${esc(l.title)}</span>` : '';

/* ---------- repeat ---------- */
// rule: {type:'daily'|'weekdays'|'weekly'|'monthly'|'yearly', days:[0..6], dom:1..31|'last', md:'MM-DD'}
const lastDom = d => new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
function repMatch(r, s) {
  const d = parseD(s), w = d.getDay();
  switch (r.type) {
    case 'daily': return true;
    case 'weekdays': return w >= 1 && w <= 5;
    case 'weekly': return (r.days || []).includes(w);
    case 'monthly': return r.dom === 'last' ? d.getDate() === lastDom(d) : d.getDate() === Math.min(r.dom, lastDom(d));
    case 'yearly': return s.slice(5) === r.md || (r.md === '02-29' && s.slice(5) === '02-28' && lastDom(new Date(d.getFullYear(), 1, 1)) === 28);
  }
  return false;
}
function repNext(r, from, inclusive) {
  let s = inclusive ? from : addDays(from, 1);
  for (let i = 0; i < 800; i++, s = addDays(s, 1)) if (repMatch(r, s)) return s;
  return null;
}
function repLabel(r) {
  if (!r) return '';
  if (r.type === 'daily') return '毎日';
  if (r.type === 'weekdays') return '平日';
  if (r.type === 'weekly') return '毎週' + (r.days || []).slice().sort().map(i => WD[i]).join('');
  if (r.type === 'monthly') return '毎月' + (r.dom === 'last' ? '末' : r.dom + '日');
  if (r.type === 'yearly') return '毎年' + +r.md.slice(0, 2) + '/' + +r.md.slice(3);
  return '';
}
// option A: only one live occurrence; the next one is created when this one is completed
function spawnNext(t) {
  const base = t.when && t.when > today() ? t.when : today();
  // the id is made from series + date, so two devices that complete the same occurrence make one next task, not two
  const root = t.repeatOf || t.id; let next = repNext(t.repeat, base), id, old;
  for (; next; next = repNext(t.repeat, next)) {
    id = root + '@' + next; old = S.tasks.get(id);
    if (id !== t.id && !(old && (old.completedAt || old.skipped))) break; // that day is already done or skipped: look further
  }
  if (!next) return null;
  if (live(old)) { t.spawnedId = old.id; saveTask(t); return old; }
  const off = t.deadline && t.when ? diffDays(t.when, t.deadline) : null;
  const n = newTask({ id, title: t.title, notes: t.notes, when: next, deadline: off !== null ? addDays(next, off) : null, leadDays: t.leadDays, list: t.list,
    labelId: t.labelId, projectId: t.projectId, repeat: t.repeat, habit: !!t.habit, short: t.short || '', repeatOf: root, order: Date.now() });
  saveTask(n);
  kids(t.id).forEach(k => { const src = k.src || k.id; saveTask(newTask({ id: n.id + ':' + src, src, title: k.title, notes: k.notes, parentId: n.id, order: k.order })); });
  t.spawnedId = n.id; saveTask(t);
  return n;
}
function unspawn(t) {
  const n = t.spawnedId && S.tasks.get(t.spawnedId);
  if (live(n) && !n.completedAt) { const d = now(); [n, ...kids(n.id)].forEach(x => { x.deletedAt = d; saveTask(x); }); }
  t.spawnedId = null;
}
// a series has one open occurrence; if sync brought in more (made by v0.7.2 or older, or while offline), keep the newest
function dedupeRepeats() {
  const open = new Map(); let n = 0;
  for (const t of tops()) if (t.repeat && active(t) && !t.reopened) { const k = t.repeatOf || t.id; if (!open.has(k)) open.set(k, []); open.get(k).push(t); }
  for (const l of open.values()) {
    if (l.length < 2) continue;
    l.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id)).pop(); // same answer on every device
    const d = now(); l.forEach(t => { t.spawnedId = null; [t, ...kids(t.id)].forEach(x => { x.deletedAt = d; saveTask(x); }); n++; }); // no spawnedId: not a "skipped" day on the Monthly Log
  }
  return n;
}
function fixRepeatWhen(t) {
  const td = today(); const from = t.when && t.when >= td ? t.when : td;
  if (!t.when || !(t.when >= td && repMatch(t.repeat, t.when))) t.when = repNext(t.repeat, from, true);
  if (t.list === 'someday') t.list = 'anytime';
}

/* ---------- where does a task live ---------- */
const kids = id => T().filter(t => t.parentId === id);
const openKids = id => kids(id).filter(t => !t.completedAt);
const lead = t => t.leadDays ?? S.meta.defaultLead ?? 3;
const active = t => !t.completedAt;
function where(t, td) { // top-level tasks only; subtasks follow their parent
  if (t.completedAt) return 'done';
  if ((t.when && t.when <= td) || (t.deadline && t.deadline <= td)) return 'today';
  if (t.when && t.when > td) return 'upcoming';
  if (t.list === 'someday') return 'someday';
  if (t.list === 'anytime') return 'anytime';
  return 'inbox';
}
const WHERE_JP = { inbox: 'Inbox', today: '今日', upcoming: '予定', someday: 'いつか', anytime: 'いつでも', done: '完了' };
const tops = () => T().filter(t => !t.parentId);
function passFilter(t) {
  const f = S.meta.filter; if (!f) return true;
  if (f.kind === 'label') return labelOf(t)?.id === f.id;
  if (f.kind === 'project') return t.projectId === f.id;
  return true;
}
const listOf = (w, td) => tops().filter(t => where(t, td) === w && passFilter(t));

function badge(dl, ld, td) {
  if (!dl) return '';
  const n = diffDays(td, dl);
  if (n < 0) return `<span class="mk od">${-n}日超過</span>`;
  if (n === 0) return `<span class="mk ds">今日まで</span>`;
  if (n <= ld) return n <= 3 ? `<span class="mk ds">あと${n}日</span>` : `<span class="mk dg">あと${n}日</span>`;
  return `<span class="mk dl">${md(dl)}</span>`;
}

/* ---------- navigation ---------- */
const TABS = ['inbox', 'today', 'upcoming', 'someday', 'done'];
const nav = { tab: 'inbox', stack: [] }; // stack: {v:'task'|'project'|'settings'|'label'|'pick', id}
const cur = () => nav.stack[nav.stack.length - 1] || { v: nav.tab };
function go(v, id) { nav.stack.push({ v, id }); history.pushState({ d: nav.stack.length }, ''); render('r'); }
function back() { if (nav.stack.length) history.back(); }
window.addEventListener('popstate', () => { if (nav.stack.length) { nav.stack.pop(); render('l'); } });
function setTab(tab, dir) {
  if (tab === nav.tab && !nav.stack.length) { $('#view').scrollTop = 0; return; }
  const d = dir || (TABS.indexOf(tab) > TABS.indexOf(nav.tab) ? 'r' : 'l');
  const n = nav.stack.length; nav.stack = []; nav.tab = tab;
  if (n) history.go(-n);
  render(d);
}

/* ---------- rendering ---------- */
function flushSub() { // keep a typed-but-not-entered subtask
  const el = $('#subadd'); if (!el) return false; const v = el.value.trim(); if (!v) return false;
  const p = S.tasks.get(el.dataset.pid); if (!live(p)) return false; el.value = ''; $('#subbtn').hidden = true;
  saveTask(newTask({ title: v, parentId: p.id, order: Date.now() }));
  return true;
}
// leftover dated tasks count as today. Only in memory, never saved by itself: saving would make a stale copy look newer
// than a completion made on another device, and sync would undo that completion
function rollover(td) {
  for (const t of tops()) if (active(t) && t.when && t.when < td) { if (!t.plan0 && !t.repeat) t.plan0 = t.when; t.when = td; } // plan0: first planned day, for 持ち越し on the Monthly Log
}
let lastDay = today();
const GEAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.4 13a7.6 7.6 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-1.7-1L15 3.5h-4l-.4 2.5a7.4 7.4 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.4 7.4 0 0 0 1.7-1l2.4 1 2-3.4ZM13 15.5A3.5 3.5 0 1 1 13 8.5a3.5 3.5 0 0 1 0 7Z" transform="translate(-1 0)"/></svg>';
function render(anim) {
  flushSub();
  const td = today(); lastDay = td; rollover(td); // every time: sync may have brought in leftover tasks
  const c = cur(); let h;
  switch (c.v) {
    case 'inbox': h = vInbox(td); break;
    case 'today': h = vToday(td); break;
    case 'upcoming': h = vUpcoming(td); break;
    case 'someday': h = vSomeday(td); break;
    case 'done': h = vDone(td); break;
    case 'task': h = vTask(c.id, td); break;
    case 'project': h = vProject(c.id, td); break;
    case 'pick': h = vPick(c.id, td); break;
    case 'settings': h = vSettings(td); break;
    case 'label': h = vLabel(c.id); break;
  }
  if (!h) { nav.stack.pop(); return render(anim); }
  const root = !nav.stack.length;
  $('#hdr').innerHTML = hdr(h.sub, h.title, h.count, root ? null : backLabel(), h.small, root);
  const old = $('#view'); const v = document.createElement('div'); v.className = 'view'; v.id = 'view';
  if (anim) v.classList.add(anim === 'l' ? 'in-l' : 'in-r');
  v.innerHTML = (h.top || '') + (root ? filterBar() : '') + h.body; old.replaceWith(v);
  if (!anim && old.scrollTop) v.scrollTop = old.scrollTop;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === nav.tab));
  const ib = tops().filter(t => where(t, td) === 'inbox').length; $('#tn-inbox').textContent = ib ? ib : '';
  $('#tn-day').textContent = new Date().getDate();
  $('#fabwrap').hidden = !(c.v === 'inbox');
  h.after && h.after(v);
  if (ML.open) mlRender();
}
function backLabel() {
  const prev = nav.stack[nav.stack.length - 2];
  if (!prev) return WHERE_JP[nav.tab];
  if (prev.v === 'project') return S.projects.get(prev.id)?.title || 'プロジェクト';
  if (prev.v === 'task') return S.tasks.get(prev.id)?.title || 'タスク';
  if (prev.v === 'settings') return '設定';
  return '戻る';
}
function hdr(sub, title, count, backTo, small, gear) {
  return `<div class="sub">${backTo ? `<button type="button" class="back" data-a="back">‹ ${esc(backTo)}</button>` : `<span>${esc(sub)}</span>`}${backTo && sub && sub !== backTo ? `<span>${esc(sub)}</span>` : ''}${gear ? `<button type="button" class="mlgo" data-a="mlog">Monthly Log</button>` : ''}${gear ? `<button type="button" class="gear" data-a="settings" aria-label="設定">${GEAR}</button>` : ''}</div>
  <div class="tr"><span class="h1${small ? ' sm' : ''}">${esc(title)}</span>${count !== undefined && count !== null ? `<span class="cnt">${count}</span>` : ''}</div>`;
}
function filterBar() {
  const ls = [...S.labels.values()].filter(live).sort(byOrder);
  const ps = [...S.projects.values()].filter(p => live(p) && !p.completedAt).sort(byOrder);
  if (!ls.length && !ps.length) return '';
  const f = S.meta.filter, on = (k, id) => f && f.kind === k && f.id === id;
  return `<div class="fbar" role="toolbar" aria-label="絞り込み"><button type="button" class="fc${f ? '' : ' on'}" data-a="filter">すべて</button>${ls.map(l => `<button type="button" class="fc${on('label', l.id) ? ' on' : ''}" data-a="filter" data-k="label" data-id="${l.id}"><i style="background:${showColor(l.color)}"></i>${esc(l.title)}</button>`).join('')}${ps.map(p => `<button type="button" class="fc pj${on('project', p.id) ? ' on' : ''}" data-a="filter" data-k="project" data-id="${p.id}">${esc(p.title)}</button>`).join('')}</div>`;
}

/* task row */
function row(t, td, o = {}) {
  const p = t.projectId ? S.projects.get(t.projectId) : null, par = t.parentId ? S.tasks.get(t.parentId) : null;
  const ks = t.parentId ? [] : kids(t.id); const kd = ks.filter(k => k.completedAt).length;
  const meta = [];
  if (o.parentName && par) meta.push(`<span>↳ ${esc(par.title)}</span>`);
  if (!t.parentId) { const l = labelOf(t); if (l) meta.push(labelTag(l)); }
  if (live(p) && !o.inProject) meta.push(`<button type="button" class="tg pjl" data-a="proj" data-id="${p.id}">${esc(p.title)}</button>`);
  if (o.where) meta.push(`<span>${o.where}</span>`);
  if (ks.length) meta.push(o.nest ? `<span class="tg" data-a="fold" data-id="${t.id}">子タスク ${kd}/${ks.length} ${S.meta.collapsed[t.id] ? '▸' : '▾'}</span>` : `<span>子タスク ${kd}/${ks.length}</span>`);
  if (t.repeat && !t.parentId) meta.push(`<span>↻ ${repLabel(t.repeat)}${t.habit ? '・習慣' : ''}</span>`);
  if (o.whenDate && t.when && t.when > td) meta.push(`<span>${mdw(t.when)}</span>`);
  if (t.notes) meta.push('<span>メモ</span>');
  if (t.audioId) meta.push('<span>● 録音</span>');
  const done = !!t.completedAt;
  return `<div class="row${o.child ? ' ch' : ''}" data-id="${t.id}"${o.g && !o.child ? ` data-g="${o.g}" data-dir="${o.dir || 'asc'}"` : ''}>
    <button type="button" class="rdel" data-a="rowdel" tabindex="-1">削除</button>
    <button type="button" class="cb${done ? ' on' : ''}" data-a="check" data-id="${t.id}" aria-label="${done ? '未完了に戻す' : '完了'}"><i></i></button>
    <div class="rb" data-a="open" data-id="${t.id}"><div class="tt${done ? ' dn' : ''}">${esc(t.title) || '<span class="k">（無題）</span>'}</div>${meta.length ? `<div class="mt">${meta.join('')}</div>` : ''}</div>
    <span>${done || t.parentId ? '' : badge(t.deadline, lead(t), td)}</span></div>`;
}
function nested(list, td, o = {}) {
  return list.map(t => {
    let h = row(t, td, { ...o, nest: true });
    if (!S.meta.collapsed[t.id]) h += openKids(t.id).sort(byOrder).map(k => row(k, td, { child: true, g: null })).join('');
    return h;
  }).join('');
}
const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0);
const byNewest = (a, b) => b.createdAt.localeCompare(a.createdAt);
const byOrderDesc = (a, b) => (b.order ?? 0) - (a.order ?? 0); // newest first, until moved by hand
const empty = m => `<p class="empty">${m}</p>`;
const fNote = () => S.meta.filter ? '（絞り込み中）' : '';

function vInbox(td) {
  const l = listOf('inbox', td).sort(byOrderDesc);
  return { sub: 'いつやるか未定' + fNote(), title: 'Inbox', count: l.length, body: l.length ? nested(l, td, { g: 'inbox', dir: 'desc' }) : empty('Inbox は空です。<br>右下の＋で、思いついたことを入れましょう。') };
}
function vToday(td) {
  const d = new Date();
  const l = listOf('today', td);
  const od = l.filter(t => t.deadline && t.deadline < td).sort((a, b) => a.deadline.localeCompare(b.deadline));
  const dt = [];
  const rest = l.filter(t => !od.includes(t)).sort(byOrder);
  const any = listOf('anytime', td).sort(byOrder);
  let b = '';
  if (od.length) b += `<div class="sec r"><span>期限切れ</span><span>${od.length}</span></div>` + nested(od, td);
  if (dt.length || rest.length) b += `<div class="sec"><span>今日やる</span><span>${dt.length + rest.length}</span></div>` + nested(rest, td, { g: 'today' });
  if (!l.length) b += empty('今日やることはありません。');
  b += `<button type="button" class="sec any" data-a="anyfold" aria-expanded="${S.meta.anyOpen ? 'true' : 'false'}"><span>いつでも（手が空いたら）${S.meta.anyOpen ? '▾' : '▸'}</span><span>${any.length}</span></button>`;
  if (S.meta.anyOpen) b += any.length ? nested(any, td, { g: 'anytime' }) : `<p class="k" style="padding:12px 0">日を決めずに、やると決めたものがここに入ります。</p>`;
  return { sub: `${d.getMonth() + 1}月${d.getDate()}日 ${WD[d.getDay()]}曜日` + fNote(), title: '今日', count: l.length, top: dlogBox(td), body: b };
}
/* Daily Log: a small, optional box at the top of 今日 (mood −2..+2, sleep hours, one-line note). Nothing nags when it is empty. */
const DL = { open: false, back: 0 }; // back: 0 = today, 1 = yesterday
const dlId = () => addDays(today(), -DL.back);
function dayRec(id) { // live object kept in S.days; updatedAt stays null until it is really saved, so a synced copy still wins
  let d = S.days.get(id);
  if (!d) { d = { id, mood: null, sleep: null, memo: '', createdAt: now(), updatedAt: null, deletedAt: null }; S.days.set(id, d); }
  return d;
}
const moodTxt = m => m > 0 ? '+' + m : m < 0 ? '−' + -m : '0';
function daySum(d) {
  if (!d) return '';
  const p = [];
  if (d.mood != null) p.push('気分 ' + moodTxt(d.mood));
  if (d.sleep != null) p.push(d.sleep.toFixed(1) + 'h');
  if (d.memo) p.push(d.memo);
  return p.join(' ・ ');
}
function dlCtl(d) {
  return `<div class="dlr"><span class="dll">気分</span><div class="mood" role="group" aria-label="気分">${[-2, -1, 0, 1, 2].map(v => `<button type="button" data-a="dlmood" data-v="${v}" class="${d.mood === v ? 'on' : ''}" aria-pressed="${d.mood === v}">${moodTxt(v)}</button>`).join('')}</div></div>
  <div class="dlr"><span class="dll">睡眠</span><div class="slp"><button type="button" data-a="dlsleep" data-v="-1" aria-label="30分減らす">−</button><span class="sv${d.sleep == null ? ' k' : ''}">${d.sleep == null ? '—' : d.sleep.toFixed(1) + 'h'}</span><button type="button" data-a="dlsleep" data-v="1" aria-label="30分増やす">＋</button>${d.sleep != null ? '<button type="button" class="x" data-a="dlsleepclr" aria-label="睡眠を消す">×</button>' : ''}</div></div>`;
}
function dlogBox(td) {
  if (!DL.open) {
    const sum = daySum(S.days.get(td));
    return `<button type="button" class="dlog" data-a="dlopen" aria-expanded="false"><span class="dlk">今日の記録</span><span class="dls${sum ? '' : ' k'}">${sum ? esc(sum) : '気分・睡眠・気づき'}</span><span class="dlc">▸</span></button>`;
  }
  const id = dlId(), d = S.days.get(id) || { mood: null, sleep: null, memo: '' };
  const seg = (n, l) => `<button type="button" data-a="dlday" data-v="${n}" class="${DL.back === n ? 'on' : ''}">${l} ${mdw(addDays(td, -n))}</button>`;
  return `<div class="dlog open" id="dlog"><div class="dlh"><div class="seg">${seg(0, '今日')}${seg(1, '昨日')}</div><button type="button" class="lnk" data-a="dlclose">閉じる</button></div>
  <div id="dlctl">${dlCtl(d)}</div>
  <div class="dlr"><span class="dll">気づき</span><input type="text" class="dlm" data-a="dlmemo" value="${esc(d.memo || '')}" placeholder="1行で（キーボードのマイクで話せます）" enterkeyhint="done" autocomplete="off"></div></div>`;
}
function dlSet(f) { // change mood/sleep without redrawing the list (keeps the note's keyboard up)
  const d = dayRec(dlId()); f(d); saveDay(d);
  const box = $('#dlctl'); if (box) box.innerHTML = dlCtl(d);
}

function vUpcoming(td) {
  const l = listOf('upcoming', td).sort((a, b) => a.when.localeCompare(b.when) || byOrder(a, b));
  const lim = addDays(td, 7); let b = '', last = '';
  for (const t of l) {
    const k = t.when; let g, lab;
    if (k <= lim) { g = k; lab = (k === addDays(td, 1) ? '明日 ' : '') + mdw(k); }
    else { const d = parseD(k); g = k.slice(0, 7); lab = `${d.getFullYear()}年${d.getMonth() + 1}月`; }
    if (g !== last) { b += `<div class="sec"><span>${lab}</span><span></span></div>`; last = g; }
    b += nested([t], td, { whenDate: k > lim, g: 'd' + k });
  }
  return { sub: 'やる日が決まっている' + fNote(), title: '予定', count: l.length, body: b || empty('先の予定はありません。<br>タスクの「いつ」で日付を選ぶとここに並びます。') };
}
function vSomeday(td) {
  const l = listOf('someday', td).sort(byOrderDesc);
  return { sub: 'やるかもしれない' + fNote(), title: 'いつか', count: l.length, body: l.length ? nested(l, td, { g: 'someday', dir: 'desc' }) : empty('「いつか」にしたものがここに並びます。') };
}
function vDone(td) {
  const l = T().filter(t => t.completedAt && (!t.parentId || !S.tasks.get(t.parentId)?.completedAt) && passFilter(t.parentId ? S.tasks.get(t.parentId) || t : t));
  const pj = S.meta.filter ? [] : [...S.projects.values()].filter(p => live(p) && p.completedAt).map(p => ({ ...p, _p: 1 }));
  const all = [...l, ...pj].sort((a, b) => b.completedAt.localeCompare(a.completedAt)).slice(0, 300);
  let last = '', b = '';
  for (const t of all) {
    const k = dstr(new Date(t.completedAt));
    if (k !== last) { b += `<div class="sec"><span>${k === td ? '今日' : mdw(k)}</span><span></span></div>`; last = k; }
    b += t._p ? `<div class="row"><button type="button" class="cb on" data-a="reopenproj" data-id="${t.id}" aria-label="プロジェクトを再開"><i></i></button><div class="rb" data-a="proj" data-id="${t.id}"><div class="tt dn">${esc(t.title)}</div><div class="mt"><span>プロジェクト</span></div></div><span></span></div>`
      : row(t, td, { parentName: 1 });
  }
  return { sub: '終わったもの' + fNote(), title: '完了', count: l.length, body: b || empty('完了したものがここに並びます。') };
}

/* project: a window across all lists */
function vProject(id, td) {
  const p = S.projects.get(id); if (!live(p)) return null;
  const ts = tops().filter(t => t.projectId === id);
  const open = ts.filter(active), done = ts.filter(t => t.completedAt);
  let b = `<textarea class="dnotes" data-pf="notes" rows="1" placeholder="メモ" style="padding:12px 0;border-bottom:1px solid var(--ln)">${esc(p.notes)}</textarea>
  <div class="prog"><span style="width:${ts.length ? Math.round(done.length / ts.length * 100) : 0}%"></span></div><p class="k" style="margin:6px 0 0">完了 ${done.length} / ${ts.length}${p.completedAt ? '・このプロジェクトは完了済み' : ''}</p>`;
  for (const w of ['inbox', 'today', 'anytime', 'upcoming', 'someday']) {
    const l = open.filter(t => where(t, td) === w).sort(w === 'upcoming' ? (a, b) => a.when.localeCompare(b.when) : byOrder);
    if (l.length) b += `<div class="sec"><span>${WHERE_JP[w]}</span><span>${l.length}</span></div>` + nested(l, td, { inProject: 1, whenDate: 1 });
  }
  b += `<div class="btns"><button type="button" class="btn" data-a="addto" data-id="${id}">＋ タスクを追加</button><button type="button" class="btn" data-a="pick" data-id="${id}">Inbox から追加</button></div>`;
  if (done.length) b += `<div class="sec"><span>完了</span><span>${done.length}</span></div>` + done.sort((a, b) => b.completedAt.localeCompare(a.completedAt)).slice(0, 20).map(t => row(t, td, { inProject: 1 })).join('');
  b += `<div class="sec"><span>プロジェクトの設定</span><span></span></div>
  ${deadlineField(p, td, 'p')}
  <div class="fld"><span class="lb">ラベル</span>${labelSelect(p.labelId, 'plabel')}</div>
  <div class="btns"><button type="button" class="btn" data-a="renproj">名前を変更</button>${p.completedAt ? '<button type="button" class="btn" data-a="reopenproj" data-id="' + p.id + '">再開する</button>' : '<button type="button" class="btn pri" data-a="doneproj">プロジェクトを完了</button>'}<button type="button" class="btn dan" data-a="delproj">削除</button></div>`;
  return { sub: 'プロジェクト', title: p.title, count: open.length, body: b, small: p.title.length > 8, after: v => autosize(v.querySelector('[data-pf]')) };
}
function vPick(pid, td) { // choose Inbox tasks to pull into a project; their いつ stays unset
  const p = S.projects.get(pid); if (!live(p)) return null;
  const l = tops().filter(t => where(t, td) === 'inbox' && t.projectId !== pid).sort(byNewest);
  const b = l.length ? `<p class="k" style="margin:12px 0 0">選んだタスクに「${esc(p.title)}」の印が付きます。いつやるかは未定のまま Inbox に残ります。</p>
    ${l.map(t => `<label class="pick"><input type="checkbox" value="${t.id}"><span class="tt">${esc(t.title)}</span>${t.projectId ? `<span class="k">${esc(S.projects.get(t.projectId)?.title || '')}</span>` : ''}</label>`).join('')}
    <div class="btns"><button type="button" class="btn pri" data-a="pickgo" data-id="${pid}">選んだタスクを追加</button></div>` : empty('Inbox に取り込めるタスクはありません。');
  return { sub: p.title, title: 'Inbox から追加', small: true, body: b };
}
function labelSelect(sel, a) {
  return `<select class="sel" data-a="${a}"><option value="">なし</option>${[...S.labels.values()].filter(live).sort(byOrder).map(l => `<option value="${l.id}"${l.id === sel ? ' selected' : ''}>${esc(l.title)}</option>`).join('')}<option value="__new">＋ 新しいラベル…</option></select>`;
}
function projectSelect(sel) {
  return `<select class="sel" data-a="tproj"><option value="">なし</option>${[...S.projects.values()].filter(p => live(p) && (!p.completedAt || p.id === sel)).sort(byOrder).map(p => `<option value="${p.id}"${p.id === sel ? ' selected' : ''}>${esc(p.title)}</option>`).join('')}<option value="__new">＋ 新しいプロジェクト…</option></select>`;
}
function deadlineField(x, td, kind) {
  const ld = x.leadDays;
  return `<div class="fld"><span class="lb">締切</span><div class="dline">
    <button type="button" class="dinp" data-a="datepick" data-k="${kind}deadline" data-v="${x.deadline || ''}">${x.deadline ? mdw(x.deadline) : '日付を選ぶ'}</button>${x.deadline ? `<button type="button" class="x" data-a="${kind}deadlineclr" aria-label="締切を消す">×</button>${badge(x.deadline, ld ?? S.meta.defaultLead, td)}` : ''}</div>
    ${x.deadline ? `<div class="dline" style="margin-top:10px"><span class="k">印を付けるのは</span><select class="sel" data-a="${kind}lead">
      <option value=""${ld == null ? ' selected' : ''}>初期値（${leadLabel(S.meta.defaultLead)}）</option>
      ${LEADS.map(([n, l]) => `<option value="${n}"${ld === n ? ' selected' : ''}>${l}</option>`).join('')}
      ${ld != null && !LEADS.some(l => l[0] === ld) ? `<option value="${ld}" selected>${ld}日前</option>` : ''}
      <option value="custom">日数を指定…</option></select><span class="k">から</span></div>` : ''}</div>`;
}
function repeatField(t) {
  const r = t.repeat, ty = r ? r.type : '';
  const opts = [['', 'しない'], ['daily', '毎日'], ['weekdays', '平日（月〜金）'], ['weekly', '毎週（曜日を選ぶ）'], ['monthly', '毎月'], ['yearly', '毎年']];
  let extra = '';
  if (ty === 'weekly') extra = `<div class="chips" style="margin-top:10px">${WD.map((w, i) => `<button type="button" class="chip${r.days.includes(i) ? ' on' : ''}" data-a="repday" data-v="${i}" style="min-width:44px">${w}</button>`).join('')}</div>`;
  if (ty === 'monthly') extra = `<div class="dline" style="margin-top:10px"><select class="sel" data-a="repdom">${Array.from({ length: 31 }, (_, i) => `<option value="${i + 1}"${r.dom === i + 1 ? ' selected' : ''}>${i + 1}日</option>`).join('')}<option value="last"${r.dom === 'last' ? ' selected' : ''}>月末</option></select></div>`;
  return `<div class="fld"><span class="lb">繰り返し${r ? `　<span style="color:var(--ac)">↻ ${repLabel(r)}・完了すると次の回が予定に出ます</span>` : ''}</span>
    <select class="sel" data-a="rep">${opts.map(([v, l]) => `<option value="${v}"${ty === v ? ' selected' : ''}>${l}</option>`).join('')}</select>${extra}${r ? habitField(t) : ''}</div>`;
}
// recurring task → can be shown as a habit column on the Monthly Log sheet, with an optional short name (4 chars)
function habitField(t) {
  return `<label class="hchk"><input type="checkbox" data-a="habit"${t.habit ? ' checked' : ''}>習慣としてシートに出す</label>
  ${t.habit ? `<div class="dline hshort"><span class="k">略称（4文字まで）</span><input type="text" class="sh" data-a="hshort" maxlength="4" value="${esc(t.short || '')}" placeholder="${esc(autoShort(t.title))}" enterkeyhint="done" autocomplete="off"></div>` : ''}`;
}
const autoShort = s => { const a = [...String(s || '')]; return a.length > 4 ? a.slice(0, 4).join('') + '…' : a.join(''); };
const clearHabit = t => { const h = { habit: t.habit, short: t.short }; t.habit = false; t.short = ''; return h; };
function vTask(id, td) {
  const t = S.tasks.get(id); if (!live(t)) return null;
  const par = t.parentId ? S.tasks.get(t.parentId) : null;
  const w = par ? where(par, td) : where(t, td);
  const ks = t.parentId ? [] : kids(t.id).sort(byOrder);
  const isChild = !!t.parentId;
  const wb = (v, l) => `<button type="button" class="chip${(v === w || (v === 'date' && w === 'upcoming')) ? ' on' : ''}" data-a="sched" data-v="${v}">${l}</button>`;
  let b = `<div class="fld"><span class="lb">タイトル</span><textarea class="dnotes" style="min-height:0" data-tf="title" rows="1" placeholder="タイトル">${esc(t.title)}</textarea></div>
  <div class="fld"><textarea class="dnotes" data-tf="notes" rows="1" placeholder="メモ">${esc(t.notes)}</textarea></div>`;
  if (!isChild) b += `<div class="fld"><span class="lb">いつ</span><div class="chips">${wb('today', '今日')}${wb('anytime', 'いつでも')}${wb('someday', 'いつか')}${w !== 'inbox' && w !== 'done' ? wb('inbox', 'Inbox に戻す') : ''}</div>
    <div class="dline" style="margin-top:10px"><span class="k">日付を選ぶ</span><button type="button" class="dinp" data-a="datepick" data-k="when" data-v="${t.when || ''}">${t.when ? mdw(t.when) : '日付を選ぶ'}</button>${t.when ? `<button type="button" class="x" data-a="whenclr" aria-label="日付を消す">×</button>` : ''}</div></div>
  ${deadlineField(t, td, 't')}
  ${repeatField(t)}
  <div class="fld"><span class="lb">プロジェクト</span><div class="dline">${projectSelect(t.projectId)}${t.projectId && live(S.projects.get(t.projectId)) ? `<button type="button" class="lnk" data-a="proj" data-id="${t.projectId}">開く ›</button>` : ''}</div></div>
  <div class="fld"><span class="lb">ラベル${!t.labelId && t.projectId && labelOf(t) ? '（プロジェクトのラベルを表示中）' : ''}</span>${labelSelect(t.labelId, 'tlabel')}</div>`;
  else b += `<div class="fld"><span class="lb">親タスク（子タスクに日付は付けません）</span><button type="button" class="lnk" style="padding:0" data-a="open" data-id="${par.id}">${esc(par.title)}</button></div>`;
  b += `<div class="fld"><span class="lb">録音</span><div class="audio" id="daudio">${t.audioId ? '<span class="k">読み込み中…</span>' : `<button type="button" class="rec" data-a="drec"><span class="dot"></span><span>録音</span></button>`}</div></div>`;
  if (!isChild) b += `<div class="sec"><span>子タスク</span><span>${ks.filter(k => k.completedAt).length}/${ks.length}</span></div>
  ${ks.map(k => row(k, td, { child: true })).join('')}
  <div class="subin"><input type="text" id="subadd" data-pid="${t.id}" placeholder="＋ 子タスクを追加" enterkeyhint="done"><button type="button" class="lnk" id="subbtn" data-a="subadd" hidden>追加</button></div>
  ${ks.length ? `<p class="k" style="margin:8px 0 0">何日かに分けてやるなら、プロジェクトにすると子タスクごとに「いつ」を決められます。</p><div class="btns" style="padding-bottom:0"><button type="button" class="btn" data-a="toproject">プロジェクトに変える</button></div>` : ''}`;
  b += `<div class="btns"><button type="button" class="btn${t.completedAt ? '' : ' pri'}" data-a="check" data-id="${t.id}">${t.completedAt ? '未完了に戻す' : '完了にする'}</button>${t.repeat && !t.completedAt && !isChild ? '<button type="button" class="btn" data-a="skiptask">この回をスキップ</button>' : ''}<button type="button" class="btn dan" data-a="deltask">${t.repeat && !isChild ? '繰り返しごと削除' : '削除'}</button></div>`;
  return { sub: (isChild ? '子タスク · ' : '') + WHERE_JP[w], title: t.title || '（無題）', small: true, body: b, after: v => { v.querySelectorAll('textarea').forEach(autosize); loadAudio(t); } };
}

/* settings (gear) */
function vSettings(td) {
  const ls = [...S.labels.values()].filter(live).sort(byOrder);
  const ps = [...S.projects.values()].filter(p => live(p) && !p.completedAt).sort(byOrder);
  const le = S.meta.lastExport ? new Date(S.meta.lastExport) : null;
  const pCount = p => tops().filter(t => t.projectId === p.id && active(t)).length;
  const b = `<div class="sec"><span>ラベル</span><span>${ls.length}</span></div>
  ${ls.map(l => `<button type="button" class="nrow" data-a="editlabel" data-id="${l.id}"><span class="nm">${labelTag(l)}</span><span class="nv">${tops().filter(t => active(t) && labelOf(t)?.id === l.id).length} ›</span></button>`).join('')}
  <div class="btns"><button type="button" class="btn" data-a="newlabel">＋ ラベル</button></div>
  <div class="sec"><span>プロジェクト</span><span>${ps.length}</span></div>
  ${ps.map(p => `<button type="button" class="nrow" data-a="proj" data-id="${p.id}"><span class="nm">${esc(p.title)}</span><span class="nv">${badge(p.deadline, p.leadDays ?? S.meta.defaultLead, td)}${pCount(p)} ›</span></button>`).join('')}
  <div class="btns"><button type="button" class="btn" data-a="newproj">＋ プロジェクト</button></div>
  <div class="sec"><span>Monthly Log</span><span></span></div>
  <p class="k" style="margin:12px 0 0">1か月分の記録・習慣・タスクを1枚で振り返るシートです。iPad・Mac の横向きで見る前提です。</p>
  <div class="btns"><button type="button" class="btn" data-a="mlog">Monthly Log を開く</button></div>
  ${vSync()}
  <div class="sec"><span>バックアップ</span><span></span></div>
  <p class="k" style="margin:12px 0 0">最後の書き出し：${le ? `${le.getFullYear()}/${le.getMonth() + 1}/${le.getDate()}` : 'まだありません'}。${SY.session ? '' : 'データはこの端末の中だけにあります。'}</p>
  <div class="fld"><span class="lb">バックアップのお知らせ（その日を過ぎて開いたときに表示）</span><div class="dline">
  <select class="sel" data-a="bkplan">${Object.entries(BK_PLANS).map(([k, l]) => `<option value="${k}"${S.meta.backupPlan === k ? ' selected' : ''}>${l}</option>`).join('')}</select>
  <label class="k" style="display:flex;align-items:center;gap:8px;min-height:44px"><input type="checkbox" data-a="bkaudio"${S.meta.backupAudio ? ' checked' : ''} style="width:20px;height:20px;accent-color:var(--ac)">録音も含める</label></div></div>
  <div class="btns" style="padding-bottom:0"><button type="button" class="btn" data-a="bktest">いますぐお知らせを表示して試す</button></div>
  <div class="btns"><button type="button" class="btn" data-a="export">書き出し</button><button type="button" class="btn" data-a="exportfull">録音も含めて書き出し</button><button type="button" class="btn" data-a="import">読み込み</button></div>
  <div class="sec"><span>表示</span><span></span></div>
  <div class="fld"><span class="lb">準備期間の初期値（締切の何日前から印を付けるか）</span>
  <select class="sel" data-a="deflead">${LEADS.map(([n, l]) => `<option value="${n}"${S.meta.defaultLead === n ? ' selected' : ''}>${l}</option>`).join('')}${LEADS.some(l => l[0] === S.meta.defaultLead) ? '' : `<option selected value="${S.meta.defaultLead}">${S.meta.defaultLead}日前</option>`}<option value="custom">日数を指定…</option></select></div>
  ${hasHomeBar() ? `<div class="fld"><span class="lb">フッターの位置</span><label style="display:flex;align-items:center;gap:10px;min-height:44px"><input type="checkbox" data-a="flush"${S.meta.footerFlush ? ' checked' : ''} style="width:20px;height:20px;accent-color:var(--ac)">画面の下端に寄せる（ホームバーに重ねる）</label></div>` : ''}
  <p class="k" style="margin:8px 0 0;font-size:12px">${screenInfo()}</p>
  <div class="dline" style="padding-top:16px"><span class="k">GTD v${VERSION}</span><button type="button" class="btn" data-a="update">最新版を確認</button></div>`;
  return { sub: 'ラベル・プロジェクト・同期・バックアップ', title: '設定', body: b, after: v => pendingCount().then(n => { const e = v.querySelector('#sbpend'); if (e) e.textContent = n ? `未送信 ${n}件` : '未送信なし'; }) };
}
// our own grid (the iOS colour popup can't be dragged in home-screen apps and its tabs can't be changed)
const GRID_HUES = [195, 212, 232, 262, 290, 330, 0, 18, 32, 46, 62, 110];
function colorGrid(sel) {
  const rows = [Array.from({ length: 12 }, (_, i) => hslToHex(0, 0, .15 + i * .07))];
  for (const l of [.25, .35, .45, .55, .65, .75, .85]) rows.push(GRID_HUES.map(h => hslToHex(h, .8, l)));
  return `<div class="cgrid" role="grid" aria-label="色のグリッド">${rows.flat().map(c => `<button type="button" data-a="lcolor" data-v="${c}" style="background:${c}"${c === (sel || '').toLowerCase() ? ' class="on"' : ''} aria-label="${c}"></button>`).join('')}</div>`;
}
function vLabel(id) {
  const l = S.labels.get(id); if (!live(l)) return null;
  const warn = nearRose(l.color);
  const b = `<div class="fld"><span class="lb">名前</span><input class="dnotes" data-lf="title" value="${esc(l.title)}" style="min-height:44px"></div>
  <div class="fld"><span class="lb">色</span><div class="chips">${PRESETS.map(c => `<button type="button" class="sw${c.toLowerCase() === (l.color || '').toLowerCase() ? ' on' : ''}" data-a="lcolor" data-v="${c}" style="background:${c}" aria-label="${c}"></button>`).join('')}
<button type="button" class="sw cp" data-a="gridtoggle" aria-label="グリッドから選ぶ" aria-expanded="${S.meta.gridOpen ? 'true' : 'false'}">＋</button></div>
    ${S.meta.gridOpen ? colorGrid(l.color) : ''}
    <p class="k" style="margin:14px 0 4px">自由に選ぶ（つまみを左右に動かす）</p>
    ${(() => { const [h, sa] = hexToHsl(l.color || '#7aa7f0'); return `
    <label class="rng"><span class="k">色</span><input type="range" min="0" max="359" step="1" value="${Math.round(h)}" data-a="lhue" class="hue"></label>
    <label class="rng"><span class="k">鮮やかさ</span><input type="range" min="10" max="70" step="1" value="${Math.round(Math.min(sa, .7) * 100)}" data-a="lsat" class="sat" style="--h:${Math.round(h)}"></label>`; })()}
    <p class="k" style="margin:12px 0 4px">表示の見本（暗い背景でも読めるよう、明るさを自動で調整します）</p>
    <div class="row" style="border-top:1px solid var(--ln)"><span class="cb"><i></i></span><div><div class="tt">タスクの例</div><div class="mt">${labelTag(l)}</div></div><span></span></div>
    ${warn ? '<p class="k" style="color:var(--ac);margin-top:8px">この色は期限の印（ローズ）と見分けにくいかもしれません。</p>' : ''}</div>
  <div class="btns"><button type="button" class="btn" data-a="lup">上へ</button><button type="button" class="btn" data-a="ldown">下へ</button><button type="button" class="btn dan" data-a="dellabel">削除</button></div>`;
  return { sub: 'ラベル', title: l.title || 'ラベル', small: true, body: b };
}
function autosize(el) { if (!el) return; el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; }

/* ---------- actions ---------- */
let undoFn = null, toastTimer;
function toast(msg, undo, label = '元に戻す') {
  $('#toastt').textContent = msg; $('#toastu').hidden = !undo; $('#toastu').textContent = label; undoFn = undo || null;
  $('#toast').classList.add('on'); clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#toast').classList.remove('on'); undoFn = null; }, undo ? 5000 : 2200);
}
$('#toastu').addEventListener('click', () => { const f = undoFn; undoFn = null; $('#toast').classList.remove('on'); f && f(); });

async function toggleDone(id, rowEl) {
  const t = S.tasks.get(id); if (!t) return;
  if (t.completedAt) { t.completedAt = null; if (t.repeat) { unspawn(t); t.reopened = true; } await saveTask(t); render(); return; }
  const ok = openKids(t.id);
  let alsoKids = [];
  if (ok.length) {
    if (!confirm(`未完了の子タスクが${ok.length}件あります。子タスクもすべて完了にしますか？`)) return;
    alsoKids = ok;
  }
  const ts = now();
  [t, ...alsoKids].forEach(x => { x.completedAt = ts; saveTask(x); });
  const nx = t.repeat && !t.parentId ? spawnNext(t) : null;
  if (rowEl) { rowEl.querySelector('.cb')?.classList.add('on'); rowEl.querySelector('.tt')?.classList.add('dn'); rowEl.classList.add('gone'); }
  const inDetail = cur().v === 'task' && cur().id === id;
  if (inDetail) render(); else setTimeout(render, 900);
  toast(nx ? `完了にしました。次は ${mdw(nx.when)}` : '完了にしました', () => { [t, ...alsoKids].forEach(x => { x.completedAt = null; saveTask(x); }); if (nx) unspawn(t); saveTask(t); render(); });
}
function skipTask(id) {
  const t = S.tasks.get(id); const n = spawnNext(t); const d = now(); const all = [t, ...kids(id)];
  t.skipped = true; all.forEach(x => { x.deletedAt = d; saveTask(x); }); back();
  toast(`この回をスキップしました。次は ${mdw(n.when)}`, () => { t.skipped = false; all.forEach(x => { x.deletedAt = null; saveTask(x); }); unspawn(t); saveTask(t); render(); });
}
function delTask(id) {
  const t = S.tasks.get(id); const ts = now(); const all = [t, ...kids(id)];
  all.forEach(x => { x.deletedAt = ts; saveTask(x); });
  back();
  toast('削除しました', () => { all.forEach(x => { x.deletedAt = null; saveTask(x); }); render(); });
}
function askLead(c) {
  const v = prompt('締切の何日前から印を付けますか？（日数）', c || '');
  if (v === null) return undefined; const n = parseInt(v, 10);
  return n > 0 && n < 1000 ? n : undefined;
}
function askName(title, val = '') { const v = prompt(title, val); return v && v.trim() ? v.trim() : null; }
function createLabel() {
  const n = askName('新しいラベルの名前（例：仕事、家、健康）'); if (!n) return null;
  const used = new Set([...S.labels.values()].filter(live).map(l => l.color));
  const l = { id: uid(), title: n, color: PRESETS.find(c => !used.has(c)) || PRESETS[S.labels.size % PRESETS.length], order: Date.now(), createdAt: now(), updatedAt: now(), deletedAt: null };
  saveLabel(l); return l;
}
function createProject() {
  const n = askName('新しいプロジェクトの名前'); if (!n) return null;
  const p = newProject({ title: n }); saveProject(p); return p;
}
function promoteToProject(t) { // 子タスクを持つタスク → プロジェクト。子はプロジェクトのタスクになり、いつは未定（Inbox）
  if (!confirm(`「${t.title}」をプロジェクトにします。子タスク${kids(t.id).length}件はプロジェクトのタスクになり、Inbox で「いつ」を決められるようになります。`)) return;
  const p = newProject({ title: t.title, notes: t.notes, deadline: t.deadline, leadDays: t.leadDays, labelId: t.labelId });
  saveProject(p);
  const ksIds = kids(t.id).map(k => k.id);
  kids(t.id).forEach(k => { k.parentId = null; k.projectId = p.id; k.list = 'inbox'; k.when = null; k.deadline = null; saveTask(k); });
  t.deletedAt = now(); saveTask(t);
  nav.stack[nav.stack.length - 1] = { v: 'project', id: p.id }; render('r');
  toast('プロジェクトにしました', () => {
    ksIds.forEach(i => { const k = S.tasks.get(i); k.parentId = t.id; k.projectId = null; saveTask(k); });
    t.deletedAt = null; saveTask(t); p.deletedAt = now(); saveProject(p);
    if (cur().v === 'project' && cur().id === p.id) { nav.stack[nav.stack.length - 1] = { v: 'task', id: t.id }; render('l'); } else render();
  });
}

document.addEventListener('click', async e => {
  if (!e.target.closest('[data-a]')) { const r = e.target.closest('.row[data-id]'); if (r && !e.target.closest('input,select,textarea,label')) { go('task', r.dataset.id); return; } }
  const el = e.target.closest('[data-a]'); if (!el || el.tagName === 'SELECT' || el.tagName === 'INPUT' || el.tagName === 'LABEL') return;
  const a = el.dataset.a, id = el.dataset.id, c = cur();
  if (el.closest('.mt') && a === 'proj') e.stopPropagation();
  switch (a) {
    case 'back': back(); break;
    case 'dlopen': DL.open = true; DL.back = 0; render(); break;
    case 'dlclose': document.activeElement?.blur(); DL.open = false; DL.back = 0; render(); break;
    case 'dlday': DL.back = +el.dataset.v; render(); break;
    case 'dlmood': { const v = +el.dataset.v; dlSet(d => { d.mood = d.mood === v ? null : v; }); break; }
    case 'dlsleep': { const v = +el.dataset.v; dlSet(d => { d.sleep = d.sleep == null ? 7 : Math.max(0, Math.min(16, d.sleep + v * .5)); }); break; }
    case 'dlsleepclr': dlSet(d => { d.sleep = null; }); break;
    case 'datepick': openDatePick(el.dataset.k, el.dataset.v); break;
    case 'rowdel': { const r = el.closest('.row'); closeSwipe(); delTask(r.dataset.id); render(); break; }
    case 'settings': go('settings'); break;
    case 'mlog': mlOpen(); break;
    case 'subadd': if (flushSub()) { render(); setTimeout(() => $('#subadd')?.focus(), 0); } break;
    case 'open': go('task', id); break;
    case 'check': toggleDone(id, el.closest('.row')); break;
    case 'fold': e.stopPropagation(); S.meta.collapsed[id] = !S.meta.collapsed[id]; saveMeta(); render(); break;
    case 'anyfold': S.meta.anyOpen = !S.meta.anyOpen; saveMeta(); render(); break;
    case 'filter': S.meta.filter = el.dataset.k ? { kind: el.dataset.k, id } : null; saveMeta(); render(); break;
    case 'proj': go('project', id); break;
    case 'pick': go('pick', id); break;
    case 'pickgo': { const ids = [...document.querySelectorAll('.pick input:checked')].map(x => x.value); if (!ids.length) { toast('タスクを選んでください'); break; }
      ids.forEach(i => { const t = S.tasks.get(i); t.projectId = id; saveTask(t); }); back(); toast(`${ids.length}件をプロジェクトに追加しました`); break; }
    case 'newproj': { const p = createProject(); if (p) go('project', p.id); break; }
    case 'newlabel': { const l = createLabel(); if (l) go('label', l.id); break; }
    case 'editlabel': go('label', id); break;
    case 'gridtoggle': S.meta.gridOpen = !S.meta.gridOpen; saveMeta(); render(); break;
    case 'lcolor': { const l = S.labels.get(c.id); l.color = el.dataset.v; await saveLabel(l); render(); break; }
    case 'lup': case 'ldown': {
      const ls = [...S.labels.values()].filter(live).sort(byOrder); const i = ls.findIndex(x => x.id === c.id); const j = a === 'lup' ? i - 1 : i + 1;
      if (j < 0 || j >= ls.length) break; const o = ls[i].order; ls[i].order = ls[j].order; ls[j].order = o === ls[j].order ? o + (a === 'lup' ? -1 : 1) : o;
      await saveLabel(ls[i]); await saveLabel(ls[j]); toast(a === 'lup' ? '上へ移動しました' : '下へ移動しました'); break; }
    case 'dellabel': { const l = S.labels.get(c.id); if (!confirm(`ラベル「${l.title}」を削除しますか？付いていたタスクからはラベルが外れます（タスクは消えません）。`)) break;
      l.deletedAt = now(); await saveLabel(l);
      for (const t of S.tasks.values()) if (t.labelId === l.id) { t.labelId = null; saveTask(t); }
      for (const p of S.projects.values()) if (p.labelId === l.id) { p.labelId = null; saveProject(p); }
      if (S.meta.filter?.id === l.id) { S.meta.filter = null; saveMeta(); }
      back(); break; }
    case 'renproj': { const p = S.projects.get(c.id); const n = askName('プロジェクト名', p.title); if (n) { p.title = n; await saveProject(p); render(); } break; }
    case 'doneproj': { const p = S.projects.get(c.id); const open = tops().filter(t => t.projectId === p.id && active(t));
      if (open.length && !confirm(`未完了のタスクが${open.length}件あります。すべて完了にしてプロジェクトを終えますか？`)) break;
      const ts = now(); const all = open.flatMap(t => [t, ...openKids(t.id)]); all.forEach(t => { t.completedAt = ts; saveTask(t); }); p.completedAt = ts; await saveProject(p);
      if (S.meta.filter?.id === p.id) { S.meta.filter = null; saveMeta(); }
      back(); toast('プロジェクトを完了しました', () => { all.forEach(t => { t.completedAt = null; saveTask(t); }); p.completedAt = null; saveProject(p); render(); }); break; }
    case 'reopenproj': { const p = S.projects.get(id); p.completedAt = null; await saveProject(p); render(); toast('プロジェクトを再開しました'); break; }
    case 'delproj': { const p = S.projects.get(c.id); const ts = tops().filter(t => t.projectId === p.id);
      if (!confirm(`プロジェクト「${p.title}」を削除しますか？（中のタスク${ts.length}件は残ります）`)) break;
      const d = now(); p.deletedAt = d; await saveProject(p); ts.forEach(t => { t.projectId = null; saveTask(t); });
      if (S.meta.filter?.id === p.id) { S.meta.filter = null; saveMeta(); }
      back(); toast('削除しました', () => { p.deletedAt = null; saveProject(p); ts.forEach(t => { t.projectId = p.id; saveTask(t); }); render(); }); break; }
    case 'addto': openSheet({ projectId: id }, S.projects.get(id).title + ' に追加（Inbox へ）'); break;
    case 'pdeadlineclr': { const p = S.projects.get(c.id); p.deadline = null; await saveProject(p); render(); break; }
    case 'sched': { const t = S.tasks.get(c.id); const v = el.dataset.v;
      if (v === 'today') t.when = today(); // list stays: clearing the date later returns it where it was
      if (v === 'anytime') { t.when = null; t.list = 'anytime'; }
      if (v === 'someday') { t.when = null; t.list = 'someday'; }
      if (v === 'inbox') { t.when = null; t.list = 'inbox'; }
      const prevRep = t.repeat; let ph = null;
      if (t.repeat && v !== 'today') { t.repeat = null; ph = clearHabit(t); }
      await saveTask(t); render();
      const msg = { today: '今日に入れました', anytime: '「いつでも」に入れました（今日の下段）', someday: '「いつか」に入れました', inbox: 'Inbox に戻しました' }[v];
      if (prevRep && !t.repeat) toast(msg + '・繰り返しを外しました', () => { t.repeat = prevRep; Object.assign(t, ph); fixRepeatWhen(t); saveTask(t); render(); });
      else toast(msg); break; }
    case 'whenclr': { const t = S.tasks.get(c.id); const pw = t.when, pr = t.repeat; t.when = null; t.repeat = null; const ph = pr ? clearHabit(t) : null; await saveTask(t); render();
      if (pr) toast('日付と繰り返しを外しました', () => { t.when = pw; t.repeat = pr; Object.assign(t, ph); saveTask(t); render(); }); break; }
    case 'tdeadlineclr': { const t = S.tasks.get(c.id); t.deadline = null; await saveTask(t); render(); break; }
    case 'deltask': delTask(c.id); break;
    case 'skiptask': skipTask(c.id); break;
    case 'toproject': promoteToProject(S.tasks.get(c.id)); break;
    case 'repday': { const t = S.tasks.get(c.id); const v = +el.dataset.v; const ds = t.repeat.days;
      if (ds.includes(v)) { if (ds.length > 1) ds.splice(ds.indexOf(v), 1); } else ds.push(v);
      fixRepeatWhen(t); await saveTask(t); render(); break; }
    case 'drec': startDetailRec(c.id); break;
    case 'export': exportData(false); break;
    case 'exportfull': exportData(true); break;
    case 'bktest': checkBackup(true); break;
    case 'import': $('#importfile').click(); break;
    case 'update': checkUpdate(); break;
    case 'sblogin': syncLogin(); break;
    case 'sbsync': sync(true); break;
    case 'sblogout': syncLogout(); break;
  }
});
document.addEventListener('change', async e => {
  const el = e.target; const a = el.dataset.a; if (!a) return; const c = cur();
  if (a === 'tlead' || a === 'plead') {
    const x = a[0] === 't' ? S.tasks.get(c.id) : S.projects.get(c.id);
    if (el.value === 'custom') { const n = askLead(x.leadDays); if (n !== undefined) x.leadDays = n; }
    else x.leadDays = el.value === '' ? null : +el.value;
    await (a[0] === 't' ? saveTask(x) : saveProject(x)); render();
  }
  if (a === 'tproj') { const t = S.tasks.get(c.id); let v = el.value; if (v === '__new') { const p = createProject(); v = p ? p.id : t.projectId; } t.projectId = v || null; await saveTask(t); render(); }
  if (a === 'tlabel' || a === 'plabel') { const x = a === 'tlabel' ? S.tasks.get(c.id) : S.projects.get(c.id); let v = el.value; if (v === '__new') { const l = createLabel(); v = l ? l.id : x.labelId; } x.labelId = v || null; await (a === 'tlabel' ? saveTask(x) : saveProject(x)); render(); }
  if (a === 'lhue' || a === 'lsat') { await saveLabel(S.labels.get(c.id)); render(); }
  if (a === 'lcolorpick') { const l = S.labels.get(c.id); l.color = el.value; await saveLabel(l); render(); }
  if (a === 'rep' || a === 'repdom') {
    const t = S.tasks.get(c.id); const base = t.when || today(); const d = parseD(base);
    if (a === 'repdom') t.repeat.dom = el.value === 'last' ? 'last' : +el.value;
    else if (!el.value) { t.repeat = null; clearHabit(t); }
    else t.repeat = { type: el.value, days: [d.getDay()], dom: d.getDate(), md: base.slice(5) };
    if (t.repeat) fixRepeatWhen(t);
    await saveTask(t); render(); if (t.repeat) toast(`次の回：${mdw(t.when)}`);
  }
  if (a === 'habit') { const t = S.tasks.get(c.id); t.habit = el.checked; if (!t.habit) t.short = ''; await saveTask(t); render(); toast(t.habit ? 'Monthly Log に習慣として出します' : '習慣から外しました'); }
  if (a === 'hshort') { const t = S.tasks.get(c.id); t.short = el.value.trim(); await saveTask(t); }
  if (a === 'dlmemo') { const d = dayRec(dlId()); d.memo = el.value.trim(); clearTimeout(typeTimer); await saveDay(d); }
  if (a === 'flush') { S.meta.footerFlush = el.checked; await saveMeta(); applyLayout(); }
  if (a === 'bkplan') { S.meta.backupPlan = el.value; S.meta.backupSnooze = null; await saveMeta(); checkBackup(); }
  if (a === 'bkaudio') { S.meta.backupAudio = el.checked; await saveMeta(); }
  if (a === 'sbauto') { SY.on = el.checked; await saveSync(); if (SY.on) sync(); render(); }
  if (a === 'deflead') { if (el.value === 'custom') { const n = askLead(S.meta.defaultLead); if (n !== undefined) S.meta.defaultLead = n; } else S.meta.defaultLead = +el.value; await saveMeta(); render(); }
});
async function setDate(a, v) {
  const c = cur();
  if (a === 'when') { const t = S.tasks.get(c.id); t.when = v || null; await saveTask(t); render(); if (t.when) toast(t.when > today() ? `予定（${mdw(t.when)}）に入れました` : '今日に入れました'); }
  if (a === 'tdeadline' || a === 'pdeadline') { const x = a[0] === 't' ? S.tasks.get(c.id) : S.projects.get(c.id); x.deadline = v || null; await (a[0] === 't' ? saveTask(x) : saveProject(x)); render(); }
}
/* ---------- own date picker: tap a day to select, ✓ to set (the iOS one closes on the first tap) ---------- */
const DP = { k: null, sel: null, ym: null };
function openDatePick(k, v) {
  DP.k = k; DP.sel = v || null; const b = parseD(v || today()); DP.ym = [b.getFullYear(), b.getMonth()];
  let w = $('#dp'); if (!w) { w = document.createElement('div'); w.id = 'dp'; w.className = 'dp'; document.body.appendChild(w); }
  drawDatePick(); w.hidden = false;
}
function drawDatePick() {
  const [y, m] = DP.ym, td = today(), first = new Date(y, m, 1), n = new Date(y, m + 1, 0).getDate();
  let cells = '';
  for (let i = 0; i < first.getDay(); i++) cells += '<span></span>';
  for (let d = 1; d <= n; d++) { const s = dstr(new Date(y, m, d)), wd = (first.getDay() + d - 1) % 7;
    cells += `<button type="button" class="dd${s === DP.sel ? ' on' : ''}${s === td ? ' td' : ''}${wd === 0 ? ' sun' : ''}" data-dp="day" data-v="${s}">${d}</button>`; }
  $('#dp').innerHTML = `<div class="dpbg" data-dp="cancel"></div><div class="dpbox" role="dialog" aria-label="日付を選ぶ">
    <div class="dph"><button type="button" class="dpn" data-dp="prev" aria-label="前の月">‹</button><span>${y}年${m + 1}月</span><button type="button" class="dpn" data-dp="next" aria-label="次の月">›</button></div>
    <div class="dpw">${WD.map(w => `<span>${w}</span>`).join('')}</div><div class="dpg">${cells}</div>
    <div class="dpf"><span class="k">${DP.sel ? mdw(DP.sel) : '日付を選んでください'}</span><button type="button" class="lnk" data-dp="today">今日</button><button type="button" class="btn" data-dp="cancel">キャンセル</button><button type="button" class="btn pri dpok" data-dp="ok" aria-label="決定"${DP.sel ? '' : ' disabled'}>✓</button></div></div>`;
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-dp]'); if (!b) return; e.stopPropagation();
  const a = b.dataset.dp;
  if (a === 'prev' || a === 'next') { let [y, m] = DP.ym; m += a === 'prev' ? -1 : 1; if (m < 0) { m = 11; y--; } if (m > 11) { m = 0; y++; } DP.ym = [y, m]; drawDatePick(); }
  if (a === 'day') { DP.sel = b.dataset.v; drawDatePick(); }
  if (a === 'today') { DP.sel = today(); const d = new Date(); DP.ym = [d.getFullYear(), d.getMonth()]; drawDatePick(); }
  if (a === 'cancel') $('#dp').hidden = true;
  if (a === 'ok' && DP.sel) { $('#dp').hidden = true; setDate(DP.k, DP.sel); }
}, true);
let typeTimer;
document.addEventListener('input', e => {
  const el = e.target;
  if (el.id === 'subadd') $('#subbtn').hidden = !el.value.trim();
  if (el.dataset.tf) { autosize(el); const t = S.tasks.get(cur().id); t[el.dataset.tf] = el.value; if (el.dataset.tf === 'title') $('#hdr .h1').textContent = el.value || '（無題）'; clearTimeout(typeTimer); typeTimer = setTimeout(() => saveTask(t), 300); }
  if (el.dataset.pf) { autosize(el); const p = S.projects.get(cur().id); p.notes = el.value; clearTimeout(typeTimer); typeTimer = setTimeout(() => saveProject(p), 300); }
  if (el.dataset.a === 'lhue' || el.dataset.a === 'lsat') {
    const l = S.labels.get(cur().id); const h = +$('[data-a="lhue"]').value, sa = +$('[data-a="lsat"]').value / 100;
    l.color = hslToHex(h, sa, .62); $('[data-a="lsat"]').style.setProperty('--h', h);
    document.querySelectorAll('.lab i').forEach(i => i.style.background = showColor(l.color));
    document.querySelectorAll('.sw.on').forEach(x => x.classList.remove('on'));
    clearTimeout(typeTimer); typeTimer = setTimeout(() => saveLabel(l), 300);
  }
  if (el.dataset.a === 'hshort') { const t = S.tasks.get(cur().id); t.short = el.value.trim(); clearTimeout(typeTimer); typeTimer = setTimeout(() => saveTask(t), 300); }
  if (el.dataset.a === 'dlmemo') { const d = dayRec(dlId()); d.memo = el.value; clearTimeout(typeTimer); typeTimer = setTimeout(() => saveDay(d), 400); }
  if (el.dataset.lf) { const l = S.labels.get(cur().id); l.title = el.value; $('#hdr .h1').textContent = el.value || 'ラベル'; clearTimeout(typeTimer); typeTimer = setTimeout(() => saveLabel(l), 300); }
});
document.addEventListener('keydown', e => {
  if ((e.target.dataset?.tf === 'title' || e.target.dataset?.lf || e.target.dataset?.a === 'hshort' || e.target.dataset?.a === 'dlmemo') && e.key === 'Enter' && !ime(e)) { e.preventDefault(); e.target.blur(); }
  if (e.target.id === 'subadd' && e.key === 'Enter' && !ime(e)) {
    e.preventDefault(); if (flushSub()) { render(); setTimeout(() => $('#subadd')?.focus(), 0); }
  }
});

/* ---------- audio ---------- */
const audioURLs = new Map();
async function loadAudio(t) {
  const box = $('#daudio'); if (!box || !t.audioId) return;
  const a = await getOne('audio', t.audioId);
  if (!a) { box.innerHTML = '<span class="k">録音が見つかりません</span>'; return; }
  let u = audioURLs.get(a.id); if (!u) { u = URL.createObjectURL(a.blob); audioURLs.set(a.id, u); }
  box.innerHTML = `<audio controls preload="metadata" src="${u}"></audio><span class="k">${fmtDur(a.duration)}</span><button type="button" class="btn dan" id="delaudio">録音を削除</button>`;
  $('#delaudio').onclick = async () => { if (!confirm('録音を削除しますか？')) return; t.audioId = null; await saveTask(t); render(); };
}
const fmtDur = s => s ? `${Math.floor(s / 60)}:${pad(Math.floor(s % 60))}` : '';
const MAX_REC = 300;
class Recorder {
  constructor(onTick, onStop) { this.onTick = onTick; this.onStop = onStop; }
  async start() {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { alert('この端末では録音を使えません。'); return false; }
    try { this.stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (e) { alert('マイクを使えませんでした。iPhone の「設定」→「Safari」→「マイク」（またはこのアプリ）でマイクを許可してください。文字の入力はこのまま続けられます。'); return false; }
    const type = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(t => MediaRecorder.isTypeSupported?.(t));
    this.mr = new MediaRecorder(this.stream, type ? { mimeType: type } : undefined);
    this.chunks = []; this.mr.ondataavailable = e => e.data.size && this.chunks.push(e.data);
    this.mr.onstop = () => { this.stream.getTracks().forEach(t => t.stop()); clearInterval(this.iv);
      const blob = new Blob(this.chunks, { type: this.mr.mimeType || type || 'audio/mp4' });
      this.onStop({ blob, duration: (Date.now() - this.t0) / 1000 }); };
    this.t0 = Date.now(); this.mr.start(1000);
    this.iv = setInterval(() => { const s = (Date.now() - this.t0) / 1000; this.onTick(s); if (s >= MAX_REC) this.stop(); }, 250);
    return true;
  }
  stop() { if (this.mr && this.mr.state !== 'inactive') this.mr.stop(); }
  get on() { return this.mr && this.mr.state === 'recording'; }
}
async function storeAudio(clip) { const id = uid(); await put('audio', { id, blob: clip.blob, type: clip.blob.type, duration: clip.duration, createdAt: now(), updatedAt: now(), deletedAt: null }); return id; }
let detailRec = null;
async function startDetailRec(taskId) {
  const box = $('#daudio');
  if (detailRec?.on) { detailRec.stop(); return; }
  detailRec = new Recorder(s => { const b = box.querySelector('[data-a="drec"] span:last-child'); if (b) b.textContent = '停止 ' + fmtDur(s); },
    async clip => { const t = S.tasks.get(taskId); t.audioId = await storeAudio(clip); await saveTask(t); detailRec = null; if (cur().id === taskId) render(); });
  if (await detailRec.start()) box.querySelector('[data-a="drec"]').classList.add('on'); else detailRec = null;
}

/* ---------- capture sheet ---------- */
let sheetCtx = {}, sheetRec = null, sheetClip = null, sheetCount = 0;
const DRAFT = 'gtd-draft';
let afterRec = null; // run once the recorder has finished writing the clip
function openSheet(ctx = {}, label = 'Inbox に追加', mode = 'text') {
  const f = S.meta.filter; // a task added while filtering gets the filter's label/project, so it stays visible
  if (f && !ctx.projectId && !ctx.labelId) ctx = { ...ctx, ...(f.kind === 'label' ? { labelId: f.id } : { projectId: f.id }) };
  if (f && f.kind === 'project' && label === 'Inbox に追加') label = `Inbox に追加（${S.projects.get(f.id)?.title || ''}）`;
  sheetCtx = ctx; sheetCount = 0; const l = $('#sdest'); clearTimeout(l._t); l.textContent = label; l.dataset.base = label; l.style.color = '';
  const inbox = !ctx.projectId || (f && f.kind === 'project'); // the draft belongs to Inbox capture
  const d = inbox ? JSON.parse(localStorage.getItem(DRAFT) || '{}') : {};
  $('#stitle').value = d.title || ''; $('#snotes').value = d.notes || ''; autosize($('#snotes'));
  resetRecUI(); sheetClip = null; $('#sclip').hidden = true; sheetLabels();
  $('#sheetwrap').hidden = false; $('#sheet').style.transform = '';
  if (mode === 'voice') sheetToggleRec(); else $('#stitle').focus();
  fitSheet();
}
function sheetLabels() { // optional label at capture time
  const ls = [...S.labels.values()].filter(live).sort(byOrder), box = $('#slabels');
  box.hidden = !ls.length;
  box.innerHTML = ls.map(l => `<button type="button" class="fc${sheetCtx.labelId === l.id ? ' on' : ''}" data-sl="${l.id}"><i style="background:${showColor(l.color)}"></i>${esc(l.title)}</button>`).join('');
}
$('#slabels').addEventListener('pointerdown', e => e.preventDefault()); // keep the keyboard up
$('#slabels').addEventListener('click', e => { const b = e.target.closest('[data-sl]'); if (!b) return; sheetCtx = { ...sheetCtx, labelId: sheetCtx.labelId === b.dataset.sl ? null : b.dataset.sl }; sheetLabels(); });
function resetRecUI() { $('#srec').classList.remove('on'); $('#srect').textContent = '録音'; }
function closeSheet() {
  sttHint(false);
  if (sheetRec?.on) { afterRec = finishClose; sheetRec.stop(); $('#sheetwrap').hidden = true; return; }
  finishClose();
}
function finishClose() {
  if (!sheetCtx.projectId) localStorage.setItem(DRAFT, JSON.stringify({ title: $('#stitle').value, notes: $('#snotes').value }));
  if (sheetClip) saveFromSheet(true); // don't lose a recording: save it as a task
  document.activeElement?.blur(); $('#sheetwrap').hidden = true;
}
async function saveFromSheet(closing) {
  let title = $('#stitle').value.trim(); const notes = $('#snotes').value.trim();
  if (!title && !notes && !sheetClip) return false;
  const clip = sheetClip; sheetClip = null; $('#sclip').hidden = true; $('#stitle').value = ''; $('#snotes').value = ''; autosize($('#snotes'));
  if (!sheetCtx.projectId) localStorage.removeItem(DRAFT);
  let audioId = null;
  if (clip) { audioId = await storeAudio(clip); if (!title) { const d = new Date(); title = `音声メモ ${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; } }
  if (!title) title = notes.split('\n')[0].slice(0, 40);
  await saveTask(newTask({ title, notes: title === notes ? '' : notes, audioId, ...sheetCtx, order: Date.now() }));
  render();
  if (closing) toast('録音を保存しました');
  else { const l = $('#sdest'), base = l.dataset.base || l.textContent; l.dataset.base = base; sheetCount++; l.textContent = `追加しました（${sheetCount}件）`; l.style.color = 'var(--ac)';
    clearTimeout(l._t); l._t = setTimeout(() => { l.textContent = base; l.style.color = ''; }, 1500); }
  return true;
}
async function sheetToggleRec() {
  if (sheetRec?.on) { sheetRec.stop(); return; }
  sheetRec = new Recorder(s => { $('#srect').textContent = '停止 ' + fmtDur(s); },
    clip => { sheetClip = clip; sheetRec = null; resetRecUI();
      $('#sclip').innerHTML = `● ${fmtDur(clip.duration)} <button type="button" class="x" id="sclipx" aria-label="録音を消す">×</button>`; $('#sclip').hidden = false;
      $('#sclipx').onclick = () => { sheetClip = null; $('#sclip').hidden = true; };
      const f = afterRec; afterRec = null; f && f(); });
  if (await sheetRec.start()) { $('#srec').classList.add('on'); $('#srect').textContent = '停止 0:00'; } else sheetRec = null;
}
$('#sheet').addEventListener('submit', e => {
  e.preventDefault();
  $('#stitle').focus(); // synchronously, inside the tap, so iOS keeps the keyboard up
  if (sheetRec?.on) { afterRec = () => saveFromSheet(); sheetRec.stop(); return; }
  saveFromSheet();
});
// keep focus in the title field when tapping 保存 / 録音
['#ssave', '#srec'].forEach(sel => { $(sel).addEventListener('pointerdown', e => e.preventDefault()); $(sel).addEventListener('mousedown', e => e.preventDefault()); });
$('#stitle').addEventListener('keydown', e => { if (e.key === 'Enter' && !ime(e)) { e.preventDefault(); $('#sheet').requestSubmit(); } });
$('#snotes').addEventListener('input', e => autosize(e.target));
$('#srec').addEventListener('click', sheetToggleRec);
/* ---------- 話して入力: guide to the keyboard's own mic ----------
   iOS home-screen apps get words from the Web Speech recogniser only once per launch and web code can't reset it,
   while the keyboard's dictation key works every time, offline-capable and free. So this button opens the title
   field (keyboard up) and points at that key. */
let sttHintTimer = null;
function sttHint(on) {
  const h = $('#ssttHint'); h.hidden = !on; $('#sstt').classList.toggle('on', on);
  clearTimeout(sttHintTimer); if (on) sttHintTimer = setTimeout(() => sttHint(false), 10000);
}
$('#sstt').addEventListener('pointerdown', e => e.preventDefault()); // keep the keyboard up
$('#sstt').addEventListener('mousedown', e => e.preventDefault());
$('#sstt').addEventListener('click', () => {
  if (sheetRec?.on) { toast('録音中は使えません'); return; }
  const el = $('#stitle'); el.focus(); const n = el.value.length; try { el.setSelectionRange(n, n); } catch {}
  sttHint($('#ssttHint').hidden);
});
$('#stitle').addEventListener('input', () => { if (!$('#ssttHint').hidden) sttHint(false); });
$('#sclose').addEventListener('click', closeSheet);
$('#sheetbg').addEventListener('click', closeSheet);
{ // swipe down to close
  let y0 = null; const g = $('#grip'), sh = $('#sheet');
  const start = e => { y0 = e.touches ? e.touches[0].clientY : e.clientY; sh.style.transition = 'none'; };
  const move = e => { if (y0 === null) return; const dy = Math.max(0, (e.touches ? e.touches[0].clientY : e.clientY) - y0); sh.style.transform = `translateY(${dy}px)`; };
  const end = e => { if (y0 === null) return; const dy = (e.changedTouches ? e.changedTouches[0].clientY : e.clientY) - y0; y0 = null; sh.style.transition = ''; if (dy > 60) closeSheet(); else sh.style.transform = ''; };
  [g, $('.shead')].forEach(el => { el.addEventListener('touchstart', start, { passive: true }); el.addEventListener('touchmove', move, { passive: true }); el.addEventListener('touchend', end); });
}
function fitSheet() { // keep sheet above the iOS keyboard
  const vv = window.visualViewport; if (!vv) return;
  const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
  $('#sheet').style.bottom = kb + 'px'; $('#sheet').style.paddingBottom = kb > 0 ? '12px' : '';
  // while typing the title the keyboard's own ✓ key saves, so hide 保存 then (it comes back in メモ or with the keyboard closed)
  // (iOS home-screen apps may shrink the whole page for the keyboard, so don't rely on kb: on touch screens the
  //  title having focus means the keyboard is up, and its ✓ / 閉じる bar takes the focus away)
  $('#sheet').classList.toggle('kbtitle', document.activeElement === $('#stitle') && (kb > 100 || matchMedia('(pointer: coarse)').matches));
}
$('#sheet').addEventListener('focusin', () => setTimeout(fitSheet, 0));
$('#sheet').addEventListener('focusout', () => setTimeout(fitSheet, 0));
window.visualViewport?.addEventListener('resize', fitSheet);
window.addEventListener('resize', () => { if (cur().v === 'settings') render(); });
window.visualViewport?.addEventListener('scroll', fitSheet);

/* ---------- list gestures: swipe left = delete button, long-press + drag = reorder ---------- */
const DELW = 80; let swOpen = null, gst = null, eatClick = false;
function setSwipe(r, x) { r.style.setProperty('--sx', x + 'px'); r.style.setProperty('--sw', -x + 'px'); r.classList.toggle('swp', x < 0); }
function closeSwipe() { if (swOpen) { swOpen.classList.add('snap'); setSwipe(swOpen, 0); swOpen = null; } }
document.addEventListener('click', e => { if (eatClick) { eatClick = false; e.stopPropagation(); e.preventDefault(); return; }
  if (swOpen && !e.target.closest('.rdel')) { closeSwipe(); e.stopPropagation(); e.preventDefault(); } }, true);
document.addEventListener('touchstart', e => {
  const r = e.target.closest('#view .row[data-id]'); if (!r || e.touches.length > 1 || e.target.closest('.rdel')) { gst = null; return; }
  const p = e.touches[0];
  gst = { r, x0: p.clientX, y0: p.clientY, mode: null, base: swOpen === r ? -DELW : 0, timer: null };
  if (swOpen && swOpen !== r) closeSwipe();
  if (r.dataset.g) gst.timer = setTimeout(() => startDrag(p.clientY), 380);
}, { passive: true });
document.addEventListener('touchmove', e => {
  if (!gst) return; const p = e.touches[0], dx = p.clientX - gst.x0, dy = p.clientY - gst.y0;
  if (!gst.mode) {
    if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) { gst.mode = 'swipe'; clearTimeout(gst.timer); gst.r.classList.remove('snap'); }
    else if (Math.abs(dy) > 10) { gst.mode = 'scroll'; clearTimeout(gst.timer); }
  }
  if (gst.mode === 'swipe') { e.preventDefault(); setSwipe(gst.r, Math.max(-DELW, Math.min(0, gst.base + dx))); }
  if (gst.mode === 'drag') { e.preventDefault(); moveDrag(p.clientY); }
}, { passive: false });
function endGesture() {
  if (!gst) return; clearTimeout(gst.timer); const g = gst; gst = null;
  if (g.mode === 'swipe') { eatClick = true; setTimeout(() => eatClick = false, 60);
    const x = parseFloat(g.r.style.getPropertyValue('--sx')) || 0; g.r.classList.add('snap');
    if (x < -DELW / 2) { setSwipe(g.r, -DELW); swOpen = g.r; } else { setSwipe(g.r, 0); if (swOpen === g.r) swOpen = null; } }
  if (g.mode === 'drag') { eatClick = true; setTimeout(() => eatClick = false, 60); endDrag(); }
}
document.addEventListener('touchend', endGesture); document.addEventListener('touchcancel', endGesture);
let drag = null;
function startDrag(y) {
  if (!gst || gst.mode) return; gst.mode = 'drag'; closeSwipe();
  const r = gst.r, v = $('#view'); v.classList.add('dragging');
  const rect = r.getBoundingClientRect();
  drag = { r, v, g: r.dataset.g, grab: y - rect.top, scrollT: null };
  r.classList.add('drag'); navigator.vibrate?.(10); moveDrag(y);
}
function moveDrag(y) {
  if (!drag) return; drag.y = y;
  const { r, v, g } = drag, sib = [...v.querySelectorAll(`.row[data-g="${g}"]`)].filter(x => x !== r);
  r.style.transform = ''; const nat = r.getBoundingClientRect().top;
  for (const s of sib) { const b = s.getBoundingClientRect(), mid = b.top + b.height / 2;
    if (y - drag.grab + r.offsetHeight / 2 < mid && b.top < nat) { s.before(r); break; }
    if (y - drag.grab + r.offsetHeight / 2 > mid && b.top > nat) { s.after(r); } }
  const top = r.getBoundingClientRect().top; r.style.transform = `translateY(${y - drag.grab - top}px)`;
  // scroll the list when the finger nears its edges
  const vb = v.getBoundingClientRect(), edge = y < vb.top + 60 ? -1 : y > vb.bottom - 60 ? 1 : 0;
  clearInterval(drag.scrollT); if (edge) drag.scrollT = setInterval(() => { v.scrollTop += edge * 8; moveDrag(drag.y); }, 30);
}
async function endDrag() {
  if (!drag) return; const { r, v, g } = drag; clearInterval(drag.scrollT); drag = null;
  r.classList.remove('drag'); r.style.transform = ''; v.classList.remove('dragging');
  const ids = [...v.querySelectorAll(`.row[data-g="${g}"]`)].map(x => x.dataset.id), ts = ids.map(id => S.tasks.get(id)).filter(Boolean);
  const desc = r.dataset.dir === 'desc', vals = ts.map(t => t.order ?? 0).sort((a, b) => desc ? b - a : a - b);
  for (let i = 1; i < vals.length; i++) if (desc ? vals[i] >= vals[i - 1] : vals[i] <= vals[i - 1]) vals[i] = vals[i - 1] + (desc ? -1 : 1); // keep them distinct
  await Promise.all(ts.map((t, i) => { if (t.order === vals[i]) return null; t.order = vals[i]; return saveTask(t); }));
  render();
}

/* ---------- FAB: tap = text, long-press + slide = choose ---------- */
{
  const fab = $('#fab'), wrap = $('#fabwrap'); let timer = null, opened = false, sel = null, start = null;
  const opts = [...wrap.querySelectorAll('.fo')];
  const pick = (x, y) => { let best = null, bd = 80; opts.forEach(o => { const r = o.querySelector('i').getBoundingClientRect(); const d = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2)); if (d < bd) { bd = d; best = o; } }); return best; };
  const close = () => { opened = false; wrap.classList.remove('open'); opts.forEach(o => o.classList.remove('hi')); sel = null; };
  const pt = e => e.changedTouches ? e.changedTouches[0] : e;
  const down = e => { e.preventDefault(); const p = pt(e); start = [p.clientX, p.clientY];
    timer = setTimeout(() => { opened = true; wrap.classList.add('open'); }, 380); };
  const move = e => { if (!opened) return; e.preventDefault(); const p = pt(e); const s = pick(p.clientX, p.clientY); if (s !== sel) { opts.forEach(o => o.classList.toggle('hi', o === s)); sel = s; } };
  // open the sheet synchronously inside touchend/mouseup so iOS shows the keyboard and allows the mic
  const up = e => {
    clearTimeout(timer); if (!start) return; start = null; e.preventDefault();
    if (!opened) { openSheet(); return; }
    const s = sel; close();
    if (s) openSheet({}, 'Inbox に追加', s.dataset.o === 'voice' ? 'voice' : 'text');
  };
  fab.addEventListener('touchstart', down, { passive: false });
  fab.addEventListener('touchmove', move, { passive: false });
  fab.addEventListener('touchend', up, { passive: false });
  fab.addEventListener('touchcancel', () => { clearTimeout(timer); start = null; close(); });
  fab.addEventListener('mousedown', down);
  window.addEventListener('mousemove', e => start && move(e));
  window.addEventListener('mouseup', e => start && up(e));
  fab.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSheet(); } });
  opts.forEach(o => o.addEventListener('click', () => { close(); openSheet({}, 'Inbox に追加', o.dataset.o === 'voice' ? 'voice' : 'text'); }));
  $('#scrim').addEventListener('click', close);
  fab.addEventListener('contextmenu', e => e.preventDefault());
}

/* ---------- tabs: tap + swipe on footer ---------- */
{
  const bar = $('#tabs'); let x0 = null, y0 = null, swiped = false;
  bar.addEventListener('click', e => { if (swiped) { swiped = false; return; } const b = e.target.closest('[data-tab]'); if (b) setTab(b.dataset.tab); });
  bar.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; swiped = false; }, { passive: true });
  bar.addEventListener('touchend', e => {
    if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0; x0 = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      swiped = true; setTimeout(() => swiped = false, 400);
      const i = TABS.indexOf(nav.tab) + (dx < 0 ? 1 : -1);
      if (i >= 0 && i < TABS.length) setTab(TABS[i], dx < 0 ? 'r' : 'l');
    }
  });
}

/* ---------- backup ---------- */
const b64 = blob => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
async function exportData(withAudio) {
  const data = { app: 'gtd', format: 1, version: VERSION, exportedAt: now(),
    tasks: [...S.tasks.values()], projects: [...S.projects.values()], labels: [...S.labels.values()], days: [...S.days.values()], months: [...S.months.values()], settings: S.meta, audio: [] };
  if (withAudio) for (const a of await getAll('audio')) data.audio.push({ ...a, blob: undefined, dataURL: await b64(a.blob) });
  const d = new Date(); const name = `gtd-backup-${dstr(d)}${withAudio ? '-full' : ''}.json`;
  const file = new File([JSON.stringify(data)], name, { type: 'application/json' });
  await deliver(file, name);
}
async function deliver(file, name, retried) {
  let ok = false;
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); ok = true; }
    catch (e) {
      if (e.name === 'AbortError') return;
      // preparing the audio took too long and iOS dropped the tap: ask for one more tap
      if (e.name === 'NotAllowedError' && !retried) { toast('書き出しの準備ができました', () => deliver(file, name, true), '保存する'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('#toast').classList.remove('on'), 15000); return; }
    }
  }
  if (!ok) { const u = URL.createObjectURL(file); const a = document.createElement('a'); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 5000); }
  S.meta.lastExport = now(); await saveMeta(); render(); checkBackup(); toast('書き出しました');
}
$('#importfile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  let data; try { data = JSON.parse(await f.text()); } catch { alert('ファイルを読めませんでした。'); return; }
  if (data.app !== 'gtd' || !Array.isArray(data.tasks)) { alert('このアプリのバックアップではないようです。'); return; }
  const n = data.tasks.filter(t => !t.deletedAt).length;
  if (!confirm(`${new Date(data.exportedAt).toLocaleString('ja-JP')} のバックアップ（タスク${n}件）を読み込みます。今のデータはすべて置き換わります。よろしいですか？`)) return;
  const keepAudio = !data.audio?.length;
  const stores = ['tasks', 'projects', 'areas', 'labels', 'meta', 'days', 'months', ...(keepAudio ? [] : ['audio'])];
  const audio = [];
  for (const a of data.audio || []) { const blob = await (await fetch(a.dataURL)).blob(); const { dataURL, ...rest } = a; audio.push({ ...rest, blob }); }
  await new Promise((res, rej) => {
    const t = db.transaction(stores, 'readwrite');
    stores.forEach(s => t.objectStore(s).clear());
    data.tasks.forEach(x => t.objectStore('tasks').put(x)); (data.projects || []).forEach(x => t.objectStore('projects').put(x));
    (data.areas || []).forEach(x => t.objectStore('areas').put(x)); (data.labels || []).forEach(x => t.objectStore('labels').put(x));
    (data.days || []).forEach(x => t.objectStore('days').put(x)); (data.months || []).forEach(x => t.objectStore('months').put(x));
    t.objectStore('meta').put({ ...S.meta, ...(data.settings || {}), schema: data.labels ? 2 : 1, filter: null, id: 'settings' });
    audio.forEach(x => t.objectStore('audio').put(x));
    t.oncomplete = res; t.onerror = () => rej(t.error);
  });
  await loadAll(); await migrate(); await saveSync(); await queueAll(); kick(); nav.stack = []; render(); toast('読み込みました' + (keepAudio ? '（録音は今のものを残しました）' : ''));
});

/* ---------- backup reminder (no notifications: shown when the app is opened after the due day) ---------- */
const BK_PLANS = { none: 'お知らせしない', weekSun: '毎週日曜', month1: '毎月1日', monthEnd: '毎月末' };
function lastDue(plan, td) { // most recent due day on or before today
  const d = parseD(td);
  if (plan === 'weekSun') { d.setDate(d.getDate() - d.getDay()); return dstr(d); }
  if (plan === 'month1') return td.slice(0, 8) + '01';
  if (plan === 'monthEnd') { const e = new Date(d.getFullYear(), d.getMonth() + 1, 0); if (dstr(e) === td) return td; return dstr(new Date(d.getFullYear(), d.getMonth(), 0)); }
  return null;
}
function backupDue() {
  const td = today(), due = lastDue(S.meta.backupPlan, td);
  if (!due || (S.meta.since && S.meta.since > due)) return null;
  if (S.meta.lastExport && dstr(new Date(S.meta.lastExport)) >= due) return null;
  if (S.meta.backupSnooze && S.meta.backupSnooze >= td) return null;
  return due;
}
function checkBackup(test) {
  const due = test ? (lastDue(S.meta.backupPlan === 'none' ? 'monthEnd' : S.meta.backupPlan, today())) : backupDue(); const bar = $('#bkbar');
  if (!due) { bar.classList.remove('on'); return; }
  $('#bkt').textContent = `バックアップの時期です（${BK_PLANS[S.meta.backupPlan].replace('毎', '')} ${md(due)}）`;
  bar.classList.add('on');
}
$('#bksave').addEventListener('click', () => { $('#bkbar').classList.remove('on'); exportData(S.meta.backupAudio); });
$('#bklater').addEventListener('click', async () => { S.meta.backupSnooze = today(); await saveMeta(); $('#bkbar').classList.remove('on'); toast('明日またお知らせします'); });

/* ---------- layout ---------- */
function safeBottom() { const p = document.createElement('div'); p.style.cssText = 'position:fixed;bottom:0;height:env(safe-area-inset-bottom,0px);visibility:hidden'; document.body.appendChild(p); const h = p.offsetHeight; p.remove(); return h; }
function hasHomeBar() { return safeBottom() > 0; }
function lvh() { const p = document.createElement('div'); p.style.cssText = 'position:fixed;top:0;height:100lvh;visibility:hidden'; document.body.appendChild(p); const h = p.offsetHeight; p.remove(); return h; }
function screenInfo() { // shown in settings so a gap under the footer can be measured on the device
  const a = $('#app').getBoundingClientRect(), t = $('#tabs').getBoundingClientRect();
  return `画面 ${screen.width}×${screen.height} / 表示 ${innerWidth}×${innerHeight} / 下の安全領域 ${safeBottom()} / フッター ${Math.round(t.top)}–${Math.round(t.bottom)} / 全体 ${Math.round(a.bottom)} / lvh ${lvh()}`;
}
function applyLayout() { document.documentElement.classList.toggle('flush', !!S.meta.footerFlush); }

/* ---------- updates ---------- */
let updating = false;
async function checkUpdate() {
  if (updating) return;
  updating = true;
  try {
    let latest;
    // sw.js names the version on the server; ?check makes our own service worker leave the request alone (its cache would answer with the old version)
    try { const r = await fetch('sw.js?check=' + Date.now(), { cache: 'no-store' }); if (r.ok) latest = ((await r.text()).match(/const CACHE = 'gtd-v([^']+)'/) || [])[1]; } catch {}
    if (!latest) { toast('最新版を確認できませんでした。通信状態を確かめてください'); return; }
    if (latest === VERSION) { toast(`最新版です（v${VERSION}）`); return; }
    toast(`v${latest} に更新しています…`);
    if (await installUpdate()) location.reload();
    else toast('更新できませんでした。少し待ってからもう一度お試しください');
  } finally { updating = false; }
}
// true once the new version is stored on the device and in charge; the old one stays usable if the download fails
async function installUpdate() {
  const reg = await navigator.serviceWorker?.getRegistration();
  if (!reg) return true;
  try { await reg.update(); } catch { return false; }
  const w = reg.installing || reg.waiting;
  if (!w) return true; // already in charge, only this screen is old
  return new Promise(done => {
    const look = () => { if (w.state === 'activated') done(true); else if (w.state === 'redundant') done(false); };
    w.addEventListener('statechange', look); look();
    setTimeout(() => done(false), 30000);
  });
}
// a new version took over in the background: reload once so the screen uses it
if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
  let reloaded = false;
  const busy = () => !$('#sheetwrap').hidden || document.activeElement?.matches('input,textarea');
  const go = () => { if (!reloaded) { reloaded = true; location.reload(); } };
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!busy()) go(); else document.addEventListener('visibilitychange', () => document.hidden && go()); });
}

/* ---------- sync (Supabase) ----------
   One table "records" holds every shared record as JSON (store + id + data). Local first: the app always reads and writes
   IndexedDB; changes wait in 'outbox' and are sent when sync runs. Newer updatedAt wins (the server also refuses older ones).
   Deleting is only ever setting deletedAt, so a delete travels like any other change.
   The Monthly Log stores (days, months) ride in the same table (v0.6.0).
   iOS can't tell Wi-Fi from mobile data, so automatic sync is a switch the user turns off when on mobile data. */
const SB_URL = 'https://nfpwyektekljdwnhrvsh.supabase.co';
const SB_KEY = 'sb_publishable_TniofjgUzZVMlacrs2C28A_imzqrKO7'; // publishable key: meant to be in the app; the table rules keep data to its owner
// kept in the meta store as id 'sync' (not in S.meta, so it never goes into a backup file)
const SY = { id: 'sync', on: true, session: null, cursor: null, last: null, err: null, rev: 0 };
const SYNC_REV = 1; // bump when SYNC_STORES grows: older app versions skipped those rows, so pull everything once again
let syncing = null, syncAgain = false, syncTimer = null;
const saveSync = () => tx('meta', 'readwrite', st => st.put({ ...SY })).catch(e => console.error(e));
const pendingCount = () => db ? tx('outbox', 'readonly', st => st.count()).catch(() => 0) : Promise.resolve(0);
const STORE_MAP = { tasks: () => S.tasks, projects: () => S.projects, labels: () => S.labels, days: () => S.days, months: () => S.months };
const isBusy = () => !$('#sheetwrap').hidden || !!document.activeElement?.matches('input,textarea');

// a local change was saved: send it a moment later (changes made close together go in one request)
function kick() {
  if (!SY.on || !SY.session) return;
  if (syncing) { syncAgain = true; return; }
  clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(), 2500);
}
// every shared record goes into the outbox (first login on a device, after reading a backup)
function queueAll() {
  return new Promise((res, rej) => {
    const t = db.transaction('outbox', 'readwrite'); const st = t.objectStore('outbox');
    for (const s of SYNC_STORES) for (const v of STORE_MAP[s]().values()) st.put(qEntry(s, v));
    t.oncomplete = res; t.onerror = () => rej(t.error);
  });
}

async function sbAuth(grant, body) {
  const r = await fetch(`${SB_URL}/auth/v1/token?grant_type=${grant}`, { method: 'POST', headers: { apikey: SB_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error_description || j.msg || j.message || 'HTTP ' + r.status), { status: r.status, code: j.error_code || j.error });
  return { access: j.access_token, refresh: j.refresh_token, exp: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600), uid: j.user.id, email: j.user.email };
}
async function token() {
  const s = SY.session; if (!s) throw Object.assign(new Error('ログインしていません'), { code: 'nologin' });
  if (s.exp - 60 > Date.now() / 1000) return s.access;
  try { SY.session = await sbAuth('refresh_token', { refresh_token: s.refresh }); }
  catch (e) { if (e.status >= 400 && e.status < 500) { SY.session = null; SY.err = 'ログインが切れました。もう一度ログインしてください'; await saveSync(); } throw e; }
  await saveSync(); return SY.session.access;
}
async function rest(path, opts = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...opts, headers: { apikey: SB_KEY, Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j.message || 'HTTP ' + r.status), { status: r.status }); }
  return r;
}

async function push() {
  const q = await getAll('outbox'); let n = 0;
  for (let i = 0; i < q.length; i += 200) {
    const part = q.slice(i, i + 200), rows = [];
    for (const o of part) {
      const v = await getOne(o.store, o.rid);
      if (v) rows.push({ user_id: SY.session.uid, store: o.store, id: String(o.rid), data: v, updated_at: v.updatedAt || now(), deleted_at: v.deletedAt || null });
    }
    if (rows.length) await rest('records?on_conflict=user_id,store,id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows) });
    // take a note out only if the record wasn't changed again while it was being sent
    await new Promise((res, rej) => {
      const t = db.transaction('outbox', 'readwrite'); const st = t.objectStore('outbox');
      part.forEach(o => { const g = st.get(o.id); g.onsuccess = () => { if (g.result && g.result.at === o.at) st.delete(o.id); }; });
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
    n += rows.length;
  }
  return n;
}
async function pull() {
  let changed = 0, after = SY.cursor, first = true;
  for (;;) {
    // look back 2 minutes on the first page, in case a slow save on another device landed just before the last cursor
    const from = after && first ? new Date(Date.parse(after) - 120000).toISOString() : after;
    const r = await rest(`records?select=store,id,data,updated_at,server_at&order=server_at.asc&limit=500${from ? '&server_at=gt.' + encodeURIComponent(from) : ''}`);
    const rows = await r.json(); first = false;
    const apply = rows.filter(x => SYNC_STORES.includes(x.store)).filter(x => {
      const l = STORE_MAP[x.store]().get(x.id);
      return !l || !l.updatedAt || Date.parse(x.updated_at) > Date.parse(l.updatedAt);
    });
    if (apply.length) await new Promise((res, rej) => {
      const t = db.transaction(SYNC_STORES, 'readwrite');
      apply.forEach(x => { t.objectStore(x.store).put(x.data); STORE_MAP[x.store]().set(x.id, x.data); });
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
    changed += apply.length;
    if (rows.length) { after = rows[rows.length - 1].server_at; SY.cursor = after; }
    if (rows.length < 500) break;
  }
  return changed;
}
const syncMsg = e => e.code === 'nologin' ? e.message : e instanceof TypeError ? 'ネットにつながっていません' : e.status === 401 || e.status === 403 ? '権限がありません（ログインし直してください）' : e.message;
function sync(manual) {
  if (syncing) { syncAgain = true; return syncing; }
  if (!SY.session) { if (manual) toast('ログインしていません'); return Promise.resolve(); }
  clearTimeout(syncTimer); syncAgain = false;
  syncing = (async () => {
    let got = 0;
    try {
      got = await pull(); got += dedupeRepeats(); await push();
      SY.last = now(); SY.err = null; await saveSync();
      if (manual) toast(got ? `同期しました（${got}件を受け取りました）` : '同期しました');
    } catch (e) {
      console.error(e); SY.err = syncMsg(e); await saveSync();
      if (manual) toast('同期できませんでした：' + SY.err);
    } finally {
      syncing = null;
      if (got || cur().v === 'settings') renderWhenFree();
      if (syncAgain) kick();
    }
  })();
  return syncing;
}
// don't redraw under the user's fingers while they are typing
function renderWhenFree() { if (isBusy()) setTimeout(renderWhenFree, 1500); else render(); }

async function syncLogin() {
  const email = $('#sbemail').value.trim(), password = $('#sbpass').value;
  if (!email || !password) { toast('メールアドレスとパスワードを入れてください'); return; }
  document.activeElement?.blur();
  try { SY.session = await sbAuth('password', { email, password }); }
  catch (e) { toast(e instanceof TypeError ? 'ネットにつながっていません' : e.status === 400 ? 'メールアドレスかパスワードが違います' : 'ログインできませんでした：' + e.message); return; }
  SY.on = true; SY.cursor = null; SY.err = null; await saveSync();
  await queueAll(); // this device's data goes up once; then everything on the server comes down
  render(); await sync(true);
}
async function syncLogout() {
  if (!confirm('ログアウトしますか？ この端末のデータはそのまま残ります。')) return;
  const s = SY.session; SY.session = null; SY.err = null; await saveSync(); render();
  if (s) fetch(`${SB_URL}/auth/v1/logout`, { method: 'POST', headers: { apikey: SB_KEY, Authorization: 'Bearer ' + s.access } }).catch(() => {});
}
function vSync() {
  const box = 'style="width:20px;height:20px;accent-color:var(--ac)"';
  if (!SY.session) return `<div class="sec"><span>同期</span><span></span></div>
  <p class="k" style="margin:12px 0 0">iPhone・iPad・Mac で同じデータを使うには、Supabase で作ったアカウントでログインします。</p>
  ${SY.err ? `<p class="k" style="margin:8px 0 0;color:var(--ac)">${esc(SY.err)}</p>` : ''}
  <div class="fld"><span class="lb">メールアドレス</span><input id="sbemail" class="tin" type="email" inputmode="email" autocomplete="username" autocapitalize="off" spellcheck="false"></div>
  <div class="fld"><span class="lb">パスワード</span><input id="sbpass" class="tin" type="password" autocomplete="current-password"></div>
  <div class="btns"><button type="button" class="btn pri" data-a="sblogin">ログイン</button></div>`;
  const l = SY.last ? new Date(SY.last) : null;
  return `<div class="sec"><span>同期</span><span></span></div>
  <p class="k" style="margin:12px 0 0">ログイン中：${esc(SY.session.email || '')}</p>
  <div class="fld"><label style="display:flex;align-items:center;gap:10px;min-height:44px"><input type="checkbox" data-a="sbauto"${SY.on ? ' checked' : ''} ${box}>自動で同期する</label>
  <span class="k" style="display:block;font-size:13px">モバイル通信のときはオフにしてください。オフの間も変更はこの端末に保存され、オンに戻すか「今すぐ同期」を押すと送られます。</span></div>
  <p class="k" style="margin:12px 0 0">最後の同期：${l ? `${l.getMonth() + 1}/${l.getDate()} ${pad(l.getHours())}:${pad(l.getMinutes())}` : 'まだありません'} ・ <span id="sbpend"></span></p>
  ${SY.err ? `<p class="k" style="margin:8px 0 0;color:var(--ac)">${esc(SY.err)}</p>` : ''}
  <div class="btns"><button type="button" class="btn" data-a="sbsync">今すぐ同期</button><button type="button" class="btn" data-a="sblogout">ログアウト</button></div>`;
}

/* ---------- boot ---------- */
/* ---------- Monthly Log (iPad・Mac): one sheet per month, worked out from tasks + days + months ---------- */
// Japanese holidays; substitute holidays and the day between two holidays are worked out below. Add a year once a year.
const HOL_BASE = {
  2025: ['01-01', '01-13', '02-11', '02-23', '03-20', '04-29', '05-03', '05-04', '05-05', '07-21', '08-11', '09-15', '09-23', '10-13', '11-03', '11-23'],
  2026: ['01-01', '01-12', '02-11', '02-23', '03-20', '04-29', '05-03', '05-04', '05-05', '07-20', '08-11', '09-21', '09-23', '10-12', '11-03', '11-23'],
  2027: ['01-01', '01-11', '02-11', '02-23', '03-21', '04-29', '05-03', '05-04', '05-05', '07-19', '08-11', '09-20', '09-23', '10-11', '11-03', '11-23'],
  2028: ['01-01', '01-10', '02-11', '02-23', '03-20', '04-29', '05-03', '05-04', '05-05', '07-17', '08-11', '09-18', '09-22', '10-09', '11-03', '11-23']
};
const holCache = {};
function holidays(y) {
  if (holCache[y]) return holCache[y];
  const set = new Set((HOL_BASE[y] || []).map(s => `${y}-${s}`));
  for (const s of [...set].sort()) if (parseD(s).getDay() === 0) { let n = addDays(s, 1); while (set.has(n)) n = addDays(n, 1); set.add(n); }
  for (const s of [...set]) { const m = addDays(s, 1); if (!set.has(m) && set.has(addDays(s, 2)) && parseD(m).getDay() !== 0) set.add(m); }
  return (holCache[y] = set);
}
const ML = { W: 1440, open: false, ym: null, adding: false, edit: null, all: false };
const MON = ['Jan.', 'Feb.', 'Mar.', 'Apr.', 'May', 'Jun.', 'Jul.', 'Aug.', 'Sep.', 'Oct.', 'Nov.', 'Dec.'];
const ymAdd = (ym, n) => { const [y, m] = ym.split('-').map(Number); const d = new Date(y, m - 1 + n, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const ymDiff = (a, b) => { const [ay, am] = a.split('-').map(Number), [by, bm] = b.split('-').map(Number); return (by - ay) * 12 + bm - am; }; // b − a in months
const dimOf = ym => { const [y, m] = ym.split('-').map(Number); return new Date(y, m, 0).getDate(); };
const ldate = iso => iso ? dstr(new Date(iso)) : null; // ISO time → local YYYY-MM-DD
const r1 = v => Math.round(v * 10) / 10;
const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const signed = v => { const x = r1(v); return (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x).toFixed(1); };
const ROSE = '#FF6E83', SLEEP_C = '#7AA7F0';
function monthRec(ym) {
  let m = S.months.get(ym);
  if (!m) { m = { id: ym, notes: [], createdAt: now(), updatedAt: null, deletedAt: null }; S.months.set(ym, m); }
  if (!Array.isArray(m.notes)) m.notes = [];
  return m;
}
function saveMonth(m) { m.updatedAt = now(); S.months.set(m.id, m); return put('months', m); }

// habit columns: each recurring series (first occurrence + those with repeatOf) whose latest occurrence is marked 習慣
function mlHabits(days, lim) {
  const groups = new Map();
  for (const t of S.tasks.values()) {
    if (t.parentId || (!t.repeat && !t.repeatOf)) continue;
    const k = t.repeatOf || t.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t);
  }
  const skipped = x => !!x.deletedAt && !x.completedAt && (x.skipped || !!x.spawnedId); // 「この回をスキップ」 → not a planned day
  const out = [];
  for (const ms of groups.values()) {
    ms.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    const lt = ms[ms.length - 1], hl = lt.repeat ? lt : ([...ms].reverse().find(x => x.repeat) || lt); if (!hl.habit) continue; // repeat taken off later: decided by the last one that had it
    let stop = null; // series ended: repeat taken off, or deleted 繰り返しごと
    if (!lt.repeat) stop = addDays(ldate(lt.updatedAt), -1);
    else if (lt.deletedAt && !skipped(lt)) stop = addDays(ldate(lt.deletedAt), -1);
    const skips = new Set(ms.filter(skipped).map(x => x.when).filter(Boolean));
    const done = new Set(ms.filter(x => live(x) && x.repeat && x.completedAt).map(x => ldate(x.completedAt)));
    let prev = null; const rules = ms.map(x => { prev = x.repeat || prev; return [ldate(x.createdAt), prev]; }); // the rule in effect from that day on
    let ri = -1, planned = 0, did = 0;
    const cells = days.map(s => {
      while (ri + 1 < rules.length && rules[ri + 1][0] <= s) ri++;
      const r = ri >= 0 ? rules[ri][1] : null;
      const p = !!(lim && s <= lim && r && (!stop || s <= stop) && repMatch(r, s) && !skips.has(s));
      const d = !!(lim && s <= lim && done.has(s));
      if (p) planned++; if (d) did++;
      return d ? 2 : p ? 1 : 0;
    });
    if (!planned && !did) continue;
    const named = [...ms].reverse().find(x => x.habit) || lt, l = labelOf(named);
    out.push({ name: named.short || autoShort(named.title), title: named.title, c: l ? showColor(l.color) : '#86857F', cells, planned, did,
      pct: planned ? Math.min(1, did / planned) : null, start: ms[0].createdAt || '' });
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

function mlData(ym) {
  const td = today(), dim = dimOf(ym), first = ym + '-01', end = ym + '-' + pad(dim);
  const lim = td < first ? null : end < td ? end : td; // last day that counts (this month: up to today)
  const days = Array.from({ length: dim }, (_, i) => ym + '-' + pad(i + 1));
  const hol = holidays(+ym.slice(0, 4));
  const recs = days.map(s => { const d = S.days.get(s); return live(d) ? d : null; });
  const rows = days.map((s, i) => {
    const w = parseD(s).getDay(), red = w === 0 || hol.has(s), d = recs[i];
    return { s, d: i + 1, wd: WD[w], red, sat: !red && w === 6, memo: d?.memo || '', has: !!(d && (d.mood != null || d.sleep != null || d.memo)) };
  });
  const habits = mlHabits(days, lim);
  const moods = recs.map(d => d && d.mood != null ? d.mood : null), sleeps = recs.map(d => d && d.sleep != null ? d.sleep : null);
  const mAvg = avg(moods.filter(v => v != null)), sAvg = avg(sleeps.filter(v => v != null));
  const inM = iso => { const s = ldate(iso); return s >= first && s <= end; };
  const doneOf = (a, b) => T().filter(t => !t.parentId && !t.repeat && t.completedAt && (s => s >= a && s <= b)(ldate(t.completedAt)));
  const done = doneOf(first, end).sort((a, b) => a.completedAt.localeCompare(b.completedAt));
  const pf = ymAdd(ym, -1); const prevDone = doneOf(pf + '-01', pf + '-' + pad(dimOf(pf))).length;
  const weeks = [0, 0, 0, 0, 0].slice(0, Math.ceil(dim / 7)); done.forEach(t => weeks[Math.floor((+ldate(t.completedAt).slice(8) - 1) / 7)]++);
  // 持ち越し: had a date (予定日 or 期限) in or before this month and was still open at its end; this month = open and already past
  const cut = end >= td ? addDays(td, -1) : end;
  const carry = !lim ? [] : tops().filter(t => !t.repeat && ldate(t.createdAt) <= end && (!t.completedAt || ldate(t.completedAt) > end) && (t.completedAt || t.when || t.deadline))
    .map(t => ({ t, d0: [t.plan0, t.when, t.deadline].filter(Boolean).sort()[0] })).filter(x => x.d0 && x.d0 <= cut)
    .map(x => ({ t: x.t, n: ymDiff(x.d0.slice(0, 7), ym) + 1 })).sort((a, b) => b.n - a.n || (a.t.title || '').localeCompare(b.t.title || ''));
  let plan = 0, did = 0; habits.forEach(h => { plan += h.planned; did += Math.min(h.did, h.planned); });
  const sc = { kokoro: mAvg == null ? null : (mAvg + 2) / 4 * 5, tai: sAvg == null ? null : Math.min(sAvg / 7, 1) * 5,
    gi: plan ? did / plan * 5 : null, task: done.length + carry.length ? done.length / (done.length + carry.length) * 5 : null };
  const both = recs.filter(d => d && d.mood != null && d.sleep != null);
  const lo = both.filter(d => d.sleep < 6), hi = both.filter(d => d.sleep >= 6);
  const hint = lo.length >= 3 && hi.length >= 3 ? { n: lo.length, lo: signed(avg(lo.map(d => d.mood))), hi: signed(avg(hi.map(d => d.mood))) } : null;
  return { ym, dim, lim, td, rows, habits, moods, sleeps, mAvg, sAvg, done, prevDone, weeks, carry, sc, hint,
    logDays: rows.filter(r => r.has).length, span: !lim ? dim : +lim.slice(8), cur: first <= td && td <= end };
}

function mlChart(D, W = 292) {
  const R = 24, PAD = 14, IW = W - PAD * 2, H = 744;
  const mx = m => PAD + (m + 2) / 4 * IW, sx = s => PAD + (Math.max(4, Math.min(9, s)) - 4) / 5 * IW, y = i => i * R + R / 2;
  const lines = (vals, f) => { const segs = []; let c = []; vals.forEach((v, i) => { if (v == null) { if (c.length) segs.push(c); c = []; } else c.push(f(v).toFixed(1) + ',' + y(i)); }); if (c.length) segs.push(c); return segs; };
  const poly = (vals, f, col) => lines(vals, f).map(s => s.length > 1 ? `<polyline points="${s.join(' ')}" fill="none" stroke="${col}" stroke-width="1.5" stroke-linejoin="round"/>` : '').join('');
  let g = '';
  D.rows.forEach((r, i) => { if (r.red || r.sat) g += `<rect x="0" y="${i * R}" width="${W}" height="${R}" fill="#151515"/>`; });
  [-2, -1, 0, 1, 2].forEach(m => { g += `<line x1="${mx(m)}" x2="${mx(m)}" y1="0" y2="${D.dim * R}" stroke="#232323"/>`; });
  if (D.mAvg != null) g += `<line x1="${mx(D.mAvg)}" x2="${mx(D.mAvg)}" y1="0" y2="${D.dim * R}" stroke="#EFEEEA" stroke-dasharray="3 4" opacity=".6"/>`;
  if (D.sAvg != null) g += `<line x1="${sx(D.sAvg)}" x2="${sx(D.sAvg)}" y1="0" y2="${D.dim * R}" stroke="${SLEEP_C}" stroke-dasharray="3 4" opacity=".7"/>`;
  g += poly(D.sleeps, sx, SLEEP_C) + poly(D.moods, mx, '#EFEEEA');
  D.sleeps.forEach((v, i) => { if (v != null) g += `<circle cx="${sx(v).toFixed(1)}" cy="${y(i)}" r="2.5" fill="${SLEEP_C}"/>`; });
  D.moods.forEach((v, i) => { if (v != null) g += `<rect x="${(mx(v) - 2.5).toFixed(1)}" y="${y(i) - 2.5}" width="5" height="5" fill="#EFEEEA"/>`; });
  const head = `<svg width="${W}" height="76" viewBox="0 -12 ${W} 76" aria-hidden="true" class="mlax"><text x="0" y="14" fill="#EFEEEA" font-size="12" font-weight="500">― 気分</text>
    ${[-2, -1, 0, 1, 2].map(m => `<text x="${mx(m)}" y="34" fill="#B0AFAA" font-size="11" text-anchor="middle">${m > 0 ? '+' + m : m < 0 ? '−' + -m : 0}</text>`).join('')}
    <text x="${W}" y="14" fill="${SLEEP_C}" font-size="12" font-weight="500" text-anchor="end">睡眠（h） ―</text>
    ${[4, 5, 6, 7, 8, 9].map(s => `<text x="${sx(s)}" y="54" fill="${SLEEP_C}" font-size="11" text-anchor="middle">${s}</text>`).join('')}</svg>`;
  return { head, body: `<svg width="${W}" height="${H}" role="img" aria-label="日ごとの気分と睡眠時間の折れ線グラフ" class="mlch">${g}</svg>` };
}

function mlDiamond(sc) {
  const cx = 190, cy = 120, RR = 100, v = x => x == null ? 0 : x;
  const pts = (t, r, b, l) => `${cx},${cy - RR * t / 5} ${cx + RR * r / 5},${cy} ${cx},${cy + RR * b / 5} ${cx - RR * l / 5},${cy}`;
  const f = x => x == null ? '—' : r1(x).toFixed(1);
  return `<svg width="380" height="240" viewBox="0 0 380 240" role="img" aria-label="総合評価 心 ${f(sc.kokoro)}、技 ${f(sc.gi)}、体 ${f(sc.tai)}、Task ${f(sc.task)}" class="mldi">
    ${[1, 2, 3, 4, 5].map(k => `<polygon points="${pts(k, k, k, k)}" fill="none" stroke="#2C2C2C"/>`).join('')}
    <line x1="190" y1="20" x2="190" y2="220" stroke="#3A3A3A"/><line x1="90" y1="120" x2="290" y2="120" stroke="#3A3A3A"/>
    <polygon points="${pts(v(sc.kokoro), v(sc.tai), v(sc.task), v(sc.gi))}" fill="rgba(255,110,131,.3)" stroke="${ROSE}" stroke-width="2" stroke-linejoin="round"/>
    <text x="190" y="12" text-anchor="middle">心 <tspan>${f(sc.kokoro)}</tspan></text>
    <text x="300" y="125">体 <tspan>${f(sc.tai)}</tspan></text>
    <text x="80" y="125" text-anchor="end">技 <tspan>${f(sc.gi)}</tspan></text>
    <text x="190" y="238" text-anchor="middle">Task <tspan>${f(sc.task)}</tspan></text></svg>`;
}

function mlHtml(D) {
  const [y, m] = D.ym.split('-').map(Number), nm = +ymAdd(D.ym, 1).slice(5);
  const E = ML.W - 1440, eL = Math.round(E * .5), eC = Math.round(E * .2); // a wider window: the log, chart and right side share the extra width
  const nH = D.habits.length, hw = Math.max(140, nH * 28), lw = 448 - (hw - 140) + eL, cw = 292 + eC; // more than 5 habits: the log column gives up room
  const ch = mlChart(D, cw), mr = monthRec(D.ym);
  const dayRow = r => `<button type="button" class="mlr${r.red || r.sat ? ' we' : ''}" data-m="day" data-d="${r.s}" aria-label="${r.d}日の記録を直す">
    <span class="dn"><b class="${r.red ? 'red' : r.sat ? 'sat' : ''}">${r.d}</b><span class="${r.red ? 'red' : r.sat ? 'sat' : 'k'}">${r.wd}</span></span>
    <span class="lg${r.memo ? '' : ' no'}">${r.memo ? esc(r.memo) : '—'}</span></button>`;
  const mos = D.rows.map((r, i) => `<div class="mmr">${D.habits.map(h => `<span class="c${h.cells[i]}"></span>`).join('')}</div>`).join('');
  const mxw = Math.max(1, ...D.weeks);
  const notes = mr.notes.filter(n => !n.deletedAt);
  return `<div class="mll" style="--lw:${lw}px;--hw:${hw}px;--cw:${cw}px;width:${912 + eL + eC}px">
    <div class="mlh"><div class="mlt"><h1>${MON[m - 1]}</h1><div class="k2">${y} · Monthly Log${D.cur ? '（途中経過）' : ''}</div></div>
      <div class="mlnav"><button type="button" class="mlb tx" data-m="close">閉じる</button><button type="button" class="mlb" data-m="prev" aria-label="前の月">‹</button><button type="button" class="mlb" data-m="next" aria-label="次の月">›</button></div></div>
    <div class="mlch-h"><div class="lc k2"><span style="width:56px">日付</span><span>Daily Log（1行の気づき）</span></div>
      <div class="hc">${D.habits.map(h => `<div title="${esc(h.title)}"><span class="hn">${esc(h.name)}</span><span class="hsq" style="background:${h.c}"></span></div>`).join('') || '<span class="k3 none">習慣は<br>まだありません</span>'}</div>${ch.head}</div>
    <div class="mlbody"><div class="lc">${D.rows.map(dayRow).join('')}</div><div class="hc mos">${mos}</div>${ch.body}</div>
    <div class="mlf"><div class="lc k2">記録した日 <b>${D.logDays}</b> / ${D.span}日</div>
      <div class="hc">${D.habits.map(h => `<span>${h.pct == null ? '—' : Math.round(h.pct * 100)}</span>`).join('')}</div>
      <div class="av"><span>平均 <b>${D.mAvg == null ? '—' : signed(D.mAvg)}</b></span><span>平均 <b class="sl">${D.sAvg == null ? '—' : r1(D.sAvg).toFixed(1)}</b>${D.sAvg == null ? '' : '<i class="sl">h</i>'}</span></div></div>
  </div>
  <div class="mlrt">
    <section><h2 class="h2s">総合評価　心・技・体・Task（5点満点）</h2>${mlDiamond(D.sc)}
      <div class="leg"><span>心＝気分の平均</span><span>体＝睡眠の平均（目標7h）</span><span>技＝習慣の達成率（予定日比）</span><span>Task＝完了 ÷（完了＋持ち越し）</span></div></section>
    <section class="tk"><h2 class="h2s">TASK　${D.cur ? '今月' : m + '月'}やったこと（繰り返し以外）</h2>
      <div class="tkh"><div class="big"><b>${D.done.length}</b><span>件 完了</span><span class="k2">先月 ${D.prevDone}件</span></div>
        <div class="wk" role="img" aria-label="週ごとの完了数 ${D.weeks.join('、')}">${D.weeks.map((n, i) => `<div><span>${n}</span><i style="height:${Math.round(n / mxw * Math.min(42, mxw * 6))}px"></i><span class="k3">${i + 1}週</span></div>`).join('')}</div></div>
      <div class="dl" id="mldone">${D.done.map(t => { const l = labelOf(t); return `<div class="dr"><span class="ck"></span><span class="sq" style="background:${l ? showColor(l.color) : 'transparent'}"></span><span class="tt">${esc(t.title) || '（無題）'}</span><span class="k3">${md(ldate(t.completedAt))}</span></div>`; }).join('') || '<p class="k3" style="margin:4px 0">完了したタスクはまだありません。</p>'}</div>
      <button type="button" class="more" id="mlmore" data-m="all" hidden></button></section>
    <section><h2 class="h2b">&gt; 持ち越し<b>${D.carry.length}</b><span>件</span></h2>
      ${D.carry.slice(0, 4).map(x => `<div class="cr"><span class="gt">&gt;</span><span class="tt">${esc(x.t.title) || '（無題）'}</span><span class="k2">${x.n}回目</span></div>`).join('')}
      ${D.carry.length > 4 ? `<div class="k2" style="line-height:24px">ほか ${D.carry.length - 4}件</div>` : ''}</section>
    <section><h2 class="h2b">↓ ${nm}月は…</h2>
      ${notes.map(n => `<div class="nr"><button type="button" class="nt" data-m="nedit" data-i="${n.id}"><span>${esc(n.text)}</span></button>${n.sentAt ? '<span class="sent">送済み</span>' : `<button type="button" class="mlbtn" data-m="send" data-i="${n.id}">Inboxへ</button>`}</div>`).join('')}
      ${ML.adding ? `<div class="nr"><input type="text" id="mlnew" class="mlin" placeholder="${nm}月にやりたいこと・変えたいこと" enterkeyhint="done" autocomplete="off"><button type="button" class="mlbtn" data-m="addok">追加</button></div>` : ''}
      <div class="hr"><span>${D.hint ? `ヒント：睡眠6h未満の日（${D.hint.n}日）は気分 ${D.hint.lo}、それ以外は ${D.hint.hi}` : ''}</span><button type="button" class="mlbtn gh" data-m="add">＋ 書く</button></div></section>
  </div>${ML.edit ? mlEdit(ML.edit) : ''}${ML.all ? mlAll(D) : ''}`;
}
function mlEdit(id) {
  const d = S.days.get(id) || { mood: null, sleep: null, memo: '' };
  return `<div class="mld" data-m="eclose"><div class="mldb" role="dialog" aria-label="${mdw(id)} の記録">
    <div class="mldh"><b>${mdw(id)}</b><button type="button" class="lnk" data-m="eclose">閉じる</button></div>
    <div class="dlr"><span class="dll">気分</span><div class="mood" role="group" aria-label="気分">${[-2, -1, 0, 1, 2].map(v => `<button type="button" data-m="emood" data-v="${v}" class="${d.mood === v ? 'on' : ''}" aria-pressed="${d.mood === v}">${moodTxt(v)}</button>`).join('')}</div></div>
    <div class="dlr"><span class="dll">睡眠</span><div class="slp"><button type="button" data-m="esleep" data-v="-1" aria-label="30分減らす">−</button><span class="sv${d.sleep == null ? ' k' : ''}">${d.sleep == null ? '—' : d.sleep.toFixed(1) + 'h'}</span><button type="button" data-m="esleep" data-v="1" aria-label="30分増やす">＋</button>${d.sleep != null ? '<button type="button" class="x" data-m="esleepclr" aria-label="睡眠を消す">×</button>' : ''}</div></div>
    <div class="dlr"><span class="dll">気づき</span><input type="text" class="dlm" id="mlmemo" value="${esc(d.memo || '')}" placeholder="1行で" enterkeyhint="done" autocomplete="off"></div></div></div>`;
}
function mlAll(D) {
  return `<div class="mld" data-m="aclose"><div class="mldb wide" role="dialog" aria-label="完了したタスク">
    <div class="mldh"><b>${+D.ym.slice(5)}月に完了したタスク ${D.done.length}件</b><button type="button" class="lnk" data-m="aclose">閉じる</button></div>
    <div class="alist">${D.done.map(t => { const l = labelOf(t); return `<div class="dr"><span class="ck"></span><span class="sq" style="background:${l ? showColor(l.color) : 'transparent'}"></span><span class="tt">${esc(t.title) || '（無題）'}</span><span class="k3">${md(ldate(t.completedAt))}</span></div>`; }).join('')}</div></div></div>`;
}
// the sheet is 1040 tall; on a wide screen (MacBook) it grows sideways to fill the width instead of leaving side margins
function mlSize() {
  let s = Math.min(innerHeight / 1040, 1.5), W = innerWidth / s;
  if (W < 1440) { W = 1440; s = Math.min(innerWidth / 1440, innerHeight / 1040); }
  return { s, W: Math.round(Math.min(W, 2400)) };
}
function mlFit() {
  const w = $('#mlog'); if (!w || w.hidden) return;
  const { s, W } = mlSize(); if (W !== ML.W) return mlRender();
  const st = $('#mls'); st.style.width = W + 'px'; st.style.transform = `scale(${s})`;
  st.style.left = Math.max(0, (innerWidth - W * s) / 2) + 'px'; st.style.top = Math.max(0, (innerHeight - 1040 * s) / 2) + 'px';
}
function mlRender() {
  if (!ML.open) return;
  ML.W = mlSize().W;
  const st = $('#mls'), D = mlData(ML.ym); st.style.width = ML.W + 'px'; st.innerHTML = mlHtml(D);
  // show as many done tasks as fit; the rest go behind 「ほか N件を見る」
  const box = $('#mldone'), rows = [...box.querySelectorAll('.dr')], more = $('#mlmore');
  if (rows.length) {
    let hidden = 0; const lim = () => box.getBoundingClientRect().bottom;
    more.hidden = false; more.textContent = 'ほか 0件を見る';
    for (let i = rows.length - 1; i >= 0 && rows[i].getBoundingClientRect().bottom > lim() + .5; i--) { rows[i].hidden = true; hidden++; }
    if (hidden) more.textContent = `ほか ${hidden}件を見る`; else more.hidden = true;
  }
  mlFit();
}
function mlOpen(ym) {
  ML.open = true; ML.ym = ym || ML.ym || ymAdd(today().slice(0, 7), -1); ML.adding = false; ML.edit = null; ML.all = false;
  $('#mlog').hidden = false; document.body.classList.add('mlon');
  if (location.hash !== '#log') history.replaceState(history.state, '', '#log');
  mlRender(); if (SY.on) sync();
}
function mlClose() {
  ML.open = false; $('#mlog').hidden = true; document.body.classList.remove('mlon');
  history.replaceState(history.state, '', location.pathname + location.search); render();
}
function mlMemoSave() {
  const el = $('#mlmemo'); if (!el || !ML.edit) return;
  const d = dayRec(ML.edit), v = el.value.trim(); if ((d.memo || '') !== v) { d.memo = v; saveDay(d); }
}
function mlAddNote() {
  const el = $('#mlnew'), v = el ? el.value.trim() : '';
  if (v) { const m = monthRec(ML.ym); m.notes.push({ id: uid(), text: v, sentAt: null, taskId: null, createdAt: now() }); saveMonth(m); }
  ML.adding = false; mlRender();
}
$('#mlog').addEventListener('click', e => {
  const el = e.target.closest('[data-m]'); if (!el) return;
  const a = el.dataset.m;
  if ((a === 'eclose' || a === 'aclose') && el.classList.contains('mld') && e.target !== el) return; // tap inside the dialog
  switch (a) {
    case 'close': mlClose(); break;
    case 'prev': ML.ym = ymAdd(ML.ym, -1); ML.adding = false; mlRender(); break;
    case 'next': ML.ym = ymAdd(ML.ym, 1); ML.adding = false; mlRender(); break;
    case 'day': ML.edit = el.dataset.d; mlRender(); break;
    case 'eclose': mlMemoSave(); ML.edit = null; mlRender(); break;
    case 'emood': case 'esleep': case 'esleepclr': {
      mlMemoSave(); const d = dayRec(ML.edit), v = +el.dataset.v;
      if (a === 'emood') d.mood = d.mood === v ? null : v;
      else if (a === 'esleep') d.sleep = d.sleep == null ? 7 : Math.max(0, Math.min(16, d.sleep + v * .5));
      else d.sleep = null;
      saveDay(d); mlRender(); break; }
    case 'all': ML.all = true; mlRender(); break;
    case 'aclose': ML.all = false; mlRender(); break;
    case 'add': ML.adding = true; mlRender(); $('#mlnew')?.focus(); break;
    case 'addok': mlAddNote(); break;
    case 'send': {
      const m = monthRec(ML.ym), n = m.notes.find(x => x.id === el.dataset.i); if (!n || n.sentAt) break;
      const t = newTask({ title: n.text, list: 'inbox' }); saveTask(t);
      n.sentAt = now(); n.taskId = t.id; saveMonth(m); mlRender(); toast('Inbox に入れました'); break; }
    case 'nedit': {
      const m = monthRec(ML.ym), n = m.notes.find(x => x.id === el.dataset.i); if (!n) break;
      const v = prompt('メモを直す（空にすると消します）', n.text); if (v === null) break;
      if (!v.trim()) { if (!confirm('このメモを消しますか？')) break; m.notes = m.notes.filter(x => x !== n); }
      else n.text = v.trim();
      saveMonth(m); mlRender(); break; }
  }
});
$('#mlog').addEventListener('keydown', e => {
  if (e.target.id === 'mlnew' && e.key === 'Enter' && !ime(e)) { e.preventDefault(); mlAddNote(); }
  if (e.target.id === 'mlmemo' && e.key === 'Enter' && !ime(e)) { e.preventDefault(); mlMemoSave(); ML.edit = null; mlRender(); }
});
$('#mlog').addEventListener('change', e => { if (e.target.id === 'mlmemo') mlMemoSave(); });
document.addEventListener('keydown', e => {
  if (!ML.open || e.target.matches('input,textarea')) return;
  if (e.key === 'Escape') { if (ML.edit || ML.all) { ML.edit = null; ML.all = false; mlRender(); } else mlClose(); }
  if (e.key === 'ArrowLeft') { ML.ym = ymAdd(ML.ym, -1); mlRender(); }
  if (e.key === 'ArrowRight') { ML.ym = ymAdd(ML.ym, 1); mlRender(); }
});
window.addEventListener('resize', mlFit);

async function loadAll() {
  const [ts, ps, ls, ms, ds, mo] = await Promise.all(['tasks', 'projects', 'labels', 'meta', 'days', 'months'].map(getAll));
  S.tasks = new Map(ts.map(x => [x.id, x])); S.projects = new Map(ps.map(x => [x.id, x])); S.labels = new Map(ls.map(x => [x.id, x]));
  S.days = new Map(ds.map(x => [x.id, x])); S.months = new Map(mo.map(x => [x.id, x]));
  const m = ms.find(x => x.id === 'settings'); if (m) S.meta = { collapsed: {}, schema: 1, ...m }; else S.meta.schema = 1; // no settings yet: may be v0.1 data
  const sy = ms.find(x => x.id === 'sync'); if (sy) Object.assign(SY, sy);
  if ((SY.rev || 0) < SYNC_REV) { SY.cursor = null; SY.rev = SYNC_REV; await saveSync(); }
}
// v0.1 → v0.2: エリア → ラベル; where a task sat stays the same; subtasks lose dates
async function migrate() {
  if ((S.meta.schema || 1) >= 2) return;
  const areas = (await getAll('areas')).filter(live).sort(byOrder);
  areas.forEach((a, i) => saveLabel({ id: a.id, title: a.title, color: PRESETS[i % PRESETS.length], order: a.order, createdAt: a.createdAt, updatedAt: now(), deletedAt: null }));
  for (const p of S.projects.values()) if (p.areaId !== undefined) { p.labelId = p.areaId || null; delete p.areaId; saveProject(p); }
  for (const t of S.tasks.values()) {
    if (t.areaId !== undefined) { t.labelId = t.parentId ? null : (t.areaId || null); delete t.areaId; }
    if (t.parentId) { t.when = null; t.deadline = null; t.repeat = null; t.projectId = null; t.labelId = null; }
    saveTask(t);
  }
  S.meta.schema = 2; await saveMeta();
}
document.addEventListener('visibilitychange', () => { if (document.hidden && flushSub()) render(); if (!document.hidden) { if (today() !== lastDay) render(); checkBackup(); if (SY.on) sync(); } });
let ticks = 0;
setInterval(() => { if (!document.hidden && today() !== lastDay) render(); if (!document.hidden && SY.on && ++ticks % 5 === 0) sync(); }, 60000);
window.addEventListener('online', () => { if (SY.on) sync(); });

(async () => {
  try { db = await openDB(); await loadAll(); await migrate(); }
  catch (e) { document.body.innerHTML = '<p style="padding:40px 16px">データを開けませんでした。プライベートブラウズでは使えません。</p>'; return; }
  if (!S.meta.since) { S.meta.since = today(); saveMeta(); }
  // 0.3.5: the big gap was an iOS bug (fixed in 0.3.4); go back once to the standard home-bar margin
  if (!S.meta.flushReset) { S.meta.flushReset = 1; S.meta.footerFlush = false; saveMeta(); }
  rollover(today()); applyLayout();
  history.replaceState({ d: 0 }, '');
  render(); if (location.hash === '#log') mlOpen(); checkBackup(); sessionStorage.removeItem('gtd-resume-stt');
  if (SY.on) sync();
  navigator.storage?.persist?.();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js');
})();
})();
