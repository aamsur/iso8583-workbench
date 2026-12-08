'use strict';

const { invoke } = window.__TAURI__.core;
const LS_KEY = 'iso8583gui.v1';

// ------------------------------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------------------------------

const $ = (sel, root = document) => root.querySelector(sel);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const errText = (e) => (typeof e === 'string' ? e : e && e.message ? e.message : JSON.stringify(e));

function hexToBytes(hex) {
  const out = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
  return out;
}
const hexToText = (hex) => String.fromCharCode(...hexToBytes(hex));

async function copyText(text, what) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = h('textarea', { style: 'position:fixed;left:-999px' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  setStatus(`${what || 'Text'} copied to the clipboard`);
}

// ------------------------------------------------------------------------------------------
// State
// ------------------------------------------------------------------------------------------

const defaultSignOn = () => [
  { de: 7, value: '{{gmt}}', enabled: true },
  { de: 11, value: '{{stan}}', enabled: true },
  // Some host specs make DE 32 (Acquirer ID, n 11) mandatory in 0800. It has no sensible default: fill it in and tick the row.
  { de: 32, value: '', enabled: false },
  { de: 70, value: '001', enabled: true },
];

function newRequest(over) {
  return Object.assign(
    {
      id: uid(),
      name: 'New request',
      host: '127.0.0.1',
      port: 8583,
      headerMode: 'ascii4',
      connectTimeout: 5000,
      timeout: 10000,
      signOn: false,
      hold: false,
      maxNoResponse: 3,
      signOnFields: defaultSignOn(),
      signOnMti: '0800',
      mti: '0200',
      fields: [
        { de: 3, value: '', enabled: true },
        { de: 11, value: '{{stan}}', enabled: true },
      ],
      overrides: [],
      autoPad: true,
    },
    over || {},
  );
}

function seedRequests() {
  return [
    newRequest({
      name: 'Example: financial request (0200)',
      mti: '0200',
      fields: [
        { de: 3, value: '000000', enabled: true },
        { de: 4, value: '000000010000', enabled: true },
        { de: 7, value: '{{gmt}}', enabled: true },
        { de: 11, value: '{{stan}}', enabled: true },
        { de: 12, value: '{{time}}', enabled: true },
        { de: 13, value: '{{date}}', enabled: true },
        { de: 41, value: 'TERM0001', enabled: true },
      ],
    }),
    newRequest({
      name: 'Sign-on (0800 / 001)',
      mti: '0800',
      fields: defaultSignOn(),
    }),
    newRequest({
      name: 'Echo test (0800 / 301)',
      mti: '0800',
      fields: [
        { de: 7, value: '{{gmt}}', enabled: true },
        { de: 11, value: '{{stan}}', enabled: true },
        { de: 70, value: '301', enabled: true },
      ],
    }),
  ];
}

// User rules: names for MTIs and data elements, and field layouts, kept as differences from the built-in table.
const emptyCatalog = () => ({ delimiter: ':', mti: {}, de: {}, rc: {} });

function normalizeCatalog(c) {
  const out = emptyCatalog();
  if (!c || typeof c !== 'object') return out;
  if (typeof c.delimiter === 'string' && c.delimiter) out.delimiter = c.delimiter;
  if (c.mti && typeof c.mti === 'object') for (const [k, v] of Object.entries(c.mti)) if (typeof v === 'string' && v) out.mti[k] = v;
  if (c.de && typeof c.de === 'object') for (const [k, v] of Object.entries(c.de)) if (v && typeof v === 'object') out.de[k] = v;
  if (c.rc && typeof c.rc === 'object') for (const [k, v] of Object.entries(c.rc)) if (typeof v === 'string' && v) out.rc[k] = v;
  return out;
}

function loadState() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (raw && Array.isArray(raw.requests) && raw.requests.length) {
      raw.requests = raw.requests.map((r) => newRequest(r));
      return Object.assign({ activeId: raw.requests[0].id, theme: 'system', respOpen: true, layout: {}, catalog: emptyCatalog() }, raw, { catalog: normalizeCatalog(raw.catalog) });
    }
  } catch (_) {
    /* fall through to the defaults */
  }
  const requests = seedRequests();
  return { requests, activeId: requests[0].id, theme: 'system', respOpen: true, layout: {}, catalog: emptyCatalog() };
}

let S = loadState();
const SPEC = new Map(); // de -> default spec row
let RCS = [];
let live = { ok: false, error: null, view: null, stan: 1 };
let sess = { connected: false };
let stanText = '';
const results = {}; // request id -> last SendOut
const ui = { tab: 'fields', rtab: 'request', rview: 'fields', wire: 'text', sending: false, filter: '' };

function save() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(S));
  } catch (_) {
    /* storage unavailable: keep working in memory */
  }
}

const cur = () => S.requests.find((r) => r.id === S.activeId) || null;

function setStatus(text, kind) {
  const el = $('#status-text');
  el.textContent = text;
  el.style.color = kind === 'error' ? 'var(--log-error)' : kind === 'ok' ? 'var(--log-response)' : '';
}

// ------------------------------------------------------------------------------------------
// Payloads for the Rust side
// ------------------------------------------------------------------------------------------

const fieldsPayload = (list) =>
  list
    .filter((f) => f.de !== '' && f.de != null && !Number.isNaN(Number(f.de)))
    .map((f) => ({ de: Number(f.de), value: f.value == null ? '' : String(f.value), enabled: f.enabled !== false }));

/** Layout rules from Help > Field names and rules. They come first, so a request's own Field spec wins. */
function catalogOverrides() {
  return Object.entries(S.catalog.de)
    .filter(([, c]) => c.kind || c.maxLen != null || c.prefix != null)
    .map(([de, c]) => ({ de: Number(de), kind: c.kind || undefined, max_len: c.maxLen == null ? undefined : c.maxLen, prefix: c.prefix == null ? undefined : c.prefix }));
}

function overridesPayload(r) {
  return catalogOverrides().concat(
    r.overrides
      .filter((o) => o.de !== '' && o.de != null)
      .map((o) => ({
        de: Number(o.de),
        kind: o.kind || undefined,
        max_len: o.maxLen === '' || o.maxLen == null ? undefined : Number(o.maxLen),
        prefix: o.prefix === '' || o.prefix == null ? undefined : Number(o.prefix),
      })),
  );
}

const previewPayload = (r) => ({
  mti: r.mti,
  fields: fieldsPayload(r.fields),
  overrides: overridesPayload(r),
  auto_pad: r.autoPad,
  header_mode: r.headerMode,
});

const sendPayload = (r) => ({
  host: r.host.trim(),
  port: Number(r.port),
  header_mode: r.headerMode,
  connect_timeout_ms: Number(r.connectTimeout) || 5000,
  timeout_ms: Number(r.timeout) || 10000,
  sign_on: !!r.signOn,
  sign_on_fields: fieldsPayload(r.signOnFields),
  sign_on_mti: String(r.signOnMti == null ? '0800' : r.signOnMti).trim(),
  mti: r.mti,
  fields: fieldsPayload(r.fields),
  overrides: overridesPayload(r),
  auto_pad: r.autoPad,
  hold: !!r.hold,
  max_no_response: Math.max(0, Number(r.maxNoResponse == null ? 3 : r.maxNoResponse) || 0),
  connect_only: false,
});

/** Built-in layout and name of a data element with the user's rules applied. */
function baseSpec(de) {
  de = Number(de);
  const b = SPEC.get(de);
  const c = S.catalog.de[de];
  if (!b && !c) return null;
  const name = (c && c.name) || (b && b.name) || '';
  const kind = (c && c.kind) || (b && b.kind) || 'ans';
  const max_len = c && c.maxLen != null ? c.maxLen : b ? b.max_len : 999;
  const prefix = c && c.prefix != null ? c.prefix : b ? b.prefix : 3;
  return { de, name, kind, max_len, prefix, text: specLabel({ kind, max_len, prefix }) };
}

const deName = (de) => {
  const sp = baseSpec(de);
  return sp ? sp.name : Number(de) === 1 ? 'Secondary bitmap (automatic)' : 'unknown field';
};

const rcText = (code, fallback) => (code != null && S.catalog.rc[String(code).trim()] != null ? S.catalog.rc[String(code).trim()] : fallback || '');

const mtiName = (code) => (S.catalog.mti[code] != null ? S.catalog.mti[code] : MTI_NAMES[code]) || '';

function effSpec(de, r) {
  const base = baseSpec(de);
  const o = r && r.overrides.find((x) => Number(x.de) === Number(de));
  if (!base && !o) return null;
  const b = base || { kind: 'ans', max_len: 999, prefix: 3 };
  const spec = {
    kind: (o && o.kind) || b.kind,
    max_len: o && o.maxLen !== '' && o.maxLen != null ? Number(o.maxLen) : b.max_len,
    prefix: o && o.prefix !== '' && o.prefix != null ? Number(o.prefix) : b.prefix,
  };
  return spec;
}

function specLabel(spec) {
  if (!spec) return '';
  return spec.prefix ? `${spec.kind} ..${spec.max_len} ${'L'.repeat(spec.prefix)}` : `${spec.kind} ${spec.max_len}`;
}

// ------------------------------------------------------------------------------------------
// Generic UI: popups, dialogs, splitters
// ------------------------------------------------------------------------------------------

let openPopup = null;

function closePopup() {
  if (openPopup) {
    openPopup.el.remove();
    openPopup.anchor && openPopup.anchor.classList.remove('open');
    openPopup = null;
  }
}

function showPopup(anchor, items, at) {
  closePopup();
  const el = h('div', { class: 'popup' });
  for (const it of items) {
    if (it.sep) {
      el.append(h('div', { class: 'sep' }));
      continue;
    }
    const row = h('div', { class: 'item' + (it.disabled ? ' disabled' : '') + (it.danger ? ' danger' : '') }, it.check ? (it.checked ? '✓' : ' ') : null, h('span', { text: it.label }), it.key ? h('span', { class: 'key', text: it.key }) : null);
    if (!it.disabled) {
      row.addEventListener('click', () => {
        closePopup();
        it.run();
      });
    }
    el.append(row);
  }
  $('#popup-root').append(el);
  const rect = at || anchor.getBoundingClientRect();
  el.style.left = clamp(rect.left, 4, window.innerWidth - el.offsetWidth - 4) + 'px';
  el.style.top = (at ? rect.top : rect.bottom) + 'px';
  anchor && anchor.classList.add('open');
  openPopup = { el, anchor };
}

document.addEventListener('pointerdown', (e) => {
  if (openPopup && !openPopup.el.contains(e.target) && !(e.target.closest && e.target.closest('.menu'))) closePopup();
});

const dialogs = [];

function dialog({ title, body, actions, wide, danger }) {
  const overlay = h('div', { class: 'overlay' });
  const actionRow = h('div', { class: 'actions' });
  const box = h('div', { class: 'dialog' + (wide ? ' wide' : '') + (danger ? ' danger' : ''), role: danger ? 'alertdialog' : 'dialog' }, h('h2', { text: title }), h('div', { class: 'body' }, body), actionRow);
  overlay.append(box);
  const api = {
    el: box,
    close() {
      overlay.remove();
      const i = dialogs.indexOf(api);
      if (i >= 0) dialogs.splice(i, 1);
    },
  };
  for (const a of actions || [{ label: 'Close' }]) {
    const b = h('button', { class: (a.primary ? 'primary ' : '') + (a.danger ? 'danger ' : '') + (a.left ? 'left' : ''), text: a.label });
    b.addEventListener('click', () => {
      if (a.run) {
        if (a.run(api) === false) return;
      }
      if (!a.keepOpen) api.close();
    });
    actionRow.append(b);
  }
  document.body.append(overlay);
  dialogs.push(api);
  const first = box.querySelector('textarea, input');
  if (first) first.focus();
  return api;
}

function confirmDialog(message, okLabel, onOk, { danger = true, title = 'Confirm' } = {}) {
  const api = dialog({ title, danger, body: h('p', { text: message }), actions: [{ label: 'Cancel' }, { label: okLabel, primary: true, danger, run: onOk }] });
  // A destructive action should not be one Enter away: start on Cancel.
  if (danger) api.el.querySelector('.actions button').focus();
}

document.addEventListener('pointerdown', (e) => {
  const sp = e.target.closest && e.target.closest('.splitter');
  if (!sp) return;
  e.preventDefault();
  sp.classList.add('drag');
  const vertical = sp.classList.contains('v');
  const move = (ev) => {
    if (vertical) {
      const rect = $('#main').getBoundingClientRect();
      const w = clamp(ev.clientX - rect.left, 190, rect.width - 460);
      document.documentElement.style.setProperty('--left-w', w + 'px');
      S.layout.leftW = w;
    } else {
      const rect = $('#detail').getBoundingClientRect();
      const hh = clamp(rect.bottom - ev.clientY, 120, rect.height - 220);
      document.documentElement.style.setProperty('--resp-h', hh + 'px');
      S.layout.respH = hh;
    }
  };
  const up = () => {
    sp.classList.remove('drag');
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    save();
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});

// ------------------------------------------------------------------------------------------
// Request list
// ------------------------------------------------------------------------------------------

function renderList() {
  const list = $('#profile-list');
  const q = ui.filter.trim().toLowerCase();
  const rows = S.requests.filter((r) => !q || (r.name + ' ' + r.host + ' ' + r.mti).toLowerCase().includes(q));
  list.replaceChildren();
  for (const r of rows) {
    const res = results[r.id];
    const dot = h('span', { class: 'dot ' + (res ? (res.ok ? 'connected' : 'failed') : '') });
    const row = h(
      'div',
      { class: 'prow' + (r.id === S.activeId ? ' sel' : ''), onclick: () => selectRequest(r.id) },
      dot,
      h('div', { class: 'pmain' }, h('div', { class: 'pname', text: r.name || '(unnamed)' }), h('div', { class: 'psub', text: `${r.mti} · ${r.host}:${r.port}` })),
      h('span', { class: 'count', text: String(r.fields.filter((f) => f.enabled !== false).length) }),
    );
    list.append(row);
  }
  if (!rows.length) {
    list.append(h('div', { class: 'placeholder' }, q ? 'No request matches the filter.' : 'No requests yet.', h('div', { class: 'btns' }, h('button', { class: 'primary', text: 'New request', onclick: cmdNew }))));
  }
  $('#profiles-status').textContent = `${S.requests.length} request${S.requests.length === 1 ? '' : 's'}`;
}

function selectRequest(id) {
  if (S.activeId === id && $('#detail').firstChild) return;
  S.activeId = id;
  save();
  renderList();
  buildDetail();
  schedulePreview();
}

$('#filter').addEventListener('input', (e) => {
  ui.filter = e.target.value;
  renderList();
});

$('#profile-list').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  const i = S.requests.findIndex((r) => r.id === S.activeId);
  const n = clamp(i + (e.key === 'ArrowDown' ? 1 : -1), 0, S.requests.length - 1);
  selectRequest(S.requests[n].id);
});

// ------------------------------------------------------------------------------------------
// Detail pane
// ------------------------------------------------------------------------------------------

function buildDetail() {
  const root = $('#detail');
  const r = cur();
  root.replaceChildren();
  root.classList.toggle('no-resp', !S.respOpen);
  if (!r) {
    root.append(h('div', { class: 'placeholder' }, 'Create a request to start.', h('div', { class: 'btns' }, h('button', { class: 'primary', text: 'New request', onclick: cmdNew }))));
    return;
  }

  const name = h('input', {
    class: 'name',
    value: r.name,
    spellcheck: 'false',
    'aria-label': 'Request name',
    oninput: (e) => {
      r.name = e.target.value;
      save();
      renderList();
    },
  });
  root.append(
    h(
      'div',
      { class: 'dhead' },
      h('div', { class: 'info' }, h('h1', {}, name), h('div', { class: 'sub', id: 'dsub' }), h('div', { class: 'state', id: 'dstate' })),
      h('div', { class: 'actions' }, h('button', { class: 'primary', id: 'sendbtn', text: 'Send', onclick: cmdSend })),
    ),
  );
  root.append(
    h(
      'div',
      { class: 'cmdbar' },
      h('div', { class: 'seg' }, h('button', { id: 'wire-text', class: ui.wire === 'text' ? 'on' : '', text: 'Text', onclick: () => setWire('text') }), h('button', { id: 'wire-hex', class: ui.wire === 'hex' ? 'on' : '', text: 'Hex', onclick: () => setWire('hex') })),
      h('code', { class: 'wire', id: 'wirecode' }),
      h('span', { class: 'len', id: 'wirelen' }),
      h('button', { class: 'icon-btn', title: 'Copy the message as text', onclick: cmdCopyText }, copyIcon()),
    ),
  );
  root.append(h('div', { id: 'editor' }));
  root.append(h('div', { class: 'splitter h' }));
  root.append(h('div', { id: 'response' }));
  renderEditor();
  renderResponse();
  renderHead();
  renderCmdbar();
}

function copyIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  for (const [k, v] of Object.entries({ x: 8, y: 8, width: 12, height: 12, rx: 1.5 })) rect.setAttribute(k, v);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8');
  svg.append(rect, path);
  return svg;
}

const MODE_LABEL = { ascii4: '4-digit ASCII length', binary2: '2-byte binary length', none: 'no length header' };

function heldHere(r) {
  return sess.connected && sess.host === r.host.trim() && Number(sess.port) === Number(r.port);
}

function renderHead() {
  const r = cur();
  if (!r) return;
  const sub = $('#dsub');
  if (sub) {
    sub.replaceChildren(h('span', { class: 'mono', text: `${r.host}:${r.port}` }), ` · ${MODE_LABEL[r.headerMode] || r.headerMode}`, r.signOn ? ' · sign-on first' : '', heldHere(r) ? ' · connection held' + (sess.signed_on ? ', signed on' : '') : '');
  }
  const st = $('#dstate');
  if (st) {
    const res = results[r.id];
    st.className = 'state';
    if (ui.sending) st.textContent = 'Sending…';
    else if (!res) st.textContent = 'Not sent yet';
    else if (res.error) {
      st.className = 'state failed';
      st.textContent = res.error;
    } else {
      const last = res.steps[res.steps.length - 1];
      const v = last && last.received;
      st.className = 'state ' + (v && v.rc && v.rc.trim() === '00' ? 'connected' : v && v.rc ? 'failed' : '');
      st.textContent = v ? `Last response: ${v.mti}${v.rc ? ' · RC ' + v.rc + ' ' + rcText(v.rc, v.rc_text) : ''} · ${last.elapsed_ms} ms` : 'Sent';
    }
  }
  const btn = $('#sendbtn');
  if (btn) {
    btn.disabled = ui.sending;
    btn.textContent = ui.sending ? 'Sending…' : 'Send';
  }
}

function setWire(mode) {
  ui.wire = mode;
  $('#wire-text').classList.toggle('on', mode === 'text');
  $('#wire-hex').classList.toggle('on', mode === 'hex');
  renderCmdbar();
}

function renderCmdbar() {
  const code = $('#wirecode');
  if (!code) return;
  const len = $('#wirelen');
  code.classList.remove('error');
  if (live.ok && live.view) {
    code.textContent = ui.wire === 'hex' ? live.view.frame_hex.replace(/(..)/g, '$1 ').trim() : live.view.frame_ascii;
    const total = live.view.frame_hex.length / 2;
    len.textContent = `${total} bytes` + (live.view.header_len ? ` (${live.view.header_len} header + ${total - live.view.header_len})` : '');
  } else {
    code.textContent = live.error || '';
    code.classList.add('error');
    len.textContent = '';
  }
}

// ------------------------------------------------------------------------------------------
// Editor tabs
// ------------------------------------------------------------------------------------------

const EDITOR_TABS = [
  ['fields', 'Fields'],
  ['connection', 'Connection'],
  ['signon', 'Session'],
  ['spec', 'Field spec'],
];

function renderEditor() {
  const root = $('#editor');
  const r = cur();
  if (!root || !r) return;
  root.replaceChildren();
  const tabs = h('div', { class: 'tabs' });
  for (const [id, label] of EDITOR_TABS) {
    tabs.append(h('div', { class: 'tab' + (ui.tab === id ? ' on' : ''), text: label, onclick: () => { ui.tab = id; renderEditor(); } }));
  }
  tabs.append(h('div', { class: 'grow' }));
  root.append(tabs);
  const pane = h('div', { class: 'pane', id: 'editor-pane' });
  root.append(pane);
  if (ui.tab === 'fields') renderFieldsTab(pane, r);
  else if (ui.tab === 'connection') renderConnectionTab(pane, r);
  else if (ui.tab === 'signon') renderSessionTab(pane, r);
  else renderSpecTab(pane, r);
}

const COMMON_DES = [2, 3, 4, 7, 11, 12, 13, 15, 18, 32, 37, 39, 41, 43, 48, 49, 62, 63, 70, 102];
const MTI_NAMES = {
  '0100': 'Authorization request', '0110': 'Authorization response', '0200': 'Financial request', '0210': 'Financial response',
  '0400': 'Reversal request', '0410': 'Reversal response', '0800': 'Network management request', '0810': 'Network management response',
};

function fieldTable(list, r, { onChange, rerender }) {
  const tbody = h('tbody');
  const table = h(
    'table',
    { class: 'grid fields' },
    h('colgroup', {}, h('col', { style: 'width:30px' }), h('col', { style: 'width:62px' }), h('col', { style: 'width:200px' }), h('col', {}), h('col', { style: 'width:120px' }), h('col', { style: 'width:52px' }), h('col', { style: 'width:30px' })),
    h('thead', {}, h('tr', {}, h('th', {}), h('th', { text: 'DE' }), h('th', { text: 'Name' }), h('th', { text: 'Value' }), h('th', { text: 'Spec' }), h('th', { text: 'Bytes' }), h('th', {}))),
    tbody,
  );
  const updateInfo = (tr, f) => {
    const spec = effSpec(f.de, r);
    tr.querySelector('.nm').textContent = f.de === '' ? '' : deName(f.de);
    tr.querySelector('.sp').textContent = specLabel(spec);
    tr.dataset.de = f.de;
  };
  list.forEach((f, i) => {
    const tr = h('tr', { class: f.enabled === false ? 'off' : '' });
    const on = h('input', { type: 'checkbox', checked: f.enabled !== false, title: 'Include this field', onchange: (e) => { f.enabled = e.target.checked; tr.classList.toggle('off', !f.enabled); onChange(); } });
    const de = h('input', { type: 'number', min: 2, max: 128, value: f.de, 'aria-label': 'Data element number', oninput: (e) => { f.de = e.target.value === '' ? '' : Number(e.target.value); updateInfo(tr, f); onChange(); } });
    const val = h('input', { type: 'text', value: f.value, spellcheck: 'false', placeholder: '', 'aria-label': 'Value', oninput: (e) => { f.value = e.target.value; onChange(); } });
    tr.append(
      h('td', { class: 'c' }, on),
      h('td', { class: 'num' }, de),
      h('td', { class: 'ro nm' }),
      h('td', { class: 'val' }, val),
      h('td', { class: 'ro sp' }),
      h('td', { class: 'ro ln c' }),
      h('td', { class: 'x' }, h('button', { title: 'Remove this field', text: '×', onclick: () => { list.splice(i, 1); rerender(); onChange(); } })),
    );
    updateInfo(tr, f);
    tbody.append(tr);
  });
  return table;
}

function renderFieldsTab(pane, r) {
  const mti = h('input', {
    class: 'mti',
    value: r.mti,
    maxlength: 4,
    spellcheck: 'false',
    'aria-label': 'Message type indicator',
    oninput: (e) => {
      r.mti = e.target.value;
      hint.textContent = mtiName(r.mti);
      save();
      schedulePreview();
      renderList();
    },
  });
  const hint = h('span', { class: 'hint', text: mtiName(r.mti) });
  pane.append(h('div', { class: 'mtirow' }, h('b', { text: 'MTI' }), mti, hint, h('span', { class: 'grow' }), h('div', { id: 'fielderr-slot' })));
  pane.append(h('div', { id: 'fielderr' }));
  const onChange = () => { save(); schedulePreview(); renderList(); };
  const rerender = () => renderEditor();
  pane.append(fieldTable(r.fields, r, { onChange, rerender }));
  const sel = h('select', { 'aria-label': 'Add a common field' }, h('option', { value: '', text: 'Add a common field…' }), COMMON_DES.map((d) => h('option', { value: d, text: `DE ${d} – ${deName(d)}` })));
  sel.addEventListener('change', () => {
    if (!sel.value) return;
    r.fields.push({ de: Number(sel.value), value: sel.value === '11' ? '{{stan}}' : '', enabled: true });
    renderEditor();
    onChange();
  });
  pane.append(
    h(
      'div',
      { class: 'addbar' },
      h('button', { text: '+ Field', onclick: () => { r.fields.push({ de: '', value: '', enabled: true }); renderEditor(); const inputs = $('#editor-pane').querySelectorAll('table.fields tbody tr:last-child input[type=number]'); inputs[0] && inputs[0].focus(); } }),
      sel,
      h('span', { class: 'grow' }),
      h('span', { class: 'muted', text: 'Values may use {{stan}} {{gmt}} {{time}} {{date}} {{year}} {{rrn}}' }),
    ),
  );
  updateFieldInfo();
}

/** After every preview: mark the offending row, show the error, fill the Bytes column. */
function updateFieldInfo() {
  const pane = $('#editor-pane');
  const box = $('#fielderr');
  if (!pane || !box || ui.tab !== 'fields') return;
  box.replaceChildren();
  pane.querySelectorAll('table.fields tbody tr').forEach((tr) => {
    tr.classList.remove('bad');
    const cell = tr.querySelector('.ln');
    const de = Number(tr.dataset.de);
    const part = live.ok && live.view ? live.view.parts.find((p) => p.de === de) : null;
    cell.textContent = part ? String(part.len) : '';
  });
  if (!live.ok && live.error) {
    box.append(h('div', { class: 'err-line', text: live.error }));
    const m = /^DE (\d+)/.exec(live.error);
    if (m) pane.querySelectorAll('table.fields tbody tr').forEach((tr) => { if (tr.dataset.de === m[1]) tr.classList.add('bad'); });
  }
}

function formRow(label, ...inputs) {
  return [h('label', { text: label }), h('div', { class: 'row' }, ...inputs)];
}

function renderConnectionTab(pane, r) {
  const upd = () => { save(); renderHead(); renderList(); schedulePreview(); };
  const testStat = h('span', { class: 'stat', id: 'teststat' });
  const stanIn = h('input', { type: 'number', min: 1, max: 999999, style: 'width:100px' });
  invoke('get_stan').then((v) => { stanIn.value = v; });
  const kinds = h('div', { class: 'kinds' });
  for (const [v, label] of [['ascii4', '4-digit ASCII'], ['binary2', '2-byte binary'], ['none', 'None']]) {
    const input = h('input', { type: 'radio', name: 'hdr', value: v, checked: r.headerMode === v, onchange: () => { r.headerMode = v; upd(); } });
    kinds.append(h('label', {}, input, label));
  }
  const form = h(
    'form',
    { class: 'settings', onsubmit: (e) => e.preventDefault() },
    h('h3', { text: 'Server' }),
    ...formRow('Host', h('input', { type: 'text', value: r.host, spellcheck: 'false', oninput: (e) => { r.host = e.target.value; upd(); } }), h('input', { class: 'port', type: 'number', min: 1, max: 65535, value: r.port, oninput: (e) => { r.port = e.target.value; upd(); } })),
    ...formRow('Length header', kinds),
    h('div', { class: 'hint', text: 'Many hosts prefix every message with its length. 4 ASCII digits is the most common; ask the host owner if unsure. Choose None if the host sends bare messages.' }),
    ...formRow('Connect timeout', h('input', { type: 'number', min: 100, value: r.connectTimeout, style: 'width:100px', oninput: (e) => { r.connectTimeout = e.target.value; save(); } }), h('span', { class: 'muted', text: 'ms' })),
    ...formRow('Response timeout', h('input', { type: 'number', min: 100, value: r.timeout, style: 'width:100px', oninput: (e) => { r.timeout = e.target.value; save(); } }), h('span', { class: 'muted', text: 'ms' })),
    h('h3', { text: 'Behaviour' }),
    h('div', { class: 'hint wide2', text: 'Sign-on and keeping the connection open are set in the Session tab.' }),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: r.autoPad, onchange: (e) => { r.autoPad = e.target.checked; upd(); } }), 'Pad fixed-length fields (numbers with 0 on the left, text with spaces on the right)'),
    h('h3', { text: 'Tools' }),
    ...formRow('TCP check', h('button', { type: 'button', text: 'Test connection', onclick: () => cmdTest(testStat) }), testStat),
    ...formRow('Next STAN', stanIn, h('button', { type: 'button', text: 'Set', onclick: async () => { const v = await invoke('set_stan', { value: Number(stanIn.value) || 1 }); stanIn.value = v; refreshStan(); schedulePreview(); } })),
    h('div', { class: 'hint', text: '{{stan}} counts up across all requests in this session.' }),
  );
  pane.classList.add('padded');
  pane.append(form);
}

const SESSION_MODES = [
  ['none', 'No sign-on', 'Send only this request. Use it when the host needs no logon, or when you sign on yourself with the "Sign-on (0800)" request.'],
  ['each', 'Sign on at every Send', 'Each Send opens a new connection, sends the sign-on, then this request, then closes the connection.'],
  ['hold', 'Keep one connection open', 'The first Send (or "Connect now") opens the connection and signs on once. Later Sends reuse it without signing on again, so the host sees a single session.'],
];

function sessionMode(r) {
  if (r.hold) return 'hold';
  return r.signOn ? 'each' : 'none';
}

function setSessionMode(r, m) {
  if (m === 'none') { r.signOn = false; r.hold = false; }
  else if (m === 'each') { r.signOn = true; r.hold = false; }
  else { r.hold = true; if (!r.signOn) r.signOn = true; }
}

function signOnActive(r) {
  return r.signOn && sessionMode(r) !== 'none';
}

function renderSessionTab(pane, r) {
  const wrap = h('div', { class: 'sesspane' });
  const mode = sessionMode(r);

  // 1. What happens on Send
  wrap.append(h('h3', { text: '1. What happens when you press Send' }));
  const modes = h('div', { class: 'modes' });
  for (const [id, title, text] of SESSION_MODES) {
    const input = h('input', { type: 'radio', name: 'sessmode', value: id, checked: mode === id, onchange: () => { setSessionMode(r, id); save(); renderHead(); renderList(); renderEditor(); } });
    modes.append(h('label', { class: 'mode' + (mode === id ? ' on' : '') }, input, h('div', {}, h('b', { text: title }), h('div', { class: 'muted', text: text }))));
  }
  wrap.append(modes);
  if (mode === 'hold') {
    wrap.append(h('label', { class: 'check sub' }, h('input', { type: 'checkbox', checked: r.signOn, onchange: (e) => { r.signOn = e.target.checked; save(); renderHead(); renderEditor(); } }), 'Send the sign-on when the connection is opened (turn off only if the host needs none)'));
    wrap.append(h('label', { class: 'check sub' }, 'Drop the connection after', h('input', { type: 'number', min: 0, style: 'width:60px', value: r.maxNoResponse == null ? 3 : r.maxNoResponse, oninput: (e) => { r.maxNoResponse = e.target.value === '' ? 3 : Number(e.target.value); save(); } }), 'requests in a row without an answer (0 = never)'));
  }

  // 2. Connection state
  wrap.append(h('h3', { text: '2. Connection' }));
  const stat = h('span', { class: 'stat', id: 'sessstat' });
  const row = h('div', { class: 'row' },
    h('button', { type: 'button', text: mode === 'hold' ? 'Connect now' : 'Connect now (and hold)', onclick: cmdConnect }),
    h('button', { type: 'button', text: 'Disconnect', onclick: cmdDisconnect }),
    stat);
  wrap.append(row);
  wrap.append(h('div', { class: 'hint', text: mode === 'hold' ? 'Connect now signs on right away, so you can check the host answers before sending a request. The status bar at the bottom shows the same state.' : 'Connect now opens a connection and keeps it, even in this mode. Choose "Keep one connection open" above to reuse it for Send.' }));

  // 3. Sign-on message
  const active = signOnActive(r);
  const mtiHead = h('span', { text: String(r.signOnMti == null ? '0800' : r.signOnMti) });
  wrap.append(h('h3', {}, '3. Sign-on message (MTI ', mtiHead, ')'));
  wrap.append(h('div', { class: 'notice' + (active ? ' ok' : ''), text: active ? 'This message is sent before the request.' : 'Not sent in this mode. The fields below are kept but have no effect.' }));
  const box = h('div', { class: 'signon-box' + (active ? '' : ' off') });
  const prev = h('code', { class: 'preview' });
  const refreshPrev = async () => {
    if (!active) { prev.textContent = 'Not sent'; prev.className = 'preview'; return; }
    if (!/^\d{4}$/.test(String(r.signOnMti == null ? '0800' : r.signOnMti).trim())) { prev.textContent = 'The MTI must be exactly 4 digits.'; prev.className = 'preview error'; return; }
    try {
      const res = await invoke('preview', { req: { mti: String(r.signOnMti == null ? '0800' : r.signOnMti).trim(), fields: fieldsPayload(r.signOnFields), overrides: overridesPayload(r), auto_pad: r.autoPad, header_mode: r.headerMode } });
      prev.className = 'preview' + (res.ok ? '' : ' error');
      prev.textContent = res.ok ? res.view.frame_ascii : res.error;
    } catch (e) {
      prev.className = 'preview error';
      prev.textContent = errText(e);
    }
  };
  box.append(
    h('div', { class: 'mtirow' }, h('b', { text: 'MTI' }), h('input', { class: 'mti', value: r.signOnMti == null ? '0800' : r.signOnMti, maxlength: 4, spellcheck: 'false', oninput: (e) => { r.signOnMti = e.target.value; mtiHead.textContent = e.target.value; save(); refreshPrev(); } }), h('span', { class: 'hint', text: 'Normally 0800 (network management request). Change it only if your host uses another MTI for logon.' })),
    fieldTable(r.signOnFields, r, { onChange: () => { save(); refreshPrev(); }, rerender: () => renderEditor() }),
    h('div', { class: 'addbar' },
      h('button', { text: '+ Field', onclick: () => { r.signOnFields.push({ de: '', value: '', enabled: true }); renderEditor(); } }),
      h('button', { text: 'Reset to default', onclick: () => { r.signOnFields = defaultSignOn(); save(); renderEditor(); } }),
      h('span', { class: 'grow' }),
      h('span', { class: 'muted', text: 'DE 70: 001 sign-on, 002 sign-off, 301 echo' })),
  );
  wrap.append(box);
  wrap.append(h('div', { class: 'block-h' }, 'Exactly what will be sent'), prev);
  wrap.append(h('div', { class: 'hint', text: 'The request named "Sign-on (0800 / 001)" in the list is a separate message you can send by hand. It does not use these settings.' }));
  pane.append(wrap);
  refreshPrev();
  updateSessionUI();
}

function renderSpecTab(pane, r) {
  const rerender = () => renderEditor();
  const upd = () => { save(); schedulePreview(); };
  const tbody = h('tbody');
  r.overrides.forEach((o, i) => {
    const info = h('td', { class: 'ro' });
    const showDefault = () => { const d = baseSpec(o.de); info.textContent = d ? `default: ${d.text}` : 'no default'; };
    const kind = h('select', { onchange: (e) => { o.kind = e.target.value; upd(); } }, ['', 'n', 'a', 'an', 'ans', 'b', 'z', 'xn'].map((k) => h('option', { value: k, text: k || 'inherit', selected: (o.kind || '') === k })));
    const pre = h('select', { onchange: (e) => { o.prefix = e.target.value === '' ? '' : Number(e.target.value); upd(); } }, [['', 'inherit'], [0, 'fixed'], [2, 'LL'], [3, 'LLL']].map(([v, t]) => h('option', { value: v, text: t, selected: String(o.prefix ?? '') === String(v) })));
    tbody.append(
      h(
        'tr',
        {},
        h('td', { class: 'num' }, h('input', { type: 'number', min: 2, max: 128, value: o.de, oninput: (e) => { o.de = e.target.value === '' ? '' : Number(e.target.value); showDefault(); upd(); } })),
        h('td', {}, kind),
        h('td', { class: 'num' }, h('input', { type: 'number', min: 1, placeholder: 'inherit', value: o.maxLen ?? '', oninput: (e) => { o.maxLen = e.target.value; upd(); } })),
        h('td', {}, pre),
        info,
        h('td', { class: 'x' }, h('button', { text: '×', title: 'Remove', onclick: () => { r.overrides.splice(i, 1); rerender(); upd(); } })),
      ),
    );
    showDefault();
  });
  pane.append(
    h('div', { class: 'note', style: 'padding:8px 12px;color:var(--muted)', text: 'Change the layout of a data element when the host differs from ISO 8583:1987. Empty cells inherit the default.' }),
    h(
      'table',
      { class: 'grid fields' },
      h('colgroup', {}, h('col', { style: 'width:70px' }), h('col', { style: 'width:110px' }), h('col', { style: 'width:110px' }), h('col', { style: 'width:110px' }), h('col', {}), h('col', { style: 'width:30px' })),
      h('thead', {}, h('tr', {}, h('th', { text: 'DE' }), h('th', { text: 'Type' }), h('th', { text: 'Max length' }), h('th', { text: 'Length prefix' }), h('th', { text: 'Default' }), h('th', {}))),
      tbody,
    ),
    h('div', { class: 'addbar' }, h('button', { text: '+ Override', onclick: () => { r.overrides.push({ de: '', kind: '', maxLen: '', prefix: '' }); renderEditor(); } }), h('span', { class: 'grow' }), h('span', { class: 'muted', text: 'n digits · a letters · an alphanumeric · ans any printable · b binary (hex input)' })),
  );
  const ref = h('tbody');
  for (const de of allDes()) { const sp = baseSpec(de); ref.append(h('tr', {}, h('td', { class: 'c', text: de }), h('td', { text: sp.name }), h('td', { text: sp.text }))); }
  pane.append(h('details', { class: 'refspec-wrap', style: 'padding:6px 10px' }, h('summary', { text: 'Field layout (ISO 8583:1987 plus your rules)' }), h('div', { class: 'refspec' }, h('table', { class: 'grid' }, h('colgroup', {}, h('col', { style: 'width:60px' }), h('col', {}), h('col', { style: 'width:130px' })), h('thead', {}, h('tr', {}, h('th', { text: 'DE' }), h('th', { text: 'Name' }), h('th', { text: 'Layout' }))), ref))));
}

// ------------------------------------------------------------------------------------------
// Response pane
// ------------------------------------------------------------------------------------------

const RTABS = [
  ['request', 'Message'],
  ['response', 'Response'],
  ['timeline', 'Timeline'],
];

function swClass(i) {
  return 'p' + (i % 6);
}

function showVal(v) {
  const m = /^( *)([\s\S]*?)( *)$/.exec(v);
  const dots = (n) => (n ? h('span', { class: 'sp', text: '·'.repeat(n) }) : null);
  return [dots(m[1].length), m[2], dots(m[3].length)];
}

function partsTable(view) {
  const body = h('tbody');
  view.parts.forEach((p, i) => {
    body.append(
      h(
        'tr',
        {},
        h('td', {}, h('span', { class: 'sw ' + swClass(i) }), p.label),
        h('td', { class: 'muted', text: p.de != null ? deName(p.de) : p.name }),
        h('td', { class: 'c mono', text: p.prefix || '' }),
        h('td', { class: 'c', text: String(p.len) }),
        h('td', { class: 'v' }, ...showVal(p.value)),
      ),
    );
  });
  return h(
    'table',
    { class: 'grid parts' },
    h('colgroup', {}, h('col', { style: 'width:110px' }), h('col', { style: 'width:220px' }), h('col', { style: 'width:60px' }), h('col', { style: 'width:60px' }), h('col', {})),
    h('thead', {}, h('tr', {}, h('th', { text: 'Field' }), h('th', { text: 'Name' }), h('th', { text: 'Prefix' }), h('th', { text: 'Bytes' }), h('th', { text: 'Value' }))),
    body,
  );
}

function hexDump(view) {
  const bytes = hexToBytes(view.frame_hex);
  const cls = new Array(bytes.length).fill('');
  const label = new Array(bytes.length).fill('');
  for (let i = 0; i < Math.min(view.header_len, bytes.length); i++) { cls[i] = 'hdr'; label[i] = 'length header'; }
  view.parts.forEach((p, idx) => {
    for (let i = view.header_len + p.offset; i < view.header_len + p.offset + p.len && i < bytes.length; i++) { cls[i] = swClass(idx); label[i] = p.label; }
  });
  const wrap = h('div', { class: 'hexdump' });
  for (let off = 0; off < bytes.length; off += 16) {
    const hexCell = h('span', { class: 'hx' });
    const ascCell = h('span', { class: 'asc' });
    for (let i = off; i < Math.min(off + 16, bytes.length); i++) {
      const b = bytes[i];
      hexCell.append(h('span', { class: 'b ' + cls[i], title: label[i], text: b.toString(16).toUpperCase().padStart(2, '0') }), i < off + 15 ? ' ' : '');
      ascCell.append(h('span', { class: 'b ' + cls[i], title: label[i], text: b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '·' }));
    }
    wrap.append(h('div', { class: 'line' }, h('span', { class: 'off', text: off.toString(16).padStart(4, '0') }), hexCell, ascCell));
  }
  return wrap;
}

function legend(view) {
  const l = h('div', { class: 'legend' });
  if (view.header_len) l.append(h('span', {}, h('span', { class: 'sw hdr' }), 'length header'));
  view.parts.forEach((p, i) => l.append(h('span', {}, h('span', { class: 'sw ' + swClass(i) }), p.label)));
  return l;
}

function viewBlock(view) {
  const wrap = h('div', {});
  if (view.error) wrap.append(h('div', { class: 'fail', text: view.error }));
  wrap.append(ui.rview === 'hex' ? hexDump(view) : partsTable(view));
  wrap.append(legend(view));
  return wrap;
}

function rcBadge(view) {
  if (!view || !view.rc) return null;
  const ok = view.rc.trim() === '00';
  return h('span', { class: 'rc ' + (ok ? 'ok' : 'bad'), text: `RC ${view.rc}` + (rcText(view.rc, view.rc_text) ? ` · ${rcText(view.rc, view.rc_text)}` : '') });
}

function renderResponse() {
  const root = $('#response');
  const r = cur();
  if (!root || !r) return;
  root.replaceChildren();
  const tabs = h('div', { class: 'tabs' });
  for (const [id, label] of RTABS) tabs.append(h('div', { class: 'tab' + (ui.rtab === id ? ' on' : ''), text: label, onclick: () => { ui.rtab = id; renderResponse(); } }));
  tabs.append(h('div', { class: 'grow' }));
  tabs.append(
    h(
      'div',
      { class: 'extra' },
      h('div', { class: 'seg' }, h('button', { class: ui.rview === 'fields' ? 'on' : '', text: 'Fields', onclick: () => { ui.rview = 'fields'; renderResponse(); } }), h('button', { class: ui.rview === 'hex' ? 'on' : '', text: 'Hex', onclick: () => { ui.rview = 'hex'; renderResponse(); } })),
    ),
  );
  root.append(tabs);
  const body = h('div', { class: 'pane rbody' });
  root.append(body);

  const res = results[r.id];
  if (ui.rtab === 'request') {
    if (live.ok && live.view) {
      body.append(h('div', { class: 'block-h' }, `Message ${live.view.mti}`, h('span', { class: 'muted', text: 'what Send would transmit now' })), viewBlock(live.view));
    } else {
      body.append(h('div', { class: 'fail', text: live.error || 'Nothing to show yet.' }));
    }
  } else if (ui.rtab === 'response') {
    if (!res) {
      body.append(h('div', { class: 'note', text: 'Send the request to see the response here.' }));
    } else {
      const last = res.steps[res.steps.length - 1];
      if (res.error) body.append(h('div', { class: 'fail', text: res.error }));
      if (res.stale && res.stale.length) body.append(h('div', { class: 'fail', text: 'Late data arrived before this send; see the Timeline tab.' }));
      if (last && last.received) {
        body.append(h('div', { class: 'block-h' }, `${last.label === 'Request' ? 'Response' : last.label + ' response'} ${last.received.mti || ''}`, rcBadge(last.received), h('span', { class: 'grow' }), h('span', { class: 'muted', text: `${last.elapsed_ms} ms` })), viewBlock(last.received));
      } else if (!res.error) {
        body.append(h('div', { class: 'note', text: 'No response data.' }));
      }
    }
  } else if (!res) {
    body.append(h('div', { class: 'note', text: 'Nothing sent yet.' }));
  } else {
    for (const st of res.stale || []) {
      body.append(h('div', { class: 'fail', text: 'Data was already waiting on the connection before this send (a late answer to an earlier message?):' }), viewBlock(st));
    }
    body.append(h('div', { class: 'block-h' }, res.reused ? 'Reused the held connection' : res.connect_ms != null ? `Connected in ${res.connect_ms} ms` : 'Could not connect', res.held ? h('span', { class: 'rc idle', text: 'connection kept' }) : null, h('span', { class: 'grow' }), res.ok ? h('span', { class: 'rc ok', text: 'completed' }) : h('span', { class: 'rc bad', text: 'failed' })));
    if (!res.steps.length && res.error) body.append(h('div', { class: 'fail', text: res.error }));
    for (const st of res.steps) {
      const step = h('div', { class: 'step' }, h('div', { class: 'block-h' }, st.label, rcBadge(st.received), h('span', { class: 'grow' }), h('span', { class: 'muted', text: st.sent ? `${st.elapsed_ms} ms` : '' })));
      if (st.sent) step.append(h('div', { class: 'wire-line' }, h('span', { class: 'tag', text: 'SENT' }), ' ', st.sent.frame_ascii));
      if (st.received) step.append(h('div', { class: 'wire-line' }, h('span', { class: 'tag', text: 'RECV' }), ' ', st.received.frame_ascii));
      if (st.error) step.append(h('div', { class: 'fail', text: st.error }));
      if (st.received && st.received.error) step.append(h('div', { class: 'fail', text: 'Decode: ' + st.received.error }));
      if (st.received && ui.rview === 'fields') step.append(partsTable(st.received));
      if (st.received && ui.rview === 'hex') step.append(hexDump(st.received));
      body.append(step);
    }
  }
}

// ------------------------------------------------------------------------------------------
// Preview, send
// ------------------------------------------------------------------------------------------

let pvTimer = null;
let pvSeq = 0;

function schedulePreview() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(runPreview, 90);
}

async function runPreview() {
  const r = cur();
  if (!r) return;
  const seq = ++pvSeq;
  try {
    const res = await invoke('preview', { req: previewPayload(r) });
    if (seq !== pvSeq) return;
    live = res;
  } catch (e) {
    if (seq !== pvSeq) return;
    live = { ok: false, error: errText(e), view: null };
  }
  renderCmdbar();
  updateFieldInfo();
  if (ui.rtab === 'request') renderResponse();
  refreshStan();
}

async function refreshSession() {
  try {
    sess = await invoke('session_info');
  } catch (_) {
    sess = { connected: false };
  }
  updateSessionUI();
}

function updateSessionUI() {
  const el = $('#sessstat');
  if (el) {
    el.className = 'stat ' + (sess.connected ? 'ok' : '');
    el.textContent = sess.connected ? `Connected to ${sess.host}:${sess.port} · ${sess.signed_on ? 'signed on' : 'not signed on'} · ${sess.age_s}s` : 'No connection held';
  }
  const si = $('#stan-info');
  if (si) si.textContent = (sess.connected ? `Held ${sess.host}:${sess.port}${sess.signed_on ? ' (signed on)' : ''} · ` : '') + stanText;
  renderHead();
}

async function refreshStan() {
  try {
    const v = await invoke('get_stan');
    stanText = `Next STAN ${String(v).padStart(6, '0')}`;
    updateSessionUI();
  } catch (_) {
    /* ignore */
  }
}

async function cmdSend() {
  const r = cur();
  if (!r || ui.sending) return;
  if (!r.host.trim() || !Number(r.port)) {
    ui.tab = 'connection';
    renderEditor();
    setStatus('Enter a host and port first', 'error');
    return;
  }
  if (!live.ok) {
    setStatus('Fix the message first: ' + (live.error || 'invalid message'), 'error');
    return;
  }
  ui.sending = true;
  renderHead();
  setStatus(`Sending to ${r.host}:${r.port}…`);
  try {
    const res = await invoke('send', { req: sendPayload(r) });
    results[r.id] = res;
    const last = res.steps[res.steps.length - 1];
    const rx = last && last.received;
    if (res.ok) setStatus(`Response from ${r.host}:${r.port} in ${last.elapsed_ms} ms` + (rx && rx.rc ? ` · RC ${rx.rc} ${rcText(rx.rc, rx.rc_text)}` : ''), rx && rx.rc && rx.rc.trim() !== '00' ? 'error' : 'ok');
    else setStatus(res.error || 'Send failed', 'error');
    ui.rtab = 'response';
    if (!S.respOpen) cmdToggleResp();
  } catch (e) {
    results[r.id] = { ok: false, steps: [], error: errText(e) };
    setStatus(errText(e), 'error');
  }
  ui.sending = false;
  renderHead();
  renderResponse();
  renderList();
  refreshStan();
  refreshSession();
  schedulePreview();
}

async function cmdConnect() {
  const r = cur();
  if (!r || ui.sending) return;
  if (!r.host.trim() || !Number(r.port)) return setStatus('Enter a host and port first', 'error');
  ui.sending = true;
  renderHead();
  setStatus(`Connecting to ${r.host}:${r.port}…`);
  try {
    const res = await invoke('send', { req: Object.assign(sendPayload(r), { hold: true, connect_only: true }) });
    results[r.id] = res;
    const last = res.steps[res.steps.length - 1];
    const rx = last && last.received;
    setStatus(res.ok ? (res.reused ? 'Connection was already open' : 'Connected') + (rx && rx.rc ? ` · sign-on RC ${rx.rc} ${rcText(rx.rc, rx.rc_text)}` : '') : res.error || 'Could not connect', res.ok && !(rx && rx.rc && rx.rc.trim() !== '00') ? 'ok' : 'error');
    ui.rtab = 'timeline';
  } catch (e) {
    setStatus(errText(e), 'error');
  }
  ui.sending = false;
  await refreshSession();
  renderResponse();
  renderList();
  refreshStan();
}

async function cmdDisconnect() {
  try {
    const had = await invoke('disconnect');
    setStatus(had ? 'Disconnected' : 'There was no held connection');
  } catch (e) {
    setStatus(errText(e), 'error');
  }
  refreshSession();
}

async function cmdTest(statEl) {
  const r = cur();
  if (!r) return;
  const out = statEl || null;
  const say = (t, cls) => { if (out) { out.textContent = t; out.className = 'stat ' + (cls || ''); } setStatus(t, cls === 'bad' ? 'error' : cls === 'ok' ? 'ok' : undefined); };
  say('Connecting…');
  try {
    const t = await invoke('test_connection', { host: r.host.trim(), port: Number(r.port), timeoutMs: Number(r.connectTimeout) || 5000 });
    say(t.ok ? `Connected in ${t.ms} ms` : t.error, t.ok ? 'ok' : 'bad');
  } catch (e) {
    say(errText(e), 'bad');
  }
}

// ------------------------------------------------------------------------------------------
// Commands
// ------------------------------------------------------------------------------------------

function cmdNew() {
  const r = newRequest({ name: 'New request ' + (S.requests.length + 1) });
  S.requests.push(r);
  S.activeId = r.id;
  save();
  renderList();
  buildDetail();
  schedulePreview();
  const n = $('.dhead .name');
  if (n) { n.focus(); n.select(); }
}

function cmdDuplicate() {
  const r = cur();
  if (!r) return;
  const copy = newRequest(JSON.parse(JSON.stringify(r)));
  copy.id = uid();
  copy.name = r.name + ' (copy)';
  S.requests.splice(S.requests.indexOf(r) + 1, 0, copy);
  S.activeId = copy.id;
  save();
  renderList();
  buildDetail();
  schedulePreview();
}

function cmdDelete() {
  const r = cur();
  if (!r) return;
  confirmDialog(`Delete the request "${r.name}"? This cannot be undone.`, 'Delete', () => {
    const i = S.requests.indexOf(r);
    S.requests.splice(i, 1);
    delete results[r.id];
    S.activeId = S.requests.length ? S.requests[Math.min(i, S.requests.length - 1)].id : null;
    save();
    renderList();
    buildDetail();
    schedulePreview();
  });
}

function cmdCopyText() {
  if (!live.ok || !live.view) return setStatus('Nothing to copy: ' + (live.error || 'the message is not valid'), 'error');
  copyText(hexToText(live.view.frame_hex), 'Message');
}

function cmdCopyHex() {
  if (!live.ok || !live.view) return setStatus('Nothing to copy: ' + (live.error || 'the message is not valid'), 'error');
  copyText(live.view.frame_hex, 'Hex');
}

function cmdToggleResp() {
  S.respOpen = !S.respOpen;
  save();
  $('#detail').classList.toggle('no-resp', !S.respOpen);
  document.querySelector('[data-cmd="toggle-resp"]').classList.toggle('on', S.respOpen);
}

function applyTheme() {
  if (S.theme === 'light' || S.theme === 'dark') document.documentElement.dataset.theme = S.theme;
  else delete document.documentElement.dataset.theme;
}

// Fields whose values in a pasted message are one-off (date, time, trace number). On import they
// can be replaced by variables so the request can be sent again. Only replaced when the value has
// the standard length, so a host-specific layout is left alone.
const IMPORT_VARS = { 7: ['{{gmt}}', 10], 11: ['{{stan}}', 6], 12: ['{{time}}', 6], 13: ['{{date}}', 4], 15: ['{{date}}', 4], 37: ['{{rrn}}', 12] };

function cmdDecode(prefill, opts) {
  const importing = !!(opts && opts.importing);
  const r = cur();
  const ta = h('textarea', { class: 'full', rows: 4, spellcheck: 'false', placeholder: 'Paste a message, e.g. 0200623840018001000416...' });
  if (prefill) ta.value = prefill;
  const kind = { v: 'ascii' };
  const mode = h('select', {}, [['auto', 'Detect'], ['ascii4', '4-digit ASCII'], ['binary2', '2-byte binary'], ['none', 'None']].map(([v, t]) => h('option', { value: v, text: t })));
  const useOv = h('input', { type: 'checkbox', checked: true });
  const useVars = h('input', { type: 'checkbox', checked: true });
  const out = h('div', { class: 'result' });
  out.hidden = true;
  let last = null;
  let lastKey = null;
  const key = () => JSON.stringify([ta.value, kind.v, mode.value, useOv.checked]);
  const run = async () => {
    out.hidden = false;
    out.replaceChildren();
    lastKey = key();
    try {
      const view = await invoke('decode_message', { req: { input: ta.value, input_kind: kind.v, header_mode: mode.value, overrides: r && useOv.checked ? overridesPayload(r) : [] } });
      last = view;
      out.append(h('div', { class: 'block-h' }, `Message ${view.mti || '?'}`, rcBadge(view), h('span', { class: 'grow' }), h('span', { class: 'muted', text: `${view.frame_hex.length / 2} bytes` })), viewBlock(view));
    } catch (e) {
      last = null;
      out.append(h('div', { class: 'fail', text: errText(e) }));
    }
  };
  const openAsRequest = async (api) => {
    if (!last || lastKey !== key()) await run();
    if (!last) { setStatus('The message could not be decoded', 'error'); return; }
    if (last.error || !last.fields.length) { setStatus('Fix the message first: ' + (last.error || 'it has no fields'), 'error'); return; }
    const base = r || newRequest();
    const fields = last.fields.map((f) => {
      const v = useVars.checked && IMPORT_VARS[f.de];
      return { de: f.de, value: v && f.value.length === v[1] ? v[0] : f.value, enabled: true };
    });
    const de3 = last.fields.find((f) => f.de === 3);
    const nr = newRequest({
      name: `Imported ${last.mti}${de3 ? ' / ' + de3.value : ''}`,
      host: base.host,
      port: base.port,
      headerMode: last.header_len === 4 ? 'ascii4' : last.header_len === 2 ? 'binary2' : base.headerMode,
      connectTimeout: base.connectTimeout,
      timeout: base.timeout,
      mti: last.mti,
      fields,
      overrides: useOv.checked && r ? JSON.parse(JSON.stringify(r.overrides)) : [],
    });
    S.requests.push(nr);
    S.activeId = nr.id;
    save();
    renderList();
    buildDetail();
    schedulePreview();
    setStatus(`Imported ${last.mti} with ${fields.length} fields`, 'ok');
    api.close();
  };
  const body = h(
    'div',
    {},
    h('p', {
      text: importing
        ? 'Paste an ISO 8583 message (MTI, bitmap and fields, with or without a length header). It becomes a new request you can edit and send. The field layout of the selected request (including overrides) is used.'
        : 'Turn the text of an ISO 8583 message into its fields. The field layout of the selected request (including overrides) is used.',
    }),
    ta,
    h('div', { class: 'formrow' }, h('label', {}, h('input', { type: 'radio', name: 'dk', checked: true, onchange: () => { kind.v = 'ascii'; } }), 'Text as sent'), h('label', {}, h('input', { type: 'radio', name: 'dk', onchange: () => { kind.v = 'hex'; } }), 'Hex bytes'), h('label', {}, 'Length header', mode), h('label', {}, useOv, 'Use this request’s field spec')),
    h('div', { class: 'formrow' }, h('label', { title: 'DE 7, 11, 12, 13, 15 and 37 become {{gmt}}, {{stan}}, {{time}}, {{date}} and {{rrn}}, so each send gets fresh values' }, useVars, 'When opening as a request, use variables for STAN, date and time')),
    out,
  );
  dialog({
    title: importing ? 'Import an ISO 8583 message' : 'Decode a message',
    body,
    wide: true,
    actions: importing
      ? [{ label: 'Cancel' }, { label: 'Preview', left: true, keepOpen: true, run }, { label: 'Import as request', primary: true, keepOpen: true, run: (api) => { openAsRequest(api); } }]
      : [{ label: 'Close' }, { label: 'Open as request', left: true, keepOpen: true, run: (api) => { openAsRequest(api); } }, { label: 'Decode', primary: true, keepOpen: true, run }],
  });
  if (prefill) run();
}

const cmdImportIso = () => cmdDecode('', { importing: true });

function cmdExport() {
  const hasRules = Object.keys(S.catalog.mti).length || Object.keys(S.catalog.de).length || Object.keys(S.catalog.rc).length;
  const json = JSON.stringify(hasRules ? { requests: S.requests, catalog: S.catalog } : { requests: S.requests }, null, 2);
  const ta = h('textarea', { class: 'full', rows: 14, readonly: true });
  ta.value = json;
  dialog({ title: 'Export requests', body: [h('p', { text: 'All requests as JSON. Copy it to share or back it up.' }), ta], wide: true, actions: [{ label: 'Close' }, { label: 'Copy', primary: true, keepOpen: true, run: () => { copyText(json, 'Requests'); } }] });
}

function cmdImport() {
  const ta = h('textarea', { class: 'full', rows: 14, spellcheck: 'false', placeholder: '{ "requests": [ ... ] }' });
  const msg = h('p', { class: 'muted' });
  dialog({
    title: 'Import requests',
    body: [h('p', { text: 'Paste JSON exported from this app. Imported requests are added to the list. A raw ISO 8583 message is also accepted (or use File > Import ISO message).' }), ta, msg],
    wide: true,
    actions: [
      { label: 'Cancel' },
      {
        label: 'Import',
        primary: true,
        keepOpen: true,
        run: (api) => {
          const text = ta.value.trim();
          if (text && !/^[\[{]/.test(text)) {
            api.close();
            cmdDecode(text, { importing: true });
            return;
          }
          try {
            const data = JSON.parse(text);
            const list = Array.isArray(data) ? data : data.requests;
            if (!Array.isArray(list) || !list.length) throw new Error('no requests found in the JSON');
            const added = list.map((x) => Object.assign(newRequest(x), { id: uid() }));
            if (!Array.isArray(data) && data.catalog) {
              const c = normalizeCatalog(data.catalog);
              Object.assign(S.catalog.mti, c.mti);
              Object.assign(S.catalog.de, c.de);
              Object.assign(S.catalog.rc, c.rc);
            }
            S.requests.push(...added);
            S.activeId = added[0].id;
            save();
            renderList();
            buildDetail();
            schedulePreview();
            setStatus(`Imported ${added.length} request${added.length === 1 ? '' : 's'}`, 'ok');
            api.close();
          } catch (e) {
            msg.textContent = 'Could not import: ' + errText(e);
            msg.style.color = 'var(--log-error)';
            return false;
          }
        },
      },
    ],
  });
}

function cmdHelp() {
  const vars = [['{{stan}}', 'System trace number, 6 digits, counts up for every message sent'], ['{{gmt}}', 'GMT date and time, MMDDhhmmss (DE 7)'], ['{{time}}', 'Local time hhmmss (DE 12)'], ['{{date}}', 'Local date MMDD (DE 13, 15)'], ['{{year}}', 'Local year, 4 digits'], ['{{rrn}}', 'Retrieval reference: day of year + hhmm + last 5 digits of STAN (12 characters)']];
  const keys = [['Ctrl+Enter', 'Send'], ['Ctrl+N', 'New request'], ['Ctrl+D', 'Duplicate request'], ['Ctrl+L', 'Decode a message'], ['Ctrl+I', 'Import an ISO message as a request'], ['Esc', 'Close a dialog or menu']];
  dialog({
    title: 'Fields, variables and shortcuts',
    wide: true,
    body: [
      h('p', { text: 'A message is the MTI, a bitmap (generated for you) and the data elements you list. Fixed-length fields are padded automatically; variable fields get their length prefix (LL or LLL).' }),
      h('h3', { text: 'Variables in values' }),
      h('dl', {}, vars.map(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
      h('h3', { text: 'Shortcuts' }),
      h('dl', {}, keys.map(([k, v]) => [h('dt', {}, h('kbd', { text: k })), h('dd', { text: v })])),
      h('h3', { text: 'Response codes (DE 39)' }),
      h('dl', {}, allRcs().map((c) => [h('dt', { text: c.code }), h('dd', { text: c.text })])),
    ],
  });
}

function cmdQuickStart() {
  dialog({
    title: 'Quick start',
    body: [
      h('ol', {},
        h('li', { text: 'Select a request on the left, or press New (Ctrl+N).' }),
        h('li', { text: 'Connection tab: enter the host and port, and pick the length header the host expects. "Test connection" checks that the port is reachable.' }),
        h('li', { text: 'Fields tab: set the MTI and add data elements (DE). The bar under the title shows the exact bytes that will be sent.' }),
        h('li', { text: 'Session tab: choose whether to sign on first and whether to keep one connection open. Skip this if the host needs no logon.' }),
        h('li', { text: 'Press Send (Ctrl+Enter). The Response and Timeline tabs show what came back, or why nothing did.' }),
        h('li', { text: 'Got a message from a log? File > Import ISO message (Ctrl+I) turns it into a request; Decode (Ctrl+L) only shows its fields.' }),
      ),
      h('p', { class: 'muted', text: 'Values can use variables such as {{stan}} and {{gmt}}; see Help > Fields, variables and shortcuts. Requests are saved automatically; use File > Export to share them.' }),
    ],
  });
}


// ------------------------------------------------------------------------------------------
// Field names and rules (Help menu): bulk text editor, one line per MTI / data element
// ------------------------------------------------------------------------------------------

// <rules-core>
const RULE_KINDS = ['n', 'a', 'an', 'ans', 'b', 'z', 'xn'];
const LOOKS_LIKE_SPEC = /^(n|a|an|ans|b|z|xn)\s+(\.\.)?\d+/i;

function ruleSpecText(spec) {
  return spec.prefix ? `${spec.kind} ..${spec.max_len} ${'L'.repeat(spec.prefix)}` : `${spec.kind} ${spec.max_len}`;
}

/** "n 6", "ans ..999 LLL", "n ..19 LL" (LL / LLL optional: up to 99 means LL, more means LLL). */
function parseSpecText(t) {
  const m = /^([a-z]+)\s+(?:(\d+)|\.\.(\d+)(?:\s*(LL|LLL)(?:VAR)?)?)$/i.exec(t.trim());
  if (!m) return { error: `"${t}" is not a layout; use for example "n 6" or "ans ..999 LLL"` };
  const kind = m[1].toLowerCase();
  if (!RULE_KINDS.includes(kind)) return { error: `unknown type "${m[1]}" (use ${RULE_KINDS.join(', ')})` };
  const len = Number(m[2] != null ? m[2] : m[3]);
  if (!(len >= 1 && len <= 999)) return { error: `length ${len} is out of range (1-999)` };
  if (m[2] != null) return { kind, maxLen: len, prefix: 0 };
  const word = (m[4] || '').toUpperCase();
  if (word === 'LL' && len > 99) return { error: `"..${len} LL" does not fit in 2 digits, use LLL` };
  return { kind, maxLen: len, prefix: word === 'LLL' ? 3 : word === 'LL' ? 2 : len <= 99 ? 2 : 3 };
}

function parseRcText(text, d) {
  const map = {};
  const errors = [];
  for (const { n, line } of ruleLines(text)) {
    const parts = line.split(d).map((x) => x.trim());
    if (!/^[A-Za-z0-9]{2}$/.test(parts[0])) { errors.push(`Line ${n}: "${parts[0]}" is not a 2-character response code`); continue; }
    const text = parts.slice(1).join(d === '\t' ? ' ' : ` ${d} `).trim();
    if (!text) { errors.push(`Line ${n}: code ${parts[0]} has no text`); continue; }
    if (parts[0] in map) { errors.push(`Line ${n}: code ${parts[0]} appears twice`); continue; }
    map[parts[0]] = text;
  }
  return { map, errors };
}

const ruleJoin = (parts, d) => parts.join(d === '\t' ? '\t' : ` ${d} `);

function ruleLines(text) {
  return text.split('\n').map((raw, i) => ({ n: i + 1, line: raw.replace(/\r$/, '') })).filter((x) => x.line.trim() && !x.line.trim().startsWith('#'));
}

function parseMtiText(text, d) {
  const map = {};
  const errors = [];
  for (const { n, line } of ruleLines(text)) {
    const parts = line.split(d).map((x) => x.trim());
    if (!/^\d{4}$/.test(parts[0])) { errors.push(`Line ${n}: "${parts[0]}" is not a 4-digit MTI`); continue; }
    const name = parts.slice(1).join(d === '\t' ? ' ' : ` ${d} `).trim();
    if (!name) { errors.push(`Line ${n}: MTI ${parts[0]} has no name`); continue; }
    if (parts[0] in map) { errors.push(`Line ${n}: MTI ${parts[0]} appears twice`); continue; }
    map[parts[0]] = name;
  }
  return { map, errors };
}

function parseDeText(text, d) {
  const map = {};
  const errors = [];
  for (const { n, line } of ruleLines(text)) {
    const parts = line.split(d).map((x) => x.trim());
    if (!/^\d+$/.test(parts[0])) { errors.push(`Line ${n}: "${parts[0]}" is not a DE number`); continue; }
    const de = Number(parts[0]);
    if (de < 2 || de > 128) { errors.push(`Line ${n}: DE ${de} is out of range (2-128)`); continue; }
    if (de in map) { errors.push(`Line ${n}: DE ${de} appears twice`); continue; }
    const rest = parts.slice(1);
    if (!rest.length || !rest.join('')) { errors.push(`Line ${n}: DE ${de} has no name or layout`); continue; }
    const last = rest[rest.length - 1];
    const entry = {};
    let nameParts = rest;
    if (LOOKS_LIKE_SPEC.test(last) || rest.length === 1 && RULE_KINDS.includes(last.split(/\s+/)[0].toLowerCase()) && /\d/.test(last)) {
      const sp = parseSpecText(last);
      if (sp.error) { errors.push(`Line ${n}: ${sp.error}`); continue; }
      Object.assign(entry, sp);
      nameParts = rest.slice(0, -1);
    } else if (rest.length >= 2) {
      errors.push(`Line ${n}: the last column must be a layout such as "n 6" (got "${last}")`);
      continue;
    }
    const name = nameParts.join(d === '\t' ? ' ' : ` ${d} `).trim();
    if (name) entry.name = name;
    map[de] = entry;
  }
  return { map, errors };
}

/** Keep only what differs from the built-in table. */
function diffMti(map, builtin) {
  const out = {};
  for (const [k, v] of Object.entries(map)) if (v !== builtin[k]) out[k] = v;
  return out;
}

function diffDe(map, builtin) {
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    const b = builtin.get(Number(k));
    const c = {};
    if (v.name && (!b || v.name !== b.name)) c.name = v.name;
    if (v.kind && (!b || v.kind !== b.kind)) c.kind = v.kind;
    if (v.maxLen != null && (!b || v.maxLen !== b.max_len)) c.maxLen = v.maxLen;
    if (v.prefix != null && (!b || v.prefix !== b.prefix)) c.prefix = v.prefix;
    if (Object.keys(c).length) out[k] = c;
  }
  return out;
}

const serializeMti = (names, d) => Object.keys(names).sort().map((k) => ruleJoin([k, names[k]], d)).join('\n');
const serializeDe = (rows, d) => rows.map((r) => ruleJoin([r.de, r.name, ruleSpecText(r)], d)).join('\n');
// </rules-core>

const allDes = () => [...new Set([...SPEC.keys(), ...Object.keys(S.catalog.de).map(Number)])].filter((n) => n >= 2).sort((a, b) => a - b);

function allRcs() {
  const names = {};
  for (const c of RCS) names[c.code] = c.text;
  Object.assign(names, S.catalog.rc);
  return Object.keys(names).sort().map((code) => ({ code, text: names[code] }));
}

function currentMtiNames() {
  const names = Object.assign({}, MTI_NAMES, S.catalog.mti);
  return names;
}

function cmdRules() {
  const DELIMS = [[':', 'Colon  :'], ['|', 'Pipe  |'], [';', 'Semicolon  ;'], [',', 'Comma  ,'], ['\t', 'Tab']];
  const st = {
    d: DELIMS.some(([v]) => v === S.catalog.delimiter) ? S.catalog.delimiter : ':',
    tab: 'de',
  };
  st.mti = serializeMti(currentMtiNames(), st.d);
  st.de = serializeDe(allDes().map(baseSpec), st.d);
  st.rc = serializeMti(Object.fromEntries(allRcs().map((c) => [c.code, c.text])), st.d);
  const builtinMti = Object.assign({}, MTI_NAMES);
  const builtinRc = Object.fromEntries(RCS.map((c) => [c.code, c.text]));

  const ta = h('textarea', { class: 'full rules-ta', rows: 18, spellcheck: 'false', wrap: 'off' });
  const status = h('div', { class: 'rules-status' });
  const syntax = h('div', { class: 'hint' });
  const tabs = h('div', { class: 'tabs' });
  const delimSel = h('select', { 'aria-label': 'Column separator' }, DELIMS.map(([v, t]) => h('option', { value: v, text: t, selected: v === st.d })));

  const parseBoth = (d) => ({ m: parseMtiText(st.mti, d), e: parseDeText(st.de, d), c: parseRcText(st.rc, d) });

  const refresh = () => {
    const { m, e, c } = parseBoth(st.d);
    const byTab = { mti: m.errors, de: e.errors, rc: c.errors };
    const errors = byTab[st.tab];
    const other = Object.entries(byTab).filter(([k]) => k !== st.tab).flatMap(([, v]) => v);
    const changedMti = Object.keys(diffMti(m.map, builtinMti)).length;
    const changedDe = Object.keys(diffDe(e.map, SPEC)).length;
    const changedRc = Object.keys(diffMti(c.map, builtinRc)).length;
    status.replaceChildren();
    if (errors.length) {
      status.append(h('div', { class: 'err-line', text: errors.slice(0, 6).join('\n') + (errors.length > 6 ? `\n… and ${errors.length - 6} more` : '') }));
    } else if (other.length) {
      status.append(h('div', { class: 'err-line', text: `The other tab has ${other.length} problem${other.length === 1 ? '' : 's'}; fix it before saving.` }));
    } else {
      status.append(h('div', { class: 'muted', text: `Differs from the built-in table: ${changedDe} data element${changedDe === 1 ? '' : 's'}, ${changedMti} message type${changedMti === 1 ? '' : 's'}, ${changedRc} response code${changedRc === 1 ? '' : 's'}.` }));
    }
  };

  const showTab = () => {
    ta.value = st[st.tab];
    const sep = st.d === '\t' ? '⇥' : st.d;
    syntax.textContent = st.tab === 'rc'
      ? 'One line per response code (DE 39):  code  ' + sep + '  text        e.g.  00 ' + sep + ' Approved'
      : st.tab === 'mti'
      ? 'One line per message type:  MTI ' + sep + ' name.   Example: 0800 ' + sep + ' Network management request'
      : 'One line per data element:  DE ' + sep + ' name ' + sep + ' layout.   Layout: "n 6" (fixed), "ans ..999 LLL" or "n ..19 LL" (variable). Leave the layout out to keep the current one.';
    tabs.replaceChildren(
      ...[['de', 'Data elements (DE)'], ['mti', 'Message types (MTI)'], ['rc', 'Response codes (DE 39)']].map(([id, label]) => h('div', { class: 'tab' + (st.tab === id ? ' on' : ''), text: label, onclick: () => { st.tab = id; showTab(); } })),
    );
    refresh();
  };

  ta.addEventListener('input', () => { st[st.tab] = ta.value; refresh(); });
  delimSel.addEventListener('change', () => {
    const next = delimSel.value;
    const { m, e, c } = parseBoth(st.d);
    if (m.errors.length || e.errors.length || c.errors.length) {
      delimSel.value = st.d;
      status.replaceChildren(h('div', { class: 'err-line', text: 'Fix the problems first; the separator can only be changed when every line reads correctly.' }));
      return;
    }
    // re-write both texts with the new separator, keeping the pending edits
    const deRows = Object.entries(e.map).map(([de, v]) => {
      const b = baseSpec(de) || { name: '', kind: 'ans', max_len: 999, prefix: 3 };
      return { de, name: v.name || b.name, kind: v.kind || b.kind, max_len: v.maxLen != null ? v.maxLen : b.max_len, prefix: v.prefix != null ? v.prefix : b.prefix };
    }).sort((a, b) => a.de - b.de);
    st.de = serializeDe(deRows, next);
    st.mti = serializeMti(m.map, next);
    st.rc = serializeMti(c.map, next);
    st.d = next;
    showTab();
  });

  const body = [
    h('p', { text: 'Edit the names and layouts the app knows, all at once, like Postman\'s bulk edit. Changes apply to every request. A request\'s own Field spec tab still wins over these rules.' }),
    h('div', { class: 'rules-bar' }, h('label', { text: 'Column separator' }), delimSel, h('span', { class: 'grow' }), h('span', { class: 'muted', text: 'Lines starting with # are ignored. Removing a line restores the built-in value.' })),
    tabs,
    ta,
    syntax,
    status,
  ];

  dialog({
    title: 'Field names and rules',
    body,
    wide: true,
    actions: [
      {
        label: 'Reset to built-in',
        left: true,
        keepOpen: true,
        run: () => {
          st.mti = serializeMti(builtinMti, st.d);
          st.de = serializeDe([...SPEC.values()].sort((a, b) => a.de - b.de), st.d);
          st.rc = serializeMti(builtinRc, st.d);
          showTab();
        },
      },
      { label: 'Cancel' },
      {
        label: 'Save',
        primary: true,
        run: () => {
          const { m, e, c } = parseBoth(st.d);
          if (m.errors.length || e.errors.length || c.errors.length) { refresh(); return false; }
          S.catalog = { delimiter: st.d, mti: diffMti(m.map, builtinMti), de: diffDe(e.map, SPEC), rc: diffMti(c.map, builtinRc) };
          save();
          runPreview();
          renderEditor();
          renderResponse();
          renderList();
          setStatus('Field names and rules saved', 'ok');
        },
      },
    ],
  });
  showTab();
}

async function cmdAbout() {
  let version = '';
  try { version = await invoke('app_version'); } catch (_) { /* shown without a version */ }
  dialog({ title: 'About ISO8583 Workbench', body: [h('p', { class: 'about-version', text: 'ISO8583 Workbench' + (version ? ' ' + version : '') }), h('p', { text: 'Compose, send and decode ISO 8583 (1987) messages over TCP. ASCII encoding with hex bitmaps and decimal length prefixes.' })] });
}

const COMMANDS = {
  new: cmdNew,
  duplicate: cmdDuplicate,
  delete: cmdDelete,
  send: cmdSend,
  test: () => cmdTest(null),
  decode: () => cmdDecode(),
  'copy-text': cmdCopyText,
  'copy-hex': cmdCopyHex,
  'toggle-resp': cmdToggleResp,
};

document.querySelectorAll('#toolbar [data-cmd]').forEach((b) => b.addEventListener('click', () => COMMANDS[b.dataset.cmd]()));

// ------------------------------------------------------------------------------------------
// Menus and keyboard
// ------------------------------------------------------------------------------------------

function menuItems(name) {
  const themeItem = (id, label) => ({ label, check: true, checked: S.theme === id, run: () => { S.theme = id; save(); applyTheme(); } });
  switch (name) {
    case 'file':
      return [{ label: 'New request', key: 'Ctrl+N', run: cmdNew }, { label: 'Duplicate', key: 'Ctrl+D', run: cmdDuplicate, disabled: !cur() }, { label: 'Delete', run: cmdDelete, disabled: !cur(), danger: true }, { sep: true }, { label: 'Import ISO message…', key: 'Ctrl+I', run: cmdImportIso }, { label: 'Import JSON…', run: cmdImport }, { label: 'Export…', run: cmdExport }];
    case 'request':
      return [{ label: 'Send', key: 'Ctrl+Enter', run: cmdSend, disabled: !cur() }, { label: 'Test connection', run: () => cmdTest(null), disabled: !cur() }, { sep: true }, { label: 'Decode a message…', key: 'Ctrl+L', run: () => cmdDecode() }, { sep: true }, { label: 'Copy message as text', run: cmdCopyText }, { label: 'Copy message as hex', run: cmdCopyHex }];
    case 'view':
      return [themeItem('system', 'Theme: follow the system'), themeItem('light', 'Theme: light'), themeItem('dark', 'Theme: dark'), { sep: true }, { label: 'Show the message panel', check: true, checked: S.respOpen, run: cmdToggleResp }];
    default:
      return [{ label: 'Quick start', run: cmdQuickStart }, { label: 'Fields, variables and shortcuts', run: cmdHelp }, { label: 'Field names and rules…', run: cmdRules }, { sep: true }, { label: 'About', run: cmdAbout }];
  }
}

document.querySelectorAll('#menubar .menu').forEach((m) => {
  m.addEventListener('click', () => {
    if (m.classList.contains('open')) return closePopup();
    showPopup(m, menuItems(m.dataset.menu));
  });
  m.addEventListener('mouseenter', () => {
    if (openPopup && openPopup.anchor !== m) showPopup(m, menuItems(m.dataset.menu));
  });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (openPopup) return closePopup();
    const top = dialogs[dialogs.length - 1];
    if (top) top.close();
    return;
  }
  if (!(e.ctrlKey || e.metaKey) || dialogs.length) return;
  const k = e.key.toLowerCase();
  if (k === 'enter') { e.preventDefault(); cmdSend(); }
  else if (k === 'n') { e.preventDefault(); cmdNew(); }
  else if (k === 'd') { e.preventDefault(); cmdDuplicate(); }
  else if (k === 'l') { e.preventDefault(); cmdDecode(); }
  else if (k === 'i') { e.preventDefault(); cmdImportIso(); }
});

// Right-click anywhere on the editable area should not open the browser menu.
document.addEventListener('contextmenu', (e) => { if (!e.target.closest('input, textarea')) e.preventDefault(); });

// ------------------------------------------------------------------------------------------
// Start
// ------------------------------------------------------------------------------------------

async function init() {
  applyTheme();
  if (S.layout.leftW) document.documentElement.style.setProperty('--left-w', S.layout.leftW + 'px');
  if (S.layout.respH) document.documentElement.style.setProperty('--resp-h', S.layout.respH + 'px');
  document.querySelector('[data-cmd="toggle-resp"]').classList.toggle('on', S.respOpen);
  try {
    const rows = await invoke('spec_table');
    for (const row of rows) SPEC.set(row.de, row);
    RCS = await invoke('response_codes');
  } catch (e) {
    setStatus('Could not load the field table: ' + errText(e), 'error');
  }
  renderList();
  buildDetail();
  runPreview();
  refreshSession();
  setInterval(refreshSession, 5000);
}

init();
