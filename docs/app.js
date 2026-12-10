/* Order Desk Sandbox - single-page app.
   Sections: ERP (order entry), Mail (order inbox), CRM, Warehouse, Checks, Automation.
   All state lives on the local server (/api/db); every write reloads first so tabs don't clobber each other. */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (+n || 0).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const round2 = n => Math.round((+n || 0) * 100) / 100;
const pad = (n, w = 2) => String(n).padStart(w, '0');
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const nowISO = () => { const d = new Date(); return `${todayISO()}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const fmtDate = iso => { if (!iso) return ''; const [y, m, d] = iso.slice(0, 10).split('-'); return `${m}/${d}/${y}`; };
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

let db = null;
/* Two storage modes: the local Python server (shared by every tab), or - when the site is hosted
   as plain files such as GitHub Pages - this browser's own storage, seeded from seed.json. */
const LOCAL_KEY = 'odsb.db';
let memoryDb = null; // fallback when browser storage is blocked
const api = {
  mode: null,
  async detect() {
    if (this.mode) return this.mode;
    try { const r = await fetch('api/db', { cache: 'no-store' }); this.mode = r.ok && (r.headers.get('content-type') || '').includes('json') ? 'server' : 'static'; }
    catch { this.mode = 'static'; }
    return this.mode;
  },
  async seed() { return (await fetch('seed.json', { cache: 'no-store' })).json(); },
  async load() {
    if (await this.detect() === 'server') { db = await (await fetch('api/db', { cache: 'no-store' })).json(); return db; }
    let raw = null; try { raw = localStorage.getItem(LOCAL_KEY); } catch {}
    db = raw ? JSON.parse(raw) : memoryDb ? structuredClone(memoryDb) : await this.seed();
    return db;
  },
  async save() {
    if (await this.detect() === 'server') { await fetch('api/db', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(db) }); return; }
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(db)); } catch { memoryDb = structuredClone(db); }
  },
  async reset() {
    if (await this.detect() === 'server') { await fetch('api/reset', { method: 'POST' }); return; }
    try { localStorage.removeItem(LOCAL_KEY); } catch {} memoryDb = null;
  },
  // drop a new PO email into the Inbox (server endpoint, or the same thing done here)
  async addMail(msg) {
    if (await this.detect() === 'server') return (await fetch('api/mail', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msg) })).json();
    return mutate(d => {
      d.counters.mail += 1; const n = d.counters.mail;
      const mail = { id: `M${n}`, folder: 'Inbox', to: d.meta.orderDeskEmail, from: msg.from, fromName: msg.fromName || msg.from, date: nowISO(), subject: msg.subject, body: msg.body || '', attachments: [], threadId: `T${n}`, read: false };
      if (msg.po) { const po = { ...msg.po, id: `P${n}` }; d.poDocs.push(po); mail.attachments.push({ name: `PO_${po.poNo}.pdf`, poId: po.id }); }
      d.mail.push(mail); return mail;
    });
  },
};
async function mutate(fn) { await api.load(); const r = fn(db); await api.save(); return r; }
function log(kind, text) { db.activity.push({ at: nowISO(), kind, text }); }

/* ---------- lookups ---------- */
const cust = id => db.customers.find(c => c.id === id);
const item = id => db.items.find(i => i.id === id);
const addr = (c, id) => c?.addresses.find(a => a.id === id);
const addrText = a => a ? `${a.name}, ${a.line1}, ${a.city} ${a.prov} ${a.postal}` : '';
const so = id => db.salesOrders.find(s => s.id === id);
const ful = id => db.fulfillments.find(f => f.id === id);
const lineTotal = l => round2((+l.qty || 0) * (+l.price || 0));
function totals(doc) {
  let sub = 0, tax = 0;
  for (const l of doc.lines) { const t = lineTotal(l); sub += t; tax += t * (db.taxRates[l.tax] ?? 0); }
  return { sub: round2(sub), tax: round2(tax), total: round2(sub + tax) };
}
function shippedQty(soId, lineIdx, excludeId) {
  return db.fulfillments.filter(f => f.soId === soId && f.state === 'Pending' && f.id !== excludeId)
    .reduce((n, f) => n + f.lines.filter(l => l.soLine === lineIdx).reduce((a, l) => a + (+l.qty || 0), 0), 0);
}
function recomputeSoState(s) {
  if (!s || s.state === 'Closed' || s.state === 'Draft') return;
  const inv = s.lines.map((l, i) => ({ ordered: +l.qty || 0, shipped: shippedQty(s.id, i) }));
  const any = inv.some(x => x.shipped > 0), all = inv.every(x => x.shipped >= x.ordered);
  s.state = all && any ? 'Converted' : any ? 'Partially converted' : 'Pending';
}

/* ---------- UI helpers ---------- */
function toast(msg, ms = 2200) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, ms); }
async function busy(ms = 700) { $('#overlay').hidden = false; await sleep(ms); $('#overlay').hidden = true; }
function modal(title, bodyHtml, buttons) {
  const root = $('#modal-root');
  const order = [...buttons.keys()].sort((a, b) => (buttons[b].primary ? 1 : 0) - (buttons[a].primary ? 1 : 0));
  root.innerHTML = `<div class="modal-bg"><div class="modal" role="dialog" aria-label="${esc(title)}"><div class="mtools"><span>⧉</span><span>⤢</span><button class="linkbtn" data-x aria-label="Close">✕</button></div><h2>${esc(title)}</h2><div class="body"><div class="mcard">${bodyHtml}</div></div><footer>${order.map(i => `<button class="btn small ${buttons[i].primary ? 'primary' : ''}" data-mb="${i}" ${buttons[i].id ? `id="${buttons[i].id}"` : ''}>${esc(buttons[i].label)}</button>`).join('')}</footer></div></div>`;
  const close = () => root.innerHTML = '';
  $('[data-x]', root).onclick = close;
  buttons.forEach((b, i) => $(`[data-mb="${i}"]`, root).onclick = () => b.onClick ? b.onClick(close, $('.modal', root)) : close());
  return { root: $('.modal', root), close };
}
const REQ = '<i class="req">*</i>';
const field = (label, inner, cls = '') => `<div class="field ${cls}"><label>${label.endsWith(REQ) ? esc(label.slice(0, -REQ.length)) + REQ : esc(label)}</label>${inner}</div>`;

/* ---------- session (mirrors a real login: idle timeout + 2-step code) ---------- */
const SESSION_IDLE_MIN = 30;
function session() { try { return JSON.parse(localStorage.getItem('odsb.session') || 'null'); } catch { return null; } }
function touchSession() { const s = session(); if (s) { s.last = Date.now(); localStorage.setItem('odsb.session', JSON.stringify(s)); } }
function sessionValid() { const s = session(); return s && Date.now() - s.last < SESSION_IDLE_MIN * 60000; }

/* ---------- router ---------- */
const routes = [];
const route = (re, fn) => routes.push([re, fn]);
async function render() {
  const hash = location.hash.replace(/^#\/?/, '');
  await api.load();
  const app = $('#app');
  $('#modal-root').innerHTML = '';
  document.body.dataset.route = '';
  for (const [re, fn] of routes) {
    const m = hash.match(re);
    if (m) {
      const erp = /^(oe|erp|$)/.test(hash) || hash === '';
      if (erp && !sessionValid() && !hash.startsWith('login')) { renderLogin(app, hash); break; }
      if (erp) { touchSession(); if (app.innerHTML) { $('#overlay').hidden = false; await sleep(250); $('#overlay').hidden = true; } }
      await fn(app, ...m.slice(1).map(decodeURIComponent));
      break;
    }
  }
  document.body.dataset.route = hash || 'home';
  document.body.dataset.ready = String(Date.now());
}
window.addEventListener('hashchange', render);
window.addEventListener('DOMContentLoaded', render);
const go = h => { location.hash = h; };

// On the ERP screens the demo menu folds away into a small tab, so the screens read as the real system.
function demoBarOpen() { try { return localStorage.getItem('odsb.bar') === 'open'; } catch { return false; } }
function sandboxBar(active) {
  const l = (h, t, k) => `<a href="#/${h}" class="${active === k ? 'on' : ''}">${t}</a>`;
  if (active === 'erp' && !demoBarOpen()) return '<button class="demo-tab noprint" id="demo-open" title="Show the demo menu: mail, CRM, warehouse, SOP checks, automation">Demo ▸</button>';
  return `<div class="sbx noprint"><b>DEMO</b>${l('', 'ERP', 'erp')}${l('mail/Inbox', 'Mail', 'mail')}${l('crm', 'CRM', 'crm')}${l('wh', 'Warehouse', 'wh')}${l('desk', 'Desk', 'desk')}${l('checks', 'SOP checks', 'checks')}${l('bot', 'Automation', 'bot')}<span class="sp"></span>${active === 'erp' ? '<button id="demo-close" class="plain">Hide ▴</button>' : ''}<button id="sbx-reset">Reset data</button></div>`;
}
document.addEventListener('click', async e => {
  if (e.target.id === 'demo-open' || e.target.id === 'demo-close') {
    try { localStorage.setItem('odsb.bar', e.target.id === 'demo-open' ? 'open' : 'closed'); } catch {}
    render(); return;
  }
  if (e.target.id === 'sbx-reset') {
    modal('Reset sandbox data', '<p>Put every record back to the starting sample data? Anything entered in the sandbox is cleared.</p>', [
      { label: 'Cancel' },
      { label: 'Reset', primary: true, onClick: async close => { await api.reset(); close(); toast('Sandbox data reset'); render(); } },
    ]);
  }
  const menu = e.target.closest('.menu');
  $$('.menu.open').forEach(m => { if (m !== menu) m.classList.remove('open'); });
  if (menu && e.target.closest('.menu > button')) menu.classList.toggle('open');
  if (!e.target.closest('.convert-menu') && !e.target.closest('[data-convert]')) $$('.convert-menu').forEach(m => m.remove());
  const add = e.target.closest('[data-add]');
  if (add) { e.preventDefault(); e.stopPropagation(); menu?.classList.remove('open'); go(add.dataset.add.slice(1)); return; }
  if (menu && e.target.closest('.dd a[href]')) menu.classList.remove('open');
  if (e.target.closest('.dd a.off')) { e.preventDefault(); toast('Not part of this sandbox'); }
});

const ICON = {
  chat: '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M12 3C6.5 3 2 6.6 2 11c0 2.4 1.3 4.5 3.4 6L4.5 21l4.3-2.3c1 .3 2.1.4 3.2.4 5.5 0 10-3.6 10-8s-4.5-8.1-10-8.1z"/></svg>',
  help: '<svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="10" fill="currentColor"/><path fill="#fff" d="M12 6.5c-2 0-3.4 1.2-3.5 3h2c.1-.8.6-1.2 1.5-1.2.8 0 1.4.5 1.4 1.1 0 .6-.3.9-1.2 1.5-1 .6-1.5 1.3-1.4 2.6v.5h2v-.4c0-.7.2-1 1.2-1.6 1-.6 1.6-1.4 1.6-2.6 0-1.7-1.5-2.9-3.6-2.9zm-1.1 9h2.1v2h-2.1z"/></svg>',
  horn: '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M3 10v4h3l5 4V6L6 10H3zm13.5 2c0-1.8-1-3.3-2.5-4v8c1.5-.7 2.5-2.2 2.5-4zM14 3.2v2.1c2.9.9 5 3.5 5 6.7s-2.1 5.8-5 6.7v2.1c4-.9 7-4.5 7-8.8s-3-7.9-7-8.8z"/></svg>',
  user: '<svg viewBox="0 0 24 24" width="26" height="26"><circle cx="12" cy="12" r="11" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="9.5" r="3.6" fill="currentColor"/><path fill="currentColor" d="M5 19c1.5-3 4-4.3 7-4.3s5.5 1.3 7 4.3c-1.8 1.7-4.3 2.7-7 2.7S6.8 20.7 5 19z"/></svg>',
  star: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M12 2l3 7h7l-5.6 4.3L18.5 21 12 16.8 5.5 21l2.1-7.7L2 9h7z"/></svg>',
  home: '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M12 3L2 12h3v9h6v-6h2v6h6v-9h3z"/></svg>',
  search: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M9.5 3a6.5 6.5 0 015.2 10.4l5.4 5.4-1.4 1.4-5.4-5.4A6.5 6.5 0 119.5 3zm0 2a4.5 4.5 0 100 9 4.5 4.5 0 000-9z"/></svg>',
  mark: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M6 2h12v20l-6-4-6 4z"/></svg>',
  list: '<svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M3 5h2v2H3zm4 0h14v2H7zM3 11h2v2H3zm4 0h14v2H7zm-4 6h2v2H3zm4 0h14v2H7z"/></svg>',
  cal: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="currentColor" d="M7 2v2H5a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2V6a2 2 0 00-2-2h-2V2h-2v2H9V2zm-2 7h14v11H5zm2 2v2h2v-2zm4 0v2h2v-2zm4 0v2h2v-2zm-8 4v2h2v-2zm4 0v2h2v-2z"/></svg>',
  bin: '<svg viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4zm-3 5h12l-1 13H7zm4 2v9h1.5v-9zm3.5 0v9H15v-9z"/></svg>',
  clip: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M16.5 6v11.5a4 4 0 01-8 0V5a2.5 2.5 0 015 0v10.5a1 1 0 01-2 0V6H10v9.5a2.5 2.5 0 005 0V5a4 4 0 00-8 0v12.5a5.5 5.5 0 0011 0V6z"/></svg>',
};
function erpShell(inner, module = 'Order Entry') {
  return `${sandboxBar('erp')}
  <div class="erp-top"><span class="logos" aria-hidden="true"><i></i><i></i><i></i><i></i></span><span class="co">${esc(db.meta.company)}</span><span class="entity" id="entity-badge">${esc(db.meta.entity)} <small>⌄</small></span><span class="sp"></span><span class="ico">${ICON.chat}</span><span class="ico">${ICON.help}</span><span class="ico">${ICON.horn}</span><span class="ico avatar" title="${esc(db.meta.user)}">${ICON.user}</span></div>
  <nav class="erp-nav"><span class="ico">${ICON.star}</span><a class="home" href="#/" title="Home">${ICON.home}</a>
    <div class="menu mega" id="module-menu"><button type="button">${esc(module)}<span class="caret">⌄</span></button><div class="dd">
      <ul class="apps">${['Platform Services', 'Taxes', 'Reports', 'Company', 'Dashboards', 'General Ledger', 'Cash Management', 'Consolidation', 'Accounts Payable', 'Accounts Receivable', 'Order Entry', 'Purchasing', 'Inventory Control', 'Projects', 'Fixed Assets'].map(a => `<li class="${a === 'Order Entry' ? 'on' : ''}">${a}<span>›</span></li>`).join('')}</ul>
      <div class="mpanel"><div class="mtabs"><b>All</b><span>Setup</span><a class="ov">Overview ↗</a></div><div class="mcols">
        <div><a class="top" href="#/oe/customers" id="nav-customers"><i>⊕</i>Customers</a><a class="top" href="#/oe/items" id="nav-items"><i>⊕</i>Items</a>
          <h5>Transactions</h5>
          <div class="fly"><span>Quote<em>›</em></span><div class="flyout"><a class="off"><i>⊕</i>Sales Quote</a></div></div>
          <div class="fly"><span>Order<em>›</em></span><div class="flyout"><a href="#/oe/so" id="nav-so"><i data-add="#/oe/so/new">⊕</i>After Market Sales Order</a><a class="off"><i>⊕</i>Sales Order</a><a href="#/oe/wo" id="nav-wo"><i data-add="#/oe/wo/new">⊕</i>Work Order</a></div></div>
          <div class="fly"><span>Shipping<em>›</em></span><div class="flyout"><a href="#/oe/if" id="nav-if"><i>⊕</i>Inventory Fulfillment</a></div></div>
          <div class="fly"><span>Invoice<em>›</em></span><div class="flyout"><a class="off"><i>⊕</i>Sales Invoice</a></div></div>
          <div class="fly"><span>Return<em>›</em></span><div class="flyout"><a class="off"><i>⊕</i>Sales Return</a></div></div>
          <h5 class="mt">Fulfillment</h5></div>
        <div><h5>Other transaction activity</h5><a class="off">Post scheduled transactions</a><a class="off"><i>⊕</i>Recurring transactions</a><a href="#/oe/so">View transactions</a>
          <h5 class="mt">More</h5><a class="off">Email delivery logs</a><a href="#/oe/docs" id="nav-docs">Print or email documents</a><a class="off">New view email log</a></div>
        <div><h5>Custom views<em>›</em></h5><h5 class="mt">Reports</h5>${['Custom reports', 'Memorized reports', 'My stored reports', 'Backlog', 'Customer aging', 'Item profitability', 'Order analysis', 'Order Entry status', 'Sales analysis', 'Shipment history'].map(r => `<a class="off">${r}</a>`).join('')}</div>
      </div></div>
    </div></div>
    <span class="sp"></span><span class="srch">${ICON.search} Search</span><span class="ico">${ICON.mark}</span></nav>
  <main class="page">${inner}</main>
  <div class="erp-foot"><span><a>Privacy policy</a>&nbsp;&nbsp;&nbsp; Copyright © 2026 Clearwater Systems. Practice system with sample data only.</span><span class="brand"><b>clearwater</b><span>|</span>Order Desk</span></div>`;
}

/* ---------- login ---------- */
function renderLogin(app, returnTo) {
  const s = session();
  // Clearwater-branded sign-in. The password is only checked for being non-empty; it is never stored or sent.
  app.innerHTML = `${sandboxBar('erp')}<div class="login-page"><div class="login-card">
    <div class="login-brand" aria-label="Clearwater"><svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path fill="currentColor" d="M12 2C9 7 6 10.4 6 14a6 6 0 0012 0c0-3.6-3-7-6-12zm-2.6 12.6a.9.9 0 011.2.5 2.6 2.6 0 001.9 1.6.9.9 0 11-.4 1.8 4.4 4.4 0 01-3.2-2.7.9.9 0 01.5-1.2z"/></svg><span>clearwater</span></div>
    <h1>${s ? 'Your session timed out' : 'Sign in'}</h1>
    <p class="login-note"><b>Demo sign-in with sample data.</b> This is not a real login: don't enter a real password. Any user and password work.${s ? ` Sessions end after ${SESSION_IDLE_MIN} minutes without activity, the same way the live system does.` : ''}</p>
    <label for="lg-co">Company ID</label><input id="lg-co" value="clearwater-sandbox" autocomplete="off">
    <label for="lg-user">User ID</label><input id="lg-user" value="${esc(db.meta.user)}" autocomplete="off">
    <label for="lg-pass">Password</label><input id="lg-pass" type="password" value="" autocomplete="off">
    <div id="lg-step2" hidden><label for="lg-code">2-step verification code (sent to your phone)</label><input id="lg-code" inputmode="numeric" placeholder="6 digits" autocomplete="off"><p class="login-hint">Demo code: <b id="lg-hint"></b></p></div>
    <div id="lg-err" class="login-err" hidden></div>
    <button class="login-btn" id="lg-go">Sign in</button>
    <div class="login-links"><a>Forgot password?</a><a>Help</a></div>
  </div><p class="login-foot">Clearwater Order Desk · Practice system with sample data only · © 2026 Clearwater Systems</p></div>`;
  let code = null;
  $('#lg-go').onclick = () => {
    if (!code) {
      if (!$('#lg-pass').value) { $('#lg-err').hidden = false; $('#lg-err').textContent = 'Enter your password.'; return; }
      code = String(Math.floor(100000 + Math.random() * 900000));
      $('#lg-step2').hidden = false; $('#lg-hint').textContent = code; $('#lg-go').textContent = 'Verify'; $('#lg-code').focus();
      return;
    }
    if ($('#lg-code').value.trim() !== code) { $('#lg-err').hidden = false; $('#lg-err').textContent = 'That code is not correct.'; return; }
    localStorage.setItem('odsb.session', JSON.stringify({ user: $('#lg-user').value, last: Date.now() }));
    if (location.hash.replace(/^#\/?/, '') === returnTo) render(); else go('/' + returnTo);
  };
}

/* ---------- ERP home ---------- */
route(/^$/, app => {
  app.innerHTML = erpShell(`<div class="ptitle"><h1>Order Entry</h1></div>
  <div class="home-grid">
    <a href="#/oe/so"><h3>After Market Sales Order</h3><p>Add orders from customer POs, convert shipped orders.</p></a>
    <a href="#/oe/if"><h3>Inventory Fulfillment</h3><p>What shipped. Print or email packing slips.</p></a>
    <a href="#/oe/wo"><h3>Work orders</h3><p>Build instructions for tanks and socks.</p></a>
    <a href="#/oe/docs"><h3>Print or email documents</h3><p>Print drafts, such as partial-shipment copies.</p></a>
    <a href="#/oe/items"><h3>Items</h3><p>Item numbers, old item numbers, quantity on hand.</p></a>
    <a href="#/oe/customers"><h3>Customers</h3><p>Accounts, sub-accounts, addresses and terms.</p></a>
  </div>`);
});

/* ---------- list screens ---------- */
function likeMatch(val, pat) {
  pat = pat.trim(); if (!pat) return true;
  val = String(val ?? '').toLowerCase(); pat = pat.toLowerCase();
  if (pat.includes('%')) {
    const re = new RegExp('^' + pat.split('%').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return re.test(val);
  }
  return val.startsWith(pat);
}
const filterKey = k => `odsb.filter.${k}`;
function getFilters(k) { try { return JSON.parse(sessionStorage.getItem(filterKey(k)) || '{}'); } catch { return {}; } }
function setFilters(k, f) { try { sessionStorage.setItem(filterKey(k), JSON.stringify(f)); } catch {} }

function renderList(app, kind) {
  const isSO = kind === 'so';
  const docs = (isSO ? db.salesOrders : db.fulfillments).slice().sort((a, b) => (b.date + b.docNo).localeCompare(a.date + a.docNo));
  const C = {
    date: ['date', 'Date', d => fmtDate(d.date)], docNo: ['docNo', 'Document number', d => d.docNo], customerPO: ['customerPO', 'Customer PO number', d => d.customerPO],
    reference: ['reference', 'Reference number', d => d.reference], customer: ['customer', 'Customer name', d => cust(d.customerId)?.name || ''], type: ['type', 'Type', d => d.type], state: ['state', 'State', d => d.state],
  };
  // column order as the live list screens show them
  const cols = isSO ? [C.date, C.docNo, C.state, C.reference, C.customerPO, C.customer, C.type] : [C.date, C.docNo, C.customerPO, C.reference, C.customer, C.type, C.state];
  const f = getFilters(kind);
  const rows = docs.filter(d => cols.every(([k, , get]) => likeMatch(get(d), f[k] || '')));
  const title = isSO ? 'After Market Sales Order' : 'Inventory Fulfillment';
  const canEdit = d => d.state === 'Draft' || (isSO && d.state === 'Pending');
  app.innerHTML = erpShell(`<div class="ptitle list"><h1>Order Entry transactions: ${title}</h1>
    <a class="enh">Turn on enhanced list</a>${isSO ? '<button class="btn" id="btn-add">Add</button>' : ''}<button class="btn" id="btn-delete">Delete</button>${isSO ? '<button class="btn" id="btn-import">Import</button>' : '<button class="btn" id="btn-done">Done</button>'}<button class="btn" id="btn-export">Export <span class="caret">⌄</span></button></div>
  <div class="listbar"><b class="view">${esc(db.meta.user)} <small>▾</small></b><span class="mv">Manage views ▾</span><a class="lnk">Advanced filters</a><span class="sep">|</span><a class="lnk" id="clear-filters" href="javascript:void 0">Clear all filters</a></div>
  <div class="tbl-wrap" id="list-wrap"><div class="pager"><span class="pg on">1</span><span class="count" id="record-count">${rows.length ? `(1 - ${rows.length} of ${rows.length})` : '0 records'}</span></div>
  <table class="grid" id="list-table"><thead><tr><th class="ev"></th>${cols.map(c => `<th>${c[1]}${c[0] === 'date' ? ' <small>▲</small>' : ''}</th>`).join('')}<th></th><th></th><th class="del">Delete</th></tr>
  <tr class="filters"><td></td>${cols.map(([k, l]) => `<td><input data-filter="${k}" aria-label="Filter ${l}" value="${esc(f[k] || '')}"></td>`).join('')}<td></td><td></td><td class="del"><input type="checkbox" aria-label="Select all"></td></tr></thead>
  <tbody>${rows.map(d => `<tr data-id="${d.id}" data-docno="${esc(d.docNo)}">
    <td class="ev">${canEdit(d) ? `<a href="#/oe/${kind}/${d.id}/edit" data-act="edit">Edit</a>` : `<a class="off">Edit</a>`}<a href="#/oe/${kind}/${d.id}" data-act="view">View</a></td>
    ${cols.map(([k, , get]) => `<td data-col="${k}">${k === 'state' ? `<a href="#/oe/${kind}/${d.id}">${esc(get(d))}</a>` : esc(get(d))}</td>`).join('')}
    <td>${isSO && (d.state === 'Pending' || d.state === 'Partially converted') ? `<a href="javascript:void 0" data-convert="${d.id}">${d.state === 'Pending' ? 'Convert' : 'Convert by line'}</a>` : !isSO && d.state === 'Pending' ? `<a href="javascript:void 0" data-invoice="${d.id}">Convert</a>` : ''}</td>
    <td>${!isSO && d.state === 'Pending' ? `<a href="javascript:void 0" data-print="${d.id}">Print or email</a>` : isSO ? '<a class="off">Print or email</a>' : ''}</td>
    <td class="del"><input type="checkbox" data-del="${d.id}" aria-label="Select ${esc(d.docNo)} for delete"></td></tr>`).join('')}</tbody></table></div>`);
  $$('[data-filter]').forEach(inp => inp.addEventListener('keydown', async e => {
    if (e.key !== 'Enter') return;
    const nf = {}; $$('[data-filter]').forEach(i => { if (i.value.trim()) nf[i.dataset.filter] = i.value; });
    setFilters(kind, nf); $('#list-wrap').classList.add('loading'); await sleep(450); render();
  }));
  $('#clear-filters').onclick = () => { setFilters(kind, {}); render(); };
  if ($('#btn-add')) $('#btn-add').onclick = () => go('/oe/so/new');
  ['btn-import', 'btn-export'].forEach(id => $('#' + id) && ($('#' + id).onclick = () => toast('Not used in this process')));
  if ($('#btn-done')) $('#btn-done').onclick = () => go('/');
  $('#btn-delete').onclick = () => deleteSelected(kind);
  $$('[data-convert]').forEach(b => b.onclick = e => { e.preventDefault(); openConvertMenu(b, b.dataset.convert); });
  $$('[data-print]').forEach(b => b.onclick = e => { e.preventDefault(); openPrintEmail(b.dataset.print); });
  $$('[data-invoice]').forEach(b => b.onclick = e => { e.preventDefault(); toast('Converting to an invoice is done by accounting, outside this process'); });
}
route(/^oe\/so$/, app => renderList(app, 'so'));
route(/^oe\/if$/, app => renderList(app, 'if'));

function openConvertMenu(anchor, soId) {
  $$('.convert-menu').forEach(m => m.remove());
  const r = anchor.getBoundingClientRect();
  const m = document.createElement('div');
  m.className = 'convert-menu'; m.id = 'convert-menu';
  m.style.left = (r.left + scrollX - 60) + 'px'; m.style.top = (r.bottom + scrollY + 2) + 'px';
  m.innerHTML = `<button data-to="if">Inventory Fulfillment</button><button data-to="closeout">Sales Order Close-Out</button>`;
  document.body.appendChild(m);
  $('[data-to="if"]', m).onclick = () => { m.remove(); go(`/oe/convert/${soId}`); };
  $('[data-to="closeout"]', m).onclick = () => {
    m.remove();
    modal('Sales Order Close-Out', '<p>Close this sales order without shipping the remaining quantities?</p>', [
      { label: 'Cancel' },
      { label: 'Close out', primary: true, onClick: async close => { await mutate(d => { const s = d.salesOrders.find(x => x.id === soId); s.state = 'Closed'; s.closedAt = nowISO(); log('erp', `${s.docNo} closed out`); }); close(); render(); } },
    ]);
  };
}

function deleteSelected(kind) {
  const ids = $$('[data-del]:checked').map(c => c.dataset.del);
  if (!ids.length) return toast('Select a row to delete');
  modal('Delete', `<p>Delete ${ids.length} selected record(s)?</p>`, [
    { label: 'Cancel' },
    { label: 'Delete', primary: true, onClick: async close => {
      const err = await mutate(d => {
        for (const id of ids) {
          if (kind === 'so') {
            if (d.fulfillments.some(f => f.soId === id)) return 'A sales order with fulfillments cannot be deleted.';
            d.salesOrders = d.salesOrders.filter(s => s.id !== id);
          } else {
            const f = d.fulfillments.find(x => x.id === id);
            if (f.state === 'Pending') for (const l of f.lines) { const it = d.items.find(i => i.id === l.itemId); if (it?.inventory) it.onHand += +l.qty || 0; }
            d.fulfillments = d.fulfillments.filter(x => x.id !== id);
            const s = d.salesOrders.find(x => x.id === f.soId); db = d; recomputeSoState(s);
            d.activity.push({ at: nowISO(), kind: 'erp', text: `Fulfillment ${f.docNo} deleted` });
          }
        }
      });
      close(); if (err) toast(err, 3500); render();
    } },
  ]);
}

/* ---------- Print or email (packing slip) ---------- */
function openPrintEmail(fid, kind = 'if') {
  const isSO = kind === 'so';
  const f = isSO ? so(fid) : ful(fid), c = cust(f.customerId);
  const def = isSO ? 'Print' : (c?.slipDefault || 'Print');
  const { root, close } = modal('Print or email', `
    <div id="pe-form">
    <div class="field"><label>Delivery method</label>
      <label class="cb"><input type="checkbox" id="pe-print" ${def === 'Print' ? 'checked' : ''}> Print <span class="qmark" title="Sends the document to your printer">?</span></label>
      <label class="cb"><input type="checkbox" id="pe-email" ${def === 'Email' ? 'checked' : ''}> Email</label></div>
    <p><a href="#/print/${isSO ? 'so' : 'slip'}/${fid}" target="_blank" id="pe-preview">Preview the PDF attachment</a></p>
    <div id="pe-emailfields" ${def === 'Email' ? '' : 'hidden'}>
      ${field('To', `<input id="pe-to" value="${esc(c?.email || '')}">`)}
      ${field('Cc', `<input id="pe-cc" value="">`)}
      ${field('Bcc', `<input id="pe-bcc" value="">`)}
      ${field('Email template', `<input id="pe-template" list="pe-templates" placeholder="Type to search"><datalist id="pe-templates">${db.emailTemplates.map(t => `<option value="${esc(t.name)}">`).join('')}</datalist>`)}
      ${field('From: Name', `<input id="pe-fromname" value="${esc(db.meta.user)}">`)}
      ${field('From: Email address', `<input id="pe-fromemail" value="">`)}
    </div></div>`, [
    { label: 'Cancel', id: 'pe-cancel' },
    { label: 'OK', primary: true, id: 'pe-ok', onClick: async (close, m) => {
      const print = $('#pe-print').checked, email = $('#pe-email').checked;
      if (!print && !email) return toast('Choose Print or Email');
      const rec = { ifId: fid, docNo: f.docNo, at: nowISO(), print, email };
      if (email) Object.assign(rec, { to: $('#pe-to').value, cc: $('#pe-cc').value, bcc: $('#pe-bcc').value, template: $('#pe-template').value, fromName: $('#pe-fromname').value, fromEmail: $('#pe-fromemail').value });
      m.classList.add('busy'); await sleep(900);
      if (isSO) {
        await mutate(d => { const s = d.salesOrders.find(x => x.id === fid); if (print) { s.printedAt = nowISO(); d.printLog.push({ kind: 'so', id: fid, docNo: s.docNo, page: 1, at: nowISO() }); } d.activity.push({ at: nowISO(), kind: 'erp', text: `${s.docNo} ${[print && 'page 1 printed', email && 'emailed to ' + rec.to].filter(Boolean).join(', ')}` }); });
        close(); toast(print ? 'Sales order sent to printer' : 'Sales order sent'); render(); return;
      }
      await mutate(d => { d.slipLog.push(rec); d.activity.push({ at: nowISO(), kind: 'erp', text: `Packing slip ${f.docNo}: ${[print && 'printed', email && 'emailed to ' + rec.to].filter(Boolean).join(', ')}` }); });
      close(); toast(email ? 'Packing slip sent' : 'Packing slip sent to printer'); render();
    } },
  ]);
  const sync = () => { $('#pe-emailfields', root).hidden = !$('#pe-email', root).checked; };
  $('#pe-email', root).onchange = sync;
  $('#pe-template', root).addEventListener('change', () => {
    const v = $('#pe-template', root).value.trim();
    const t = db.emailTemplates.find(x => x.name === v || x.id === v);
    if (!t) return;
    $('#pe-template', root).value = t.name; $('#pe-to', root).value = t.to; $('#pe-cc', root).value = t.cc; $('#pe-fromname', root).value = t.fromName; $('#pe-fromemail', root).value = t.fromEmail;
  });
}

/* ---------- document form (sales order + fulfillment) ---------- */
let form = null; // working copy of the document being edited

function blankSO() {
  return { id: null, docNo: '', type: 'After Market Sales Order', date: todayISO(), customerId: '', billTo: '', shipTo: '', capitalJob: '', terms: 'Net 30', dueDate: addDays(todayISO(), 30),
    reference: '', message: '', shipVia: '', attachments: [], currency: 'CAD', exRateType: 'Daily Rate', customerPO: '', workOrderNo: '', shipping: {}, held: false,
    lines: [{ itemId: '', desc: '', qty: '', unit: '', price: '', tax: 'ON HST' }], state: 'Draft' };
}

route(/^oe\/so\/new$/, app => { form = blankSO(); renderForm(app, 'so', 'edit'); });
route(/^oe\/so\/([^/]+)\/edit$/, (app, id) => { form = structuredClone(so(id)); renderForm(app, 'so', 'edit'); });
route(/^oe\/so\/([^/]+)$/, (app, id) => { form = structuredClone(so(id)); renderForm(app, 'so', 'view'); });
route(/^oe\/if\/([^/]+)\/edit$/, (app, id) => { form = structuredClone(ful(id)); renderForm(app, 'if', 'edit'); });
route(/^oe\/if\/([^/]+)$/, (app, id) => { form = structuredClone(ful(id)); renderForm(app, 'if', 'view'); });
route(/^oe\/convert\/([^/]+)$/, (app, soId) => {
  const s = so(soId);
  if (!s || !['Pending', 'Partially converted'].includes(s.state)) { app.innerHTML = erpShell('<div class="banner err">This sales order cannot be converted.</div>'); return; }
  form = { ...structuredClone(s), id: null, soId, type: 'Inventory Fulfillment', convertedFrom: `After Market Sales Order-${s.docNo}`, date: todayISO(), state: 'Draft',
    shipping: { ...(s.shipping || {}), tracking: '', shippedDate: '' },
    lines: s.lines.map((l, i) => ({ ...l, soLine: i, qty: Math.max(0, (+l.qty || 0) - shippedQty(soId, i)) })).filter(l => l.qty > 0) };
  form.dueDate = addDays(form.date, db.terms[form.terms] ?? 30);
  renderForm(app, 'if', 'edit');
});

function renderForm(app, kind, mode) {
  const isSO = kind === 'so', ro = mode === 'view';
  if (renderForm.doc !== form) { renderForm.doc = form; lineRow.open = new Set(); }
  if (ro) return renderView(app, kind);
  const d = form, c = cust(d.customerId), t = totals(d);
  const title = isSO ? 'After Market Sales Order' : 'Inventory Fulfillment';
  const dis = ro ? 'disabled' : '';
  const addrOpts = (sel) => `<option value=""></option>` + (c?.addresses || []).map(a => `<option value="${a.id}" data-type="${esc(a.type)}" data-addr="${esc(addrText(a))}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}${a.type === 'Shipping' ? '' : ' '}</option>`).join('');
  const sh = d.shipping || {};
  const shipOpen = !!sessionStorage.getItem('odsb.shipopen') || !!(sh.tracking || sh.shippedDate);
  const req = '<i class="req">*</i>';
  const addrBlock = id => { const a = addr(c, id); return a ? `<div class="addr">${esc(a.line1)}<br>${esc(a.city)}, ${esc(a.prov)} ${esc(a.postal)} Canada${a.type === 'Billing' && c.email ? `<br><a>${esc(c.email)}</a>` : ''}</div>` : ''; };
  const dateIn = (id, v, extra = '') => `<span class="dt"><input type="date" ${id} value="${esc(v || '')}" ${dis} ${extra}>${ICON.cal}</span>`;
  app.innerHTML = erpShell(`<div class="formpage">
  <div class="ftitle"><span class="lic">${ICON.list}</span><h1>${title}</h1>
    ${ro ? `${(isSO && (d.state === 'Pending' || d.state === 'Draft')) || (!isSO && d.state === 'Draft') ? '<button class="btn" id="btn-edit">Edit</button>' : ''}${isSO ? '<button class="btn" id="btn-print">Print</button>' : ''}<button class="btn" id="btn-done">Done</button>`
      : `<button class="btn" id="btn-post">Post</button><button class="btn" id="btn-draft">Draft</button><button class="btn" id="btn-cancel">Cancel</button>`}
    <div class="menu" id="more-actions"><button type="button" class="btn">More actions <span class="caret">⌄</span></button><div class="dd" style="right:0;left:auto">
      ${d.state === 'Draft' ? '<a href="javascript:void 0" id="ma-postnew">Post &amp; new</a><a href="javascript:void 0" id="ma-postprint">Post &amp; print</a><a href="javascript:void 0" id="ma-draftcont">Draft &amp; continue</a>' : '<a href="javascript:void 0" id="ma-postcont">Post &amp; continue</a>'}
      ${d.id ? '<a href="javascript:void 0" class="off">View as PDF</a><a href="javascript:void 0" class="off">View audit trail</a>' : '<a href="javascript:void 0" class="off">Copy from</a>'}
      <a href="javascript:void 0" class="off">Edit Entries layout</a><a href="javascript:void 0" class="off">Table size</a>
    </div></div></div>
  <div class="vtabs"><a class="on">Transaction</a><a class="dis">History</a></div>
  <div id="form-msg"></div>
  <div class="card summary" id="summary">
    <div><span>Transaction date</span>${fmtDate(d.date)}</div><div><span>Date due</span>${fmtDate(d.dueDate)}</div>
    <div><span>Item totals</span><b id="sum-sub">${money(t.sub)}</b></div><div><span>Subtotals</span><b id="sum-tax">${money(t.tax)}</b></div>
    <div><span>Transaction total</span><b id="sum-total">${money(t.total)}</b></div>
    <div><span>Transaction status</span>${d.state === 'Draft' && !d.id ? '--' : esc(d.state)}${d.held ? ' · Held' : ''}</div></div>
  <section class="card"><div class="cols3">
    <div>
      ${field('Date' + req, dateIn('id="f-date"', d.date))}
      ${field('Customer' + req, ro ? `<div class="ro"><a id="f-customer-link">${esc(c ? `${c.id}--${c.name}` : '')}</a></div><input id="f-customer" type="hidden" value="${esc(c ? `${c.id}--${c.name}` : '')}">`
        : `<div class="combo"><input id="f-customer" readonly value="${esc(c ? `${c.id}--${c.name}` : '')}" ${isSO ? '' : 'class="lnk"'}>${isSO ? '<button id="f-customer-pick" type="button" aria-label="Find customer">⌄</button>' : ''}</div>`)}
      ${field('Capital Job', `<select id="f-capjob" ${dis}><option></option></select>`)}
      ${field('Document number' + req, `<input id="f-docno" value="${esc(d.docNo)}" ${isSO || ro ? 'readonly' : ''}>`)}
      ${isSO ? '' : field('Converted from', `<div class="ro" id="f-convfrom-text">${esc(d.convertedFrom || '')}</div><input type="hidden" id="f-convfrom" value="${esc(d.convertedFrom || '')}">`)}
    </div>
    <div>${field('Bill to' + req, `<select id="f-billto" ${dis}>${addrOpts(d.billTo)}</select>`)}${addrBlock(d.billTo)}</div>
    <div>${field('Ship to' + req, `<select id="f-shipto" ${dis}>${addrOpts(d.shipTo)}</select>`)}${addrBlock(d.shipTo)}</div>
  </div></section>
  <section class="card"><div class="cols3">
    <div>
      ${field('Payment terms', `<select id="f-terms" ${dis}>${Object.keys(db.terms).map(k => `<option ${k === d.terms ? 'selected' : ''}>${k}</option>`).join('')}</select>`)}
      ${field('Due date' + req, `<span class="dt"><input id="f-duedate" readonly value="${fmtDate(d.dueDate)}">${ICON.cal}</span>`)}
      ${field('Reference', `<input id="f-ref" value="${esc(d.reference)}" ${dis}>`)}
      ${field('Message', `<textarea id="f-message" rows="1" ${dis}>${esc(d.message)}</textarea>`)}
      ${isSO ? field('Work order number', `<input id="f-wono" value="${esc(d.workOrderNo)}" ${dis}>${ro ? '' : ' <a href="#/oe/wo/new" target="_blank" id="f-wo-link" class="small-link">Work order</a>'}`) : ''}
    </div>
    <div>
      ${field('Shipping method', `<select id="f-shipvia" ${dis}><option value=""></option>${db.shipMethods.map(s => `<option ${s === d.shipVia ? 'selected' : ''}>${s}</option>`).join('')}</select>`)}
      ${field('Attachment', `<div class="combo att"><div class="chips" id="f-attachments">${d.attachments.map(a => `<span title="${esc(a.name)}">${esc(a.name)}</span>`).join('')}</div>${ro ? '' : `<button id="f-attach" type="button" aria-label="Add attachment">${ICON.clip}</button>`}</div>`)}
      ${field('Txn currency', `<div class="ro">${esc(d.currency)}</div>`)}
      ${field('Exchange rate date', dateIn('', d.date, 'readonly'))}
    </div>
    <div>
      ${field('Exchange rate type', `<select disabled><option>${esc(d.exRateType)}</option></select>`)}
      ${field('Exchange rate', '<input readonly>')}
      ${field('Customer PO number', `<input id="f-custpo" value="${esc(d.customerPO)}" ${dis}>`)}
    </div>
  </div></section>
  <section class="card"><h3 class="toggle" id="ship-toggle"><span class="chev">${shipOpen ? '⌄' : '›'}</span> Shipping dates</h3>
    <div class="cols3" id="ship-body" ${shipOpen ? '' : 'hidden'}>
      <div>${[['needBy', 'Need by date'], ['shipBy', 'Ship by date'], ['cancelAfter', 'Cancel after date']].map(([k, l]) => field(l, dateIn(`data-ship="${k}"`, sh[k]))).join('')}</div>
      <div>${[['dnsBefore', 'Do not ship before date'], ['dnsAfter', 'Do not ship after date'], ['serviceDate', 'Service delivery date']].map(([k, l]) => field(l, dateIn(`data-ship="${k}"`, sh[k]))).join('')}</div>
      <div>${isSO ? '' : field('Tracking number', `<textarea id="f-tracking" rows="2" ${dis}>${esc(sh.tracking || '')}</textarea>`) + field('Shipped date', dateIn('id="f-shipped"', sh.shippedDate))}</div>
    </div></section>
  <section class="card"><h3>Entries <a class="small-link">Show defaults</a></h3><div class="tbl-wrap"><table class="entries" id="entries"><thead><tr><th class="h"></th><th class="n"></th><th>Item ID<i class="req">*</i></th><th>Warehouse</th><th>Conversion type</th><th class="num">Quantity<i class="req">*</i></th><th class="num">Quantity on hand</th><th>Unit</th><th class="num">Price<i class="req">*</i></th><th class="num">Base price</th><th class="num">Extended price</th><th class="num">Extended base price</th><th></th></tr></thead>
    <tbody>${d.lines.map((l, i) => lineRow(l, i, ro)).join('')}</tbody>
    <tfoot><tr><td></td><td></td><td>Total</td><td colspan="7"></td><td class="num" id="ent-total">${money(t.sub)}</td><td class="num" id="ent-totalb">${money(t.sub)}</td><td></td></tr></tfoot></table></div>
    ${ro ? '' : '<button class="btn small" id="add-line" type="button">+ Add line</button>'}
    <datalist id="item-list">${db.items.map(it => `<option value="${it.id}">${esc(it.id)}--${esc(it.name)}</option>`).join('')}</datalist></section></div>`);

  // wiring
  $('#ship-toggle').onclick = () => { const b = $('#ship-body'); b.hidden = !b.hidden; $('#ship-toggle .chev').textContent = b.hidden ? '›' : '⌄'; try { b.hidden ? sessionStorage.removeItem('odsb.shipopen') : sessionStorage.setItem('odsb.shipopen', '1'); } catch {} };

  const msg = (html, cls = 'err') => { $('#form-msg').innerHTML = html ? `<div class="banner ${cls}">${html}</div>` : ''; if (html) scrollTo(0, 0); };
  const recalc = () => { const t2 = totals(form); $('#sum-sub').textContent = money(t2.sub); $('#sum-tax').textContent = money(t2.tax); $('#sum-total').textContent = money(t2.total); $('#ent-total').textContent = money(t2.sub); $('#ent-totalb').textContent = money(t2.sub); d.lines.forEach((l, i) => { $$(`[data-ext="${i}"],[data-extb="${i}"]`).forEach(e => e.textContent = money(lineTotal(l))); }); };
  $('#f-date').onchange = e => { form.date = e.target.value; form.dueDate = addDays(form.date, db.terms[form.terms] ?? 30); $('#f-duedate').value = fmtDate(form.dueDate); };
  $('#f-terms').onchange = e => { form.terms = e.target.value; form.dueDate = addDays(form.date, db.terms[form.terms] ?? 30); $('#f-duedate').value = fmtDate(form.dueDate); };
  $('#f-billto').onchange = e => form.billTo = e.target.value;
  $('#f-shipto').onchange = e => form.shipTo = e.target.value;
  const bind = (id, key) => $(id) && $(id).addEventListener('input', e => form[key] = e.target.value);
  bind('#f-capjob', 'capitalJob'); bind('#f-ref', 'reference'); bind('#f-custpo', 'customerPO'); bind('#f-message', 'message'); bind('#f-wono', 'workOrderNo'); bind('#f-docno', 'docNo');
  $('#f-shipvia').onchange = e => form.shipVia = e.target.value;
  $$('[data-ship]').forEach(inp => inp.addEventListener('input', e => { form.shipping[inp.dataset.ship] = e.target.value; }));
  $('#f-tracking') && $('#f-tracking').addEventListener('input', e => form.shipping.tracking = e.target.value);
  $('#f-shipped') && $('#f-shipped').addEventListener('input', e => form.shipping.shippedDate = e.target.value);
  $('#f-customer-pick') && ($('#f-customer-pick').onclick = () => openCustomerPicker(cid => {
    const cc = cust(cid); const bill = cc.addresses.find(a => a.type === 'Billing') || cc.addresses[0];
    Object.assign(form, { customerId: cid, billTo: bill?.id || '', shipTo: bill?.id || '', terms: cc.terms });
    form.dueDate = addDays(form.date, db.terms[form.terms] ?? 30);
    renderForm(app, kind, mode);
  }));
  $('#f-attach').onclick = () => openAttach(name => { form.attachments.push({ name }); renderForm(app, kind, mode); });
  $('#add-line').onclick = () => { form.lines.push({ itemId: '', desc: '', qty: '', unit: '', price: '', tax: 'ON HST' }); renderForm(app, kind, mode); };
  const tb = $('#entries tbody');
  const lineOf = el => +(el.dataset.l ?? el.closest('tr').dataset.line);
  tb.addEventListener('input', e => {
    const k = e.target.dataset.k; if (!k || k === 'itemId') return;
    const i = lineOf(e.target);
    form.lines[i][k] = e.target.value; if (k === 'qty' || k === 'price') recalc();
  });
  tb.addEventListener('change', e => {
    const k = e.target.dataset.k; if (!k) return;
    const i = lineOf(e.target);
    if (k === 'tax') { form.lines[i].tax = e.target.value; recalc(); }
    if (k === 'itemId') {
      const v = e.target.value.split('--')[0].trim(); const it = item(v);
      if (!it) { form.lines[i].itemId = v; msg(v ? `Item ${esc(v)} was not found. Enter a valid Item ID.` : ''); return; }
      msg('');
      Object.assign(form.lines[i], { itemId: it.id, desc: it.name, unit: it.unit, price: it.price, qty: form.lines[i].qty || 1 });
      tb.querySelector(`tr[data-dline="${i}"]`)?.remove();
      e.target.closest('tr').outerHTML = lineRow(form.lines[i], i, false); recalc();
    }
  });
  tb.addEventListener('click', e => {
    const det = e.target.closest('[data-details]');
    if (det) { const i = +det.dataset.details, r = tb.querySelector(`tr[data-dline="${i}"]`); r.hidden = !r.hidden; r.hidden ? lineRow.open.delete(i) : lineRow.open.add(i); return; }
    const add = e.target.closest('[data-addafter]');
    if (add) { form.lines.splice(+add.dataset.addafter + 1, 0, { itemId: '', desc: '', qty: '', unit: '', price: '', tax: 'ON HST' }); renderForm(app, kind, mode); return; }
    const b = e.target.closest('[data-rm]'); if (!b) return;
    form.lines.splice(+b.dataset.rm, 1); if (!form.lines.length) form.lines.push({ itemId: '', desc: '', qty: '', unit: '', price: '', tax: 'ON HST' });
    renderForm(app, kind, mode);
  });
  $('#btn-cancel').onclick = () => go(isSO ? '/oe/so' : '/oe/if');
  $('#btn-draft').onclick = () => saveDoc(kind, 'Draft', msg);
  $('#btn-post').onclick = () => saveDoc(kind, 'Post', msg);
  $('#ma-postnew') && ($('#ma-postnew').onclick = () => saveDoc(kind, 'Post', msg, 'new'));
  $('#ma-postprint') && ($('#ma-postprint').onclick = () => saveDoc(kind, 'Post', msg, 'print'));
  $('#ma-draftcont') && ($('#ma-draftcont').onclick = () => saveDoc(kind, 'Draft', msg, 'continue'));
  $('#ma-postcont') && ($('#ma-postcont').onclick = () => saveDoc(kind, 'Post', msg, 'continue'));
}

/* View mode: every field shown as read-only text ("--" when empty), as the live system does */
function renderView(app, kind) {
  const isSO = kind === 'so', d = form, c = cust(d.customerId), t = totals(d), sh = d.shipping || {};
  const title = `${isSO ? 'After Market Sales Order' : 'Inventory Fulfillment'}-${d.docNo}`;
  const v = (label, val, link) => `<div class="vf"><label>${esc(label)}</label><div>${val === '' || val == null ? '--' : link ? `<a>${esc(val)}</a>` : esc(val)}</div></div>`;
  const addrV = id => { const a = addr(c, id); return a ? `<a>${esc(a.name)}</a><div class="addr">${esc(a.line1)}<br>${esc(a.city)}, ${esc(a.prov)} ${esc(a.postal)} Canada</div>` : '--'; };
  const canEdit = (isSO && (d.state === 'Pending' || d.state === 'Draft')) || (!isSO && d.state === 'Draft');
  const canConvert = isSO && ['Pending', 'Partially converted'].includes(d.state);
  const tab = sessionStorage.getItem('odsb.viewtab') === 'history' ? 'history' : 'txn';
  const hist = db.activity.filter(a => a.text.includes(d.docNo)).slice().reverse();
  app.innerHTML = erpShell(`<div class="formpage">
  <div class="ftitle"><span class="lic">${ICON.list}</span><h1>${esc(title)}</h1>
    <button class="btn" id="btn-print">Print or email</button>${canEdit ? '<button class="btn" id="btn-edit">Edit</button>' : ''}<button class="btn" id="btn-done">Done</button>
    <div class="menu" id="more-actions"><button type="button" class="btn">More actions <span class="caret">⌄</span></button><div class="dd" style="right:0;left:auto">
      ${canConvert ? '<div class="fly"><span>Convert to<em>›</em></span><div class="flyout left"><a href="javascript:void 0" id="ma-convert-if">Inventory Fulfillment</a></div></div>' : ''}
      <a href="javascript:void 0" class="off">View as PDF</a><a href="javascript:void 0" class="off">View as XML</a><a href="javascript:void 0" class="off">View audit trail</a><a href="javascript:void 0" class="off">Repeat</a><a href="javascript:void 0" class="off">Copy to</a>
    </div></div></div>
  <div class="vtabs"><a data-vtab="txn" class="${tab === 'txn' ? 'on' : ''}">Transaction</a><a data-vtab="history" class="${tab === 'history' ? 'on' : ''}">History</a></div>
  <div id="form-msg"></div>
  ${tab === 'history' ? `<section class="card"><h3>History</h3><table class="entries"><thead><tr><th>Date</th><th>Activity</th></tr></thead><tbody>${hist.map(a => `<tr><td>${esc(a.at.replace('T', ' '))}</td><td>${esc(a.text)}</td></tr>`).join('') || '<tr><td colspan="2">--</td></tr>'}</tbody></table>
    <div class="cols3" style="margin-top:14px"><div>${v('Printed', d.printedAt ? 'Yes' : 'No')}</div><div>${v('Last delivered date', d.printedAt ? fmtDate(d.printedAt) : '')}</div><div>${v('Last delivered by', d.printedAt ? db.meta.user : '')}</div></div></section>` : `
  <div class="card summary-wrap"><div class="sumhead">${esc(c?.name || '')} (${esc(c?.id || '')})</div><div class="summary" id="summary">
    <div><span>Transaction date</span>${fmtDate(d.date)}</div><div><span>Date due</span>${fmtDate(d.dueDate)}</div>
    <div><span>Item totals</span><b id="sum-sub">${money(t.sub)}</b></div><div><span>Subtotals</span><b id="sum-tax">${money(t.tax)}</b></div>
    <div><span>Transaction total</span><b id="sum-total">${money(t.total)}</b></div><div><span>Transaction status</span>${esc(d.state)}${d.held ? ' · Held' : ''}</div></div></div>
  <section class="card"><div class="cols3">
    <div>${v('Date', fmtDate(d.date))}${v('Customer', c ? `${c.id}--${c.name}` : '', true)}${v('Capital Job', d.capitalJob)}${v('Document number', d.docNo)}${isSO ? '' : v('Converted from', d.convertedFrom, true)}</div>
    <div class="vf"><label>Bill to</label>${addrV(d.billTo)}</div>
    <div class="vf"><label>Ship to</label>${addrV(d.shipTo)}</div>
  </div></section>
  <section class="card"><div class="cols3">
    <div>${v('Payment terms', d.terms, true)}${v('Due date', fmtDate(d.dueDate))}${v('Reference', d.reference)}${v('Message', d.message)}${v('Shipping method', d.shipVia)}</div>
    <div>${v('Attachment', d.attachments.map(a => a.name).join('; '), !!d.attachments.length)}${v('Txn currency', d.currency)}${v('Exchange rate date', fmtDate(d.date))}${isSO ? v('Work order number', d.workOrderNo) : ''}</div>
    <div>${v('Exchange rate type', d.exRateType)}${v('Exchange rate', '1.00')}${v('State', d.state)}${v('Customer PO number', d.customerPO)}</div>
  </div></section>
  <section class="card"><h3 class="toggle" id="ship-toggle"><span class="chev">›</span> Shipping dates</h3><div class="cols3" id="ship-body" hidden>
    <div>${v('Need by date', fmtDate(sh.needBy))}${v('Ship by date', fmtDate(sh.shipBy))}${v('Cancel after date', fmtDate(sh.cancelAfter))}</div>
    <div>${v('Do not ship before date', fmtDate(sh.dnsBefore))}${v('Do not ship after date', fmtDate(sh.dnsAfter))}${v('Service delivery date', fmtDate(sh.serviceDate))}</div>
    <div>${isSO ? '' : v('Tracking number', sh.tracking) + v('Shipped date', fmtDate(sh.shippedDate))}</div></div></section>
  <section class="card"><h3>Entries</h3><div class="tbl-wrap"><table class="entries view" id="entries"><thead><tr><th class="n"></th><th>Item ID</th><th>Item description</th><th>Memo</th><th class="num">Quantity</th><th class="num">Quantity on hand</th><th>Unit</th><th class="num">Price</th><th class="num">Extended price</th><th>Tax</th><th>Warehouse</th></tr></thead>
    <tbody>${d.lines.map((l, i) => { const it = item(l.itemId); return `<tr data-line="${i}"><td class="n">${i + 1}</td><td><a>${esc(l.itemId)}--${esc(it?.oldId || it?.name.slice(0, 10) || '')}</a></td><td>${esc(l.desc)}</td><td>--</td><td class="num">${(+l.qty).toFixed(2)}</td><td class="num">${it?.onHand == null ? '--' : (+it.onHand).toFixed(2)}</td><td>${esc(l.unit)}</td><td class="num">${(+l.price).toFixed(2)}</td><td class="num">${money(lineTotal(l))}</td><td>${esc(l.tax)}</td><td><a>${esc(db.meta.warehouse)}</a></td></tr>`; }).join('')}</tbody>
    <tfoot><tr><td></td><td>Total</td><td colspan="6"></td><td class="num">${money(t.sub)}</td><td colspan="2"></td></tr></tfoot></table></div></section>`}
  </div>
  ${isSO && d.id ? `<div class="deskbar noprint"><b>DESK</b><span>Paper-side steps for this order:</span><button id="ma-held">${d.held ? 'Remove from held-orders list' : 'Add to held-orders list'}</button><button id="ma-blue">Copy to blue folder</button><button id="ma-notify">Notify stock and purchasing</button></div>` : ''}`);
  $$('[data-vtab]').forEach(a => a.onclick = () => { try { sessionStorage.setItem('odsb.viewtab', a.dataset.vtab); } catch {} renderView(app, kind); });
  $('#ship-toggle') && ($('#ship-toggle').onclick = () => { const b = $('#ship-body'); b.hidden = !b.hidden; $('#ship-toggle .chev').textContent = b.hidden ? '›' : '⌄'; });
  $('#btn-done').onclick = () => { try { sessionStorage.removeItem('odsb.viewtab'); } catch {} go(isSO ? '/oe/so' : '/oe/if'); };
  $('#btn-edit') && ($('#btn-edit').onclick = () => go(`/oe/${kind}/${d.id}/edit`));
  $('#btn-print').onclick = () => openPrintEmail(d.id, kind);
  $('#ma-convert-if') && ($('#ma-convert-if').onclick = () => go(`/oe/convert/${d.id}`));
  $('#ma-held') && ($('#ma-held').onclick = async () => { await mutate(x => { const s = x.salesOrders.find(y => y.id === d.id); s.held = !s.held; if (s.held) x.heldOrders.push({ soId: s.id, docNo: s.docNo, at: nowISO() }); else x.heldOrders = x.heldOrders.filter(h => h.soId !== s.id); x.activity.push({ at: nowISO(), kind: 'desk', text: `${s.docNo} ${s.held ? 'added to' : 'removed from'} the held-orders list` }); }); render(); });
  $('#ma-blue') && ($('#ma-blue').onclick = async () => { await mutate(x => { x.blueFolder.push({ kind: 'Sales order copy', soId: d.id, docNo: d.docNo, at: nowISO() }); x.activity.push({ at: nowISO(), kind: 'desk', text: `${d.docNo} copy placed in the blue folder` }); }); toast('Copy placed in the blue folder'); });
  $('#ma-notify') && ($('#ma-notify').onclick = () => openNotify(d));
}

function lineRow(l, i, ro) {
  const it = item(l.itemId);
  const onHand = it?.onHand;
  const short = it?.inventory && onHand != null && (+l.qty || 0) > onHand;
  const dis = ro ? 'disabled' : '';
  const shown = it ? `${it.id}--${it.oldId || it.name.slice(0, 10)}` : l.itemId;
  const fx = (v, n) => v === '' || v == null ? '' : (+v).toFixed(n);
  const open = lineRow.open?.has(i);
  // main grid row, then the line details row (description, tax) that opens from Action ▾
  return `<tr data-line="${i}">
    <td class="h">☰</td><td class="n">${i + 1}</td>
    <td><input data-k="itemId" list="item-list" value="${esc(shown)}" aria-label="Item ID line ${i + 1}" ${dis} style="min-width:150px"></td>
    <td style="white-space:nowrap">${esc(db.meta.warehouse)}</td>
    <td>Quantity</td>
    <td class="num"><input data-k="qty" type="number" min="0" step="any" value="${esc(ro ? fx(l.qty, 2) : l.qty)}" aria-label="Quantity line ${i + 1}" ${dis} style="width:80px"></td>
    <td class="num ${short ? 'short' : ''}" data-onhand="${i}">${onHand == null ? '--' : fx(onHand, 2)}</td>
    <td><input data-k="unit" value="${esc(l.unit)}" aria-label="Unit line ${i + 1}" ${dis} style="width:64px"></td>
    <td class="num"><input data-k="price" type="number" step="any" value="${esc(ro ? fx(l.price, 2) : l.price)}" aria-label="Price line ${i + 1}" ${dis} style="width:90px"></td>
    <td class="num">${it ? fx(it.price, 4) : '0.00'}</td>
    <td class="num" data-ext="${i}">${money(lineTotal(l))}</td>
    <td class="num" data-extb="${i}">${money(lineTotal(l))}</td>
    <td class="act"><button class="linkbtn plain" data-details="${i}" type="button">Action <span class="caret">⌄</span></button>${ro ? '' : `<button class="linkbtn plain" data-addafter="${i}" type="button" aria-label="Add line">+</button><button class="linkbtn plain" data-rm="${i}" type="button" title="Remove line" aria-label="Remove line ${i + 1}">${ICON.bin}</button>`}</td></tr>
  <tr class="ldetail" data-dline="${i}" ${open ? '' : 'hidden'}><td></td><td colspan="12"><div class="cols3">
    ${field('Memo / description', `<textarea data-k="desc" data-l="${i}" rows="2" aria-label="Description line ${i + 1}" ${dis}>${esc(l.desc)}</textarea>`)}
    ${field('Tax', `<select data-k="tax" data-l="${i}" aria-label="Tax line ${i + 1}" ${dis}>${Object.keys(db.taxRates).map(k => `<option ${k === l.tax ? 'selected' : ''}>${k}</option>`).join('')}</select>`)}
    ${field('Item name', `<div class="ro">${esc(it?.name || '')}</div>`)}
  </div></td></tr>`;
}

async function saveDoc(kind, action, msg, then) {
  const isSO = kind === 'so';
  form.lines = form.lines.filter(l => l.itemId || l.qty || l.desc);
  const errs = [];
  if (!form.customerId) errs.push('Customer is required.');
  if (!form.lines.length) errs.push('Enter at least one line.');
  form.lines.forEach((l, i) => { if (!item(l.itemId)) errs.push(`Line ${i + 1}: Item ID is not valid.`); if (!(+l.qty > 0)) errs.push(`Line ${i + 1}: Quantity must be more than 0.`); });
  if (!isSO) {
    if (!form.docNo.trim()) errs.push('Document number is required.');
    else if (db.fulfillments.some(f => f.docNo === form.docNo.trim() && f.id !== form.id)) errs.push(`Document number ${esc(form.docNo)} already exists. Enter a different document number.`);
    if (action === 'Post') for (const l of form.lines) if (l.soLine != null) {
      const s = so(form.soId), remaining = (+s.lines[l.soLine].qty || 0) - shippedQty(form.soId, l.soLine, form.id);
      if (+l.qty > remaining) errs.push(`Line for ${esc(l.itemId)}: quantity ${l.qty} is more than the ${remaining} left to fulfill.`);
    }
  }
  if (errs.length) { msg(errs.join('<br>')); return; }
  $('#overlay').hidden = false; await sleep(action === 'Post' ? 1100 : 600);
  const saved = await mutate(d => {
    db = d;
    const doc = structuredClone(form);
    doc.lines = doc.lines.map(l => ({ ...l, qty: +l.qty, price: +l.price }));
    const wasPosted = doc.state === 'Pending';
    if (isSO) {
      if (!doc.id) { d.counters.so += 1; doc.docNo = `SO-0${d.counters.so}`; doc.id = `so${d.counters.so}`; doc.createdAt = nowISO(); }
      doc.state = action === 'Post' ? 'Pending' : (wasPosted ? 'Pending' : 'Draft');
      if (action === 'Post') { doc.postedAt = nowISO(); doc.lines.forEach(l => { if (l.onHandAtEntry === undefined) l.onHandAtEntry = d.items.find(x => x.id === l.itemId)?.onHand ?? null; }); }
      const i = d.salesOrders.findIndex(s => s.id === doc.id); if (i >= 0) d.salesOrders[i] = doc; else d.salesOrders.push(doc);
      d.activity.push({ at: nowISO(), kind: 'erp', text: `${doc.docNo} ${action === 'Post' ? 'posted' : 'saved as draft'}` });
    } else {
      doc.docNo = doc.docNo.trim();
      if (!doc.id) { d.counters.line += 1; doc.id = `if${d.counters.line}`; doc.createdAt = nowISO(); }
      doc.state = action === 'Post' ? 'Pending' : 'Draft';
      if (action === 'Post') { doc.postedAt = nowISO(); for (const l of doc.lines) { const it = d.items.find(x => x.id === l.itemId); if (it?.inventory) it.onHand -= l.qty; } }
      const i = d.fulfillments.findIndex(f => f.id === doc.id); if (i >= 0) d.fulfillments[i] = doc; else d.fulfillments.push(doc);
      recomputeSoState(d.salesOrders.find(s => s.id === doc.soId));
      d.activity.push({ at: nowISO(), kind: 'erp', text: `Fulfillment ${doc.docNo} ${action === 'Post' ? 'posted' : 'saved as draft'} (from ${doc.convertedFrom})` });
    }
    return doc;
  });
  $('#overlay').hidden = true;
  sessionStorage.removeItem('odsb.shipopen');
  toast(`${saved.docNo} ${action === 'Post' ? 'posted' : 'saved'}`);
  if (then === 'new') return go('/oe/so/new');
  if (then === 'continue') return go(`/oe/${kind}/${saved.id}/edit`);
  if (then === 'print') { go(`/oe/${kind}/${saved.id}`); setTimeout(() => openPrintEmail(saved.id, kind), 500); return; }
  go('/oe/so'); // posting returns to the After Market Sales Order list
}

function openCustomerPicker(onPick) {
  const top = db.customers.filter(c => !c.parentId);
  const { root, close } = modal('Select customer', `${field('Search customers', '<input id="cp-search" placeholder="Customer name or ID" autofocus>')}<ul class="pick-list" id="cp-results"></ul><div id="cp-nav"></div>`, [{ label: 'Cancel' }]);
  const show = q => {
    const res = top.filter(c => !q || c.name.toLowerCase().includes(q.toLowerCase()) || c.id.toLowerCase().startsWith(q.toLowerCase()));
    $('#cp-results', root).innerHTML = res.map(c => `<li data-cid="${c.id}">${esc(c.id)}--${esc(c.name)}${db.customers.some(x => x.parentId === c.id) ? ' <small>(has accounts)</small>' : ''}</li>`).join('') || '<li style="cursor:default;color:var(--muted)">No customers found</li>';
  };
  show('');
  $('#cp-search', root).addEventListener('input', e => show(e.target.value));
  $('#cp-results', root).addEventListener('click', e => {
    const li = e.target.closest('[data-cid]'); if (!li) return;
    const parent = cust(li.dataset.cid);
    const family = [parent, ...db.customers.filter(x => x.parentId === parent.id)];
    if (family.length === 1) { close(); onPick(parent.id); return; }
    let i = 0;
    const draw = () => {
      $('#cp-nav', root).innerHTML = `<div class="acct-nav"><button class="btn small" id="cp-prev" aria-label="Previous account">◀</button><span class="nm" id="cp-current">${esc(family[i].id)}--${esc(family[i].name)}</span><small>${i + 1} of ${family.length}</small><button class="btn small" id="cp-next" aria-label="Next account">▶</button><button class="btn primary small" id="cp-select">Select</button></div>`;
      $('#cp-prev', root).onclick = () => { i = (i - 1 + family.length) % family.length; draw(); };
      $('#cp-next', root).onclick = () => { i = (i + 1) % family.length; draw(); };
      $('#cp-select', root).onclick = () => { close(); onPick(family[i].id); };
    };
    draw();
  });
}

function openAttach(onAdd) {
  const files = db.poFolder.slice().reverse();
  const { root, close } = modal('Add attachment', `
    <p style="margin-top:0">Choose a saved PO from the PO folder, or browse for a file.</p>
    <ul class="pick-list" id="att-list">${files.map(f => `<li data-name="${esc(f.name)}">📄 ${esc(f.name)}</li>`).join('') || '<li style="color:var(--muted);cursor:default">The PO folder is empty</li>'}</ul>
    ${field('Browse', '<input type="file" id="att-file">')}`, [{ label: 'Cancel' }]);
  $('#att-list', root).onclick = e => { const li = e.target.closest('[data-name]'); if (li) { close(); onAdd(li.dataset.name); } };
  $('#att-file', root).onchange = e => { const f = e.target.files[0]; if (f) { close(); onAdd(f.name); } };
}

function openNotify(d) {
  const c = cust(d.customerId), s = addr(c, d.shipTo);
  modal('Notify stock and purchasing', `${field('Message', `<textarea id="nt-text" rows="4">${esc(`${d.docNo} for ${c?.name}: stock is short. Ship-to: ${addrText(s)}.`)}</textarea>`)}`, [
    { label: 'Cancel' },
    { label: 'Send', primary: true, id: 'nt-send', onClick: async close => { const text = $('#nt-text').value; await mutate(x => x.notifications.push({ to: 'Stock and purchasing', soId: d.id, docNo: d.docNo, text, at: nowISO() })); close(); toast('Stock and purchasing notified'); } },
  ]);
}

/* ---------- work orders ---------- */
route(/^oe\/wo$/, app => {
  app.innerHTML = erpShell(`<div class="ptitle"><h1>Work orders</h1><a class="btn" href="#/oe/wo/new" id="wo-add">Add</a></div>
  <table class="grid"><thead><tr><th>Work order</th><th>Date</th><th>Customer</th><th>Customer PO number</th><th>Due date</th><th>Freight</th></tr></thead>
  <tbody>${db.workOrders.slice().reverse().map(w => `<tr><td>${esc(w.woNo)}</td><td>${fmtDate(w.date)}</td><td>${esc(cust(w.customerId)?.name)}</td><td>${esc(w.customerPO)}</td><td>${fmtDate(w.dueDate)}</td><td>${esc(w.freight)}</td></tr>`).join('') || '<tr><td colspan="6">No work orders</td></tr>'}</tbody></table>`);
});
route(/^oe\/wo\/new$/, app => {
  app.innerHTML = erpShell(`<div class="ptitle"><h1>Work order · New</h1><button class="btn primary" id="wo-save">Save</button><a class="btn" href="#/oe/wo">Cancel</a></div><div id="wo-msg"></div>
  <section class="panel"><div class="fgrid">
    ${field('Date', `<input type="date" id="wo-date" value="${todayISO()}">`)}
    ${field('Customer', `<select id="wo-customer"><option value=""></option>${db.customers.map(c => `<option value="${c.id}">${esc(c.id)}--${esc(c.name)}</option>`).join('')}</select>`, 'wide')}
    ${field('Customer PO number', '<input id="wo-po">')}
    ${field('Due date', `<input type="date" id="wo-due" value="${addDays(todayISO(), 14)}">`)}
    ${field('Freight', '<select id="wo-freight"><option>Truck</option><option>Courier</option><option>Pick-up</option></select>')}
    ${field('Notes', '<input id="wo-notes">', 'wide')}
  </div></section>`);
  $('#wo-save').onclick = async () => {
    if (!$('#wo-customer').value) { $('#wo-msg').innerHTML = '<div class="banner err">Customer is required.</div>'; return; }
    const w = await mutate(d => { d.counters.wo += 1; const w = { woNo: `WO-${d.counters.wo}`, date: $('#wo-date').value, customerId: $('#wo-customer').value, customerPO: $('#wo-po').value, dueDate: $('#wo-due').value, freight: $('#wo-freight').value, notes: $('#wo-notes').value, at: nowISO() }; d.workOrders.push(w); d.activity.push({ at: nowISO(), kind: 'erp', text: `Work order ${w.woNo} created` }); return w; });
    app.querySelector('main').insertAdjacentHTML('afterbegin', `<div class="banner ok" id="wo-created">Work order <b id="wo-number">${w.woNo}</b> created.</div>`);
    $('#wo-save').disabled = true;
  };
});

/* ---------- print or email documents (drafts) ---------- */
route(/^oe\/docs$/, app => {
  const docs = [...db.salesOrders.map(d => ({ ...d, k: 'so' })), ...db.fulfillments.map(d => ({ ...d, k: 'if' }))];
  app.innerHTML = erpShell(`<div class="ptitle"><h1>Print or email documents</h1><button class="btn primary" id="docs-print">Print</button></div>
  <div class="listbar"><label><input type="checkbox" id="docs-draft"> Draft only</label></div>
  <table class="grid" id="docs-table"><thead><tr><th></th><th>Document</th><th>Type</th><th>Customer</th><th>State</th></tr></thead>
  <tbody>${docs.map(d => `<tr data-state="${d.state}"><td><input type="checkbox" data-doc="${d.k}:${d.id}" aria-label="Select ${esc(d.docNo)}"></td><td>${esc(d.docNo)}</td><td>${esc(d.type)}</td><td>${esc(cust(d.customerId)?.name)}</td><td>${esc(d.state)}</td></tr>`).join('')}</tbody></table>`);
  $('#docs-draft').onchange = e => $$('#docs-table tbody tr').forEach(tr => tr.hidden = e.target.checked && tr.dataset.state !== 'Draft');
  $('#docs-print').onclick = async () => {
    const sel = $$('[data-doc]:checked').map(c => c.dataset.doc); if (!sel.length) return toast('Select a document');
    await mutate(d => sel.forEach(s => { const [k, id] = s.split(':'); const doc = (k === 'so' ? d.salesOrders : d.fulfillments).find(x => x.id === id); d.printLog.push({ kind: k === 'so' ? 'so' : 'draft', id, docNo: doc.docNo, at: nowISO() }); }));
    toast(`${sel.length} document(s) sent to printer`);
  };
});

/* ---------- items + customers ---------- */
route(/^oe\/items$/, app => {
  app.innerHTML = erpShell(`<div class="ptitle"><h1>Items</h1></div><table class="grid" id="items-table"><thead><tr><th>Item ID</th><th>Old item number</th><th>Name</th><th>Unit</th><th class="num">Base price</th><th class="num">Quantity on hand</th></tr></thead>
  <tbody>${db.items.map(i => `<tr data-item="${i.id}" data-old="${esc(i.oldId)}"><td>${esc(i.id)}</td><td>${esc(i.oldId)}</td><td>${esc(i.name)}</td><td>${esc(i.unit)}</td><td class="num">${money(i.price)}</td><td class="num">${i.onHand ?? ''}</td></tr>`).join('')}</tbody></table>`);
});
route(/^oe\/customers$/, app => {
  app.innerHTML = erpShell(`<div class="ptitle"><h1>Customers</h1></div><table class="grid"><thead><tr><th>Customer ID</th><th>Name</th><th>Parent</th><th>Terms</th><th>Addresses</th></tr></thead>
  <tbody>${db.customers.map(c => `<tr><td>${esc(c.id)}</td><td>${esc(c.name)}</td><td>${esc(c.parentId || '')}</td><td>${esc(c.terms)}</td><td>${c.addresses.map(a => `${esc(a.type)}: ${esc(addrText(a))}`).join('<br>')}</td></tr>`).join('')}</tbody></table>`);
});

/* ---------- printouts ---------- */
route(/^print\/so\/([^/]+)$/, (app, id) => {
  const d = so(id), c = cust(d.customerId), t = totals(d);
  app.innerHTML = `<div class="doc-actions"><button class="btn" onclick="print()">Print</button></div><div class="doc">
  <div class="hdr"><div><b>${esc(db.meta.entity)}</b><br>Order Desk</div><div><h1>SALES ORDER</h1>${esc(d.docNo)}<br>Date: ${fmtDate(d.date)}</div></div>
  <div class="two"><div><b>BILL TO</b><br>${esc(addrText(addr(c, d.billTo)))}</div><div><b>SHIP TO</b><br>${esc(addrText(addr(c, d.shipTo)))}</div></div>
  <table><tr><th>Customer PO</th><th>Reference</th><th>Terms</th><th>Ship via</th><th>Work order</th></tr><tr><td>${esc(d.customerPO)}</td><td>${esc(d.reference)}</td><td>${esc(d.terms)}</td><td>${esc(d.shipVia)}</td><td>${esc(d.workOrderNo)}</td></tr></table>
  <table><tr><th>Item #</th><th>Description</th><th>Qty</th><th>Unit</th><th>Price</th><th>Extended</th></tr>${d.lines.map(l => `<tr><td>${esc(l.itemId)}</td><td>${esc(l.desc)}</td><td>${l.qty}</td><td>${esc(l.unit)}</td><td>${money(l.price)}</td><td>${money(lineTotal(l))}</td></tr>`).join('')}</table>
  <p>Subtotal ${money(t.sub)} · Tax ${money(t.tax)} · <b>Total ${money(t.total)}</b></p><p><b>Message:</b> ${esc(d.message)}</p><p style="color:#888">Page 1</p></div>`;
});
route(/^print\/slip\/([^/]+)$/, (app, id) => {
  const d = ful(id), c = cust(d.customerId);
  app.innerHTML = `<div class="doc-actions"><button class="btn" onclick="print()">Print</button></div><div class="doc">
  <div class="hdr"><div><b>${esc(db.meta.entity)}</b><br>Unit 1, 100 Service Rd<br>Oakville, Ontario</div><div><h1>PACKING SLIP</h1>Packing Slip #: ${esc(d.docNo)}<br>Packing Slip Date: ${fmtDate(d.date)}</div></div>
  <div class="two"><div><b>BILL TO</b><br>${esc(addrText(addr(c, d.billTo)))}</div><div><b>SHIP TO</b><br>${esc(addrText(addr(c, d.shipTo)))}</div></div>
  <table><tr><th>Customer PO</th><th>Reference</th><th>Terms</th><th>Ship date</th></tr><tr><td>${esc(d.customerPO)}</td><td>${esc(d.reference)}</td><td>${esc(d.terms)}</td><td>${fmtDate(d.shipping?.shippedDate)}</td></tr></table>
  <table><tr><th>Item #</th><th>MPN</th><th>Description</th><th>Unit</th><th>Qty</th></tr>${d.lines.map(l => `<tr><td>${esc(l.itemId)}</td><td>${esc(item(l.itemId)?.oldId)}</td><td>${esc(l.desc)}</td><td>${esc(l.unit)}</td><td>${l.qty}</td></tr>`).join('')}</table>
  <p><b>Shipping Method:</b> ${esc(d.shipVia)}<br><b>Tracking Number:</b> ${esc(d.shipping?.tracking)}</p><p><b>Message:</b> ${esc(d.message)}</p></div>`;
});

/* ---------- customer PO document ---------- */
route(/^po\/([^/]+)$/, (app, id) => {
  const p = db.poDocs.find(x => x.id === id);
  const t = p.lines.reduce((a, l) => a + l.qty * l.price, 0);
  const suggested = `${p.poNo} ${p.shipToName}`;
  const saved = db.poFolder.find(f => f.poId === id);
  app.innerHTML = `${sandboxBar('mail')}<div class="doc-actions">
    ${field('File name', `<input id="po-filename" value="${esc(suggested)}" style="min-width:340px">`)}
    <button class="btn primary" id="po-save">Save as PDF to PO folder</button><button class="btn" onclick="print()">Print</button>
    <span id="po-saved">${saved ? `Saved as <b>${esc(saved.name)}</b>` : ''}</span></div>
  ${p.pdf ? `<div class="po-split"><div class="po-pdf"><p class="po-read-note">Original PO: <a href="local/${encodeURIComponent(p.pdf)}" target="_blank">${esc(p.pdf)}</a></p>${(p.pages || []).map(n => `<img src="local/${encodeURIComponent(n)}" alt="Original PO page">`).join('')}</div>` : ''}
  <div class="doc" id="po-doc" data-po="${esc(p.poNo)}" data-date="${esc(p.date || '')}">
    ${p.pdf ? '<p class="po-read-note">As read by the PO reader from the PDF on the left</p>' : ''}
    <div class="hdr"><div><h1>${esc(p.buyer)}</h1>Purchasing</div><div><h1>PURCHASE ORDER</h1>PO Number: <b id="po-number">${esc(p.poNo)}</b><br>Date: ${fmtDate(p.date)}${p.quoteRef ? `<br>Quote: <span id="po-quote">${esc(p.quoteRef)}</span>` : ''}</div></div>
    <div class="two"><div><b>BILL TO</b><br><span id="po-billto">${esc(p.billTo)}</span></div><div><b>SHIP TO</b><br><span id="po-shipto" data-name="${esc(p.shipToName)}">${esc(p.shipTo)}</span></div></div>
    <p><b>Vendor:</b> ${esc(db.meta.entity)}</p>
    <table id="po-lines"><tr><th>Item</th><th>Description</th><th>Qty</th><th>Unit</th><th>Unit price</th><th>Amount</th></tr>
    ${p.lines.map(l => `<tr data-item="${esc(l.item)}" data-qty="${l.qty}" data-unit="${esc(l.unit)}" data-price="${l.price}" data-desc="${esc(l.desc)}"><td>${esc(l.item)}</td><td>${esc(l.desc)}</td><td>${l.qty}</td><td>${esc(l.unit)}</td><td>${money(l.price)}</td><td>${money(l.qty * l.price)}</td></tr>`).join('')}</table>
    <p><b>Total:</b> ${money(t)} CAD</p>${p.notes ? `<p><b>Notes:</b> <span id="po-notes">${esc(p.notes)}</span></p>` : ''}</div>${p.pdf ? '</div>' : ''}`;
  $('#po-save').onclick = async () => {
    const name = $('#po-filename').value.trim().replace(/\.pdf$/i, '') + '.pdf';
    await mutate(d => { d.poFolder = d.poFolder.filter(f => f.poId !== id); d.poFolder.push({ name, poId: id, poNo: p.poNo, at: nowISO(), stamped: todayISO() }); d.activity.push({ at: nowISO(), kind: 'mail', text: `PO saved: ${name}` }); });
    $('#po-saved').innerHTML = `Saved as <b>${esc(name)}</b>`; toast('Saved to PO folder');
  };
});

/* ---------- mail ---------- */
const FOLDERS = ['Inbox', 'Working', 'PO Completed', 'Sent', 'Trash'];
route(/^mail\/compose\/([^/]+)$/, (app, replyTo) => renderMail(app, 'Sent', null, replyTo));
route(/^mail\/msg\/([^/]+)$/, (app, id) => { const m = db.mail.find(x => x.id === id); renderMail(app, m?.folder || 'Inbox', id); });
route(/^mail\/?([^/]*)$/, (app, folder) => renderMail(app, folder || 'Inbox'));

function renderMail(app, folder, openId, replyTo) {
  const q = sessionStorage.getItem('odsb.mailq') || '';
  const items = db.mail.filter(m => m.folder === folder && (!q || (m.subject + ' ' + m.body + ' ' + m.fromName).toLowerCase().includes(q.toLowerCase()))).sort((a, b) => b.date.localeCompare(a.date));
  const m = openId && db.mail.find(x => x.id === openId);
  const src = replyTo && db.mail.find(x => x.id === replyTo);
  let reader = '<p style="color:var(--muted)">Select an email.</p>';
  if (src) {
    const toAddr = src.folder === 'Sent' ? src.to : src.from;
    reader = `<h2>Reply</h2>
      ${field('To', `<input id="cm-to" value="${esc(toAddr)}">`)}${field('Cc', '<input id="cm-cc">')}
      ${field('Subject', `<input id="cm-subject" value="${esc(/^re:/i.test(src.subject) ? src.subject : 'Re: ' + src.subject)}">`)}
      <div class="toolbar" style="margin-top:8px"><select id="cm-sig" aria-label="Signature"><option value="">Insert signature…</option>${db.signatures.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></div>
      ${field('Message', `<textarea id="cm-body" rows="12">\n\n----- Original message -----\nFrom: ${esc(src.fromName)} <${esc(src.from)}>\nSubject: ${esc(src.subject)}\n\n${esc(src.body)}</textarea>`)}
      <div class="toolbar" style="margin-top:10px"><button class="btn primary" id="cm-send">Send</button><a class="btn" href="#/mail/msg/${src.id}">Discard</a></div>`;
  } else if (m) {
    reader = `<div class="toolbar"><a class="btn" href="#/mail/compose/${m.id}" id="mail-reply">Reply</a>
      <select id="mail-move" aria-label="Move to folder"><option value="">Move to…</option>${FOLDERS.filter(f => f !== m.folder).map(f => `<option>${f}</option>`).join('')}</select>
      ${m.bodyPoId ? `<a class="btn" href="#/po/${m.bodyPoId}" id="mail-print-body">Print / save as PDF</a>` : ''}</div>
      <h2 id="mail-subject">${esc(m.subject)}</h2>
      <div style="color:var(--muted);font-size:13px">From: <span id="mail-from">${esc(m.fromName)} &lt;${esc(m.from)}&gt;</span><br>To: ${esc(m.to)}<br>${esc(m.date.replace('T', ' '))}</div>
      <pre id="mail-body">${esc(m.body)}</pre>
      <div id="mail-attachments">${m.attachments.map(a => `<a class="att" href="#/po/${a.poId}" data-po="${a.poId}">📄 ${esc(a.name)}</a>`).join('')}</div>`;
  }
  app.innerHTML = `${sandboxBar('mail')}<div class="mail">
    <div class="folders"><button class="btn primary newbtn" id="mail-new-test">+ New test PO</button>${FOLDERS.map(f => { const n = db.mail.filter(x => x.folder === f && !x.read).length; return `<a href="#/mail/${encodeURIComponent(f)}" class="${f === folder ? 'on' : ''}" data-folder="${f}">${f}<span>${n || ''}</span></a>`; }).join('')}</div>
    <div class="list"><div class="search"><input id="mail-search" placeholder="Search mail" value="${esc(q)}"></div>
      ${items.map(x => `<a class="item ${x.read ? '' : 'unread'} ${x.id === openId ? 'on' : ''}" href="#/mail/msg/${x.id}" data-mail="${x.id}"><div class="from">${esc(folder === 'Sent' ? 'To: ' + x.to : x.fromName)}</div><div class="sub">${x.attachments.length ? '📎 ' : ''}${esc(x.subject)}</div><div class="meta">${esc(x.date.replace('T', ' ').slice(0, 16))}</div></a>`).join('') || '<p style="padding:12px;color:var(--muted)">No emails</p>'}</div>
    <div class="reader" id="mail-reader">${reader}</div></div>`;
  $('#mail-search').addEventListener('keydown', e => { if (e.key === 'Enter') { try { sessionStorage.setItem('odsb.mailq', e.target.value); } catch {} render(); } });
  $('#mail-new-test').onclick = newTestPO;
  if (m && !m.read) mutate(d => { const x = d.mail.find(y => y.id === m.id); x.read = true; });
  if (m) $('#mail-move').onchange = async e => { const to = e.target.value; if (!to) return; await mutate(d => { d.mail.filter(x => x.threadId === m.threadId && x.folder !== 'Sent').forEach(x => x.folder = to); d.activity.push({ at: nowISO(), kind: 'mail', text: `"${m.subject}" moved to ${to}` }); }); toast(`Moved to ${to}`); go('/mail/' + encodeURIComponent(m.folder)); };
  if (src) {
    $('#cm-sig').onchange = e => { const s = db.signatures.find(x => x.id === e.target.value); if (!s) return; const b = $('#cm-body'); const cut = b.value.indexOf('\n\n----- Original message'); b.value = (cut >= 0 ? b.value.slice(0, cut).replace(/\s+$/, '') : b.value) + (b.value.slice(0, Math.max(cut, 0)).trim() ? '\n\n' : '') + s.text + (cut >= 0 ? b.value.slice(cut) : ''); e.target.value = ''; };
    $('#cm-send').onclick = async () => {
      const sent = await mutate(d => { d.counters.mail += 1; const x = { id: `M${d.counters.mail}`, folder: 'Sent', from: d.meta.orderDeskEmail, fromName: d.meta.orderDeskName, to: $('#cm-to').value, cc: $('#cm-cc').value, date: nowISO(), subject: $('#cm-subject').value, body: $('#cm-body').value, attachments: [], threadId: src.threadId, read: true, inReplyTo: src.id }; d.mail.push(x); d.activity.push({ at: nowISO(), kind: 'mail', text: `Sent "${x.subject}" to ${x.to}` }); return x; });
      toast('Email sent'); go('/mail/msg/' + sent.id);
    };
  }
}

function newTestPO() {
  const custs = db.customers.filter(c => c.addresses.length);
  const c = custs[Math.floor(Math.random() * custs.length)];
  const stock = db.items.filter(i => i.inventory && i.price > 0);
  const n = 1 + Math.floor(Math.random() * 3);
  const lines = []; for (let i = 0; i < n; i++) { const it = stock[Math.floor(Math.random() * stock.length)]; if (!lines.some(l => l.item === it.id)) lines.push({ item: it.id, desc: it.name.toLowerCase(), qty: 1 + Math.floor(Math.random() * 12), unit: it.unit, price: it.price }); }
  const bill = c.addresses.find(a => a.type === 'Billing') || c.addresses[0], ship = c.addresses.find(a => a.type === 'Shipping') || bill;
  const parent = c.parentId ? cust(c.parentId) : c;
  const poNo = String(4600000 + Math.floor(Math.random() * 99999));
  api.addMail({
    from: c.email, fromName: `${parent.name} Purchasing`, subject: `PO ${poNo}`, body: `Hello,\n\nPlease see attached PO ${poNo}.\n\nThank you,\n${parent.name}`,
    po: { poNo, buyer: parent.name, date: todayISO(), quoteRef: '', billTo: addrText(bill), shipTo: addrText(ship), shipToName: ship.name, notes: '', lines } })
    .then(() => { toast(`Test PO ${poNo} added to Inbox`); render(); });
}

/* ---------- CRM ---------- */
route(/^crm$/, app => {
  const q = sessionStorage.getItem('odsb.crmq') || '';
  // like the CRM's own search: account name, or anything in an address (street, city, postal code)
  const norm = s => s.toLowerCase().replace(/\s+/g, ' ');
  const res = db.customers.filter(c => !q || norm(c.name).includes(norm(q)) || c.addresses.some(a => norm(addrText(a)).includes(norm(q)) || a.postal.replace(/\s/g, '').toLowerCase() === q.replace(/\s/g, '').toLowerCase()));
  app.innerHTML = `${sandboxBar('crm')}<main class="page"><div class="ptitle"><h1>CRM · Accounts</h1></div>
  ${field('Search accounts', `<input id="crm-search" value="${esc(q)}" placeholder="Account name, address or postal code">`)}
  <table class="grid" id="crm-results" style="margin-top:10px"><thead><tr><th>Account name</th><th>Parent account</th><th>Sales owner</th></tr></thead>
  <tbody>${res.map(c => `<tr><td><a href="#/crm/acct/${c.id}" data-acct="${c.id}">${esc(c.name)}</a></td><td>${esc(c.parentId ? cust(c.parentId)?.name : '')}</td><td>${esc(c.salesOwner)}</td></tr>`).join('')}</tbody></table></main>`;
  $('#crm-search').addEventListener('keydown', e => { if (e.key === 'Enter') { try { sessionStorage.setItem('odsb.crmq', e.target.value); } catch {} render(); } });
});
route(/^crm\/acct\/([^/]+)$/, (app, id) => {
  const c = cust(id), kids = db.customers.filter(x => x.parentId === id);
  const quotes = db.quotes.filter(q => q.customerId === id || kids.some(k => k.id === q.customerId));
  const atts = db.crmAttachments.filter(a => a.customerId === id);
  app.innerHTML = `${sandboxBar('crm')}<main class="page"><p><a href="#/crm">← Accounts</a></p><div class="ptitle"><h1 id="crm-name">${esc(c.name)}</h1></div>
  <section class="panel"><div class="fgrid">${field('Account ID', `<div class="ro">${esc(c.id)}</div>`)}${field('Parent account', `<div class="ro">${c.parentId ? `<a href="#/crm/acct/${c.parentId}">${esc(cust(c.parentId).name)}</a>` : ''}</div>`)}${field('Sales owner', `<div class="ro" id="crm-owner">${esc(c.salesOwner)}</div>`)}${field('Email', `<div class="ro">${esc(c.email)}</div>`)}</div>
  ${c.addresses.map(a => `<p style="margin:6px 0"><b>${esc(a.type)}:</b> ${esc(addrText(a))}</p>`).join('')}</section>
  ${kids.length ? `<section class="panel"><h3>Sub-accounts</h3>${kids.map(k => `<div><a href="#/crm/acct/${k.id}">${esc(k.name)}</a></div>`).join('')}</section>` : ''}
  <section class="panel"><h3>Notes</h3><ul id="crm-notes">${c.notes.map(n => `<li>${esc(n)}</li>`).join('') || '<li style="color:var(--muted)">No notes</li>'}</ul></section>
  <section class="panel"><h3>Quotes</h3><table class="grid" id="crm-quotes"><thead><tr><th>Quote</th><th>Date</th><th>Valid until</th><th>Account</th></tr></thead><tbody>${quotes.map(q => `<tr data-qdate="${q.date}"><td><a href="#/crm/quote/${q.id}" data-quote="${q.id}">${esc(q.id)}</a></td><td>${fmtDate(q.date)}</td><td>${fmtDate(addDays(q.date, 91))}</td><td>${esc(cust(q.customerId)?.name)}</td></tr>`).join('') || '<tr><td colspan="4">No quotes</td></tr>'}</tbody></table></section>
  <section class="panel"><h3>Attachments</h3><div class="chips" id="crm-atts">${atts.map(a => `<span>📎 ${esc(a.name)}</span>`).join('') || '<span style="background:none;color:var(--muted)">None</span>'}</div><button class="btn small" id="crm-attach">Attach</button></section></main>`;
  $('#crm-attach').onclick = () => openAttach(async name => { await mutate(d => { d.crmAttachments.push({ customerId: id, name, at: nowISO() }); d.activity.push({ at: nowISO(), kind: 'crm', text: `Attached ${name} to ${c.name}` }); }); render(); });
});
route(/^crm\/quote\/([^/]+)$/, (app, id) => {
  const q = db.quotes.find(x => x.id === id), c = cust(q.customerId);
  app.innerHTML = `${sandboxBar('crm')}<div class="doc-actions"><a class="btn" href="#/crm/acct/${c.id}">← Account</a><button class="btn" onclick="print()">Print</button></div>
  <div class="doc" id="quote-doc" data-quote="${esc(q.id)}"><div class="hdr"><div><b>${esc(db.meta.entity)}</b><br>Quotation</div><div><h1>QUOTE</h1>${esc(q.id)}<br>Date: ${fmtDate(q.date)}<br>Valid until: ${fmtDate(addDays(q.date, 91))}</div></div>
  <p><b>Customer:</b> ${esc(c.name)}</p><table id="quote-lines"><tr><th>Item</th><th>Description</th><th>Unit price</th></tr>${q.lines.map(l => { const it = item(l.itemId); return `<tr data-item="${l.itemId}" data-price="${l.price}"><td>${esc(l.itemId)}</td><td>${esc(it?.name)} (${esc(it?.oldId || 'n/a')})</td><td>${money(l.price)}</td></tr>`; }).join('')}</table></div>`;
});

/* ---------- warehouse ---------- */
const TRACKED = ['UPS', 'Purolator', 'Customer UPS account']; // carriers that put a line in the tracking list
route(/^wh$/, app => {
  const open = db.salesOrders.filter(s => s.printedAt && !s.held && ['Pending', 'Partially converted'].includes(s.state));
  app.innerHTML = `${sandboxBar('wh')}<main class="page"><div class="ptitle"><h1>Warehouse</h1><a class="btn" href="#/wh/tracking">Tracking list</a></div>
  <p style="color:var(--muted)">Printed sales orders handed to the warehouse. Record what shipped to send the paperwork back to the order desk.</p>
  <table class="grid"><thead><tr><th>Sales order</th><th>Customer</th><th>Customer PO</th><th>Ship via</th><th>Paperwork</th><th></th></tr></thead><tbody>
  ${open.map(s => { const p = db.paperwork.filter(x => x.soId === s.id && !x.done).pop(); return `<tr><td>${esc(s.docNo)}</td><td>${esc(cust(s.customerId)?.name)}</td><td>${esc(s.customerPO)}</td><td>${esc(s.shipVia)}</td><td>${p ? 'Returned ' + esc(p.returnedAt.slice(0, 16).replace('T', ' ')) : 'With warehouse'}</td><td>${p ? '' : `<a class="btn small" href="#/wh/ship/${s.id}">Record shipment</a>`}</td></tr>`; }).join('') || '<tr><td colspan="6">No orders with the warehouse</td></tr>'}</tbody></table>
  <h2 style="font-size:16px;margin-top:24px">Paperwork returned to the order desk</h2>
  <table class="grid" id="paperwork"><thead><tr><th>Sales order</th><th>Customer PO</th><th>Carrier</th><th>Shipped</th><th>Filed for invoicing</th></tr></thead><tbody>
  ${db.paperwork.map(p => { const s = so(p.soId); return `<tr data-so="${esc(s?.docNo)}" data-soid="${esc(p.soId)}" data-po="${esc(s?.customerPO)}" data-carrier="${esc(p.carrier)}" data-filed="${p.filed ? 1 : 0}" data-shipped="${esc(JSON.stringify(p.lines.map(l => ({ item: s?.lines[l.line]?.itemId, line: l.line, shipped: l.shipped }))))}"><td>${esc(s?.docNo)}</td><td>${esc(s?.customerPO)}</td><td>${esc(p.carrier)}</td><td>${p.lines.map(l => `${esc(s?.lines[l.line]?.itemId)}: ${l.shipped !== s?.lines[l.line]?.qty ? `<s>${s?.lines[l.line]?.qty}</s> ` : ''}${l.shipped}`).join('<br>')}</td><td>${p.filed ? 'Blue folder' : `<button class="btn small" data-file="${p.soId}">File in blue folder</button>`}</td></tr>`; }).join('')}</tbody></table></main>`;
  $$('[data-file]').forEach(b => b.onclick = async () => { await mutate(d => { const p = d.paperwork.filter(x => x.soId === b.dataset.file && !x.filed)[0]; p.filed = true; p.filedAt = nowISO(); const s = d.salesOrders.find(x => x.id === p.soId); d.blueFolder.push({ kind: 'Shipped paperwork for invoicing', soId: p.soId, docNo: s.docNo, at: nowISO() }); }); render(); });
});
route(/^wh\/ship\/([^/]+)$/, (app, id) => {
  const s = so(id);
  app.innerHTML = `${sandboxBar('wh')}<main class="page"><div class="ptitle"><h1>Record shipment · ${esc(s.docNo)}</h1></div>
  <table class="grid"><thead><tr><th>Item</th><th>Description</th><th>Ordered</th><th>Shipped</th></tr></thead><tbody>
  ${s.lines.map((l, i) => { const left = l.qty - shippedQty(id, i); return `<tr><td>${esc(l.itemId)}</td><td>${esc(l.desc)}</td><td>${left}</td><td><input type="number" min="0" max="${left}" value="${left}" data-wl="${i}" style="width:80px"></td></tr>`; }).join('')}</tbody></table>
  <div class="fgrid" style="margin-top:12px">${field('Carrier', `<select id="wh-carrier">${db.shipMethods.map(x => `<option ${x === s.shipVia ? 'selected' : ''}>${x}</option>`).join('')}</select>`)}</div>
  <p><button class="btn primary" id="wh-save">Ship and return paperwork</button></p></main>`;
  $('#wh-save').onclick = async () => {
    await mutate(d => {
      const carrier = $('#wh-carrier').value;
      const lines = $$('[data-wl]').map(i => ({ line: +i.dataset.wl, shipped: +i.value })).filter(l => l.shipped > 0);
      d.paperwork.push({ soId: id, carrier, returnedAt: nowISO(), lines, filed: false });
      if (TRACKED.includes(carrier)) {
        d.counters.track += 1;
        const tn = carrier !== 'Purolator' ? '1Z' + Math.random().toString(36).slice(2, 10).toUpperCase() + String(Date.now()).slice(-8) : String(3e11 + Math.floor(Math.random() * 1e11));
        d.tracking.push({ id: 'T' + d.counters.track, date: todayISO(), customer: cust(s.customerId).name, customerPO: s.customerPO, carrier, tracking: tn, freightCost: round2(12 + Math.random() * 30), eta: addDays(todayISO(), 2) });
      }
      d.activity.push({ at: nowISO(), kind: 'warehouse', text: `${s.docNo} shipped by ${carrier}; paperwork returned` });
    });
    go('/wh');
  };
});
route(/^wh\/tracking$/, app => {
  app.innerHTML = `${sandboxBar('wh')}<main class="page"><div class="ptitle"><h1>Tracking list</h1><a class="btn" href="#/wh">Warehouse</a></div>
  <p style="color:var(--muted)">Shipment data imported from the carrier. Newest at the bottom of each day.</p>
  <table class="grid" id="tracking-table"><thead><tr><th>Date</th><th>Customer</th><th>Customer PO</th><th>Carrier</th><th>Tracking number</th><th class="num">Freight cost</th><th>ETA</th></tr></thead>
  <tbody>${db.tracking.map(t => `<tr data-po="${esc(t.customerPO)}" data-tracking="${esc(t.tracking)}" data-cost="${t.freightCost}" data-eta="${t.eta}" data-carrier="${esc(t.carrier)}"><td>${fmtDate(t.date)}</td><td>${esc(t.customer)}</td><td>${esc(t.customerPO)}</td><td>${esc(t.carrier)}</td><td>${esc(t.tracking)}</td><td class="num">${money(t.freightCost)}</td><td>${fmtDate(t.eta)}</td></tr>`).join('')}</tbody></table></main>`;
});

/* ---------- desk (the physical side: PO folder, blue folder, held orders, printer) ---------- */
route(/^desk$/, app => {
  const list = (title, rows, empty) => `<section class="panel"><h3>${title}</h3>${rows.length ? `<ul>${rows.join('')}</ul>` : `<p style="color:var(--muted)">${empty}</p>`}</section>`;
  app.innerHTML = `${sandboxBar('desk')}<main class="page"><div class="ptitle"><h1>Desk</h1></div>
  <p style="color:var(--muted)">The physical side of the process, recorded so it can be checked: saved POs, printouts, folders and notes.</p>
  ${list('PO folder', db.poFolder.map(f => `<li>${esc(f.name)} <small>(date stamped ${fmtDate(f.stamped)})</small></li>`), 'Empty')}
  ${list('Printer', db.printLog.map(p => `<li>${esc(p.docNo)} ${p.kind === 'so' ? 'sales order page 1' : p.kind}</li>`).concat(db.slipLog.filter(s => s.print).map(s => `<li>${esc(s.docNo)} packing slip</li>`)), 'Nothing printed')}
  ${list('Blue folder', db.blueFolder.map(b => `<li>${esc(b.docNo)}: ${esc(b.kind)}</li>`), 'Empty')}
  ${list('Held-orders list', db.salesOrders.filter(s => s.held).map(s => `<li>${esc(s.docNo)} (${esc(s.customerPO)}) awaiting revised PO</li>`), 'None')}
  ${list('Notes to stock and purchasing', db.notifications.map(n => `<li>${esc(n.text)}</li>`), 'None')}
  ${list('Activity', db.activity.slice(-40).reverse().map(a => `<li><small>${esc(a.at.replace('T', ' '))}</small> [${esc(a.kind)}] ${esc(a.text)}</li>`), 'No activity')}</main>`;
});

/* ---------- SOP checks ---------- */
function sopChecks() {
  const cards = [];
  const poMail = db.mail.filter(m => m.folder !== 'Sent' && (m.attachments.length || m.bodyPoId));
  for (const m of poMail) {
    const poIds = m.attachments.map(a => a.poId).concat(m.bodyPoId ? [m.bodyPoId] : []);
    for (const pid of poIds) {
      const p = db.poDocs.find(x => x.id === pid); if (!p) continue;
      const s = db.salesOrders.find(x => x.customerPO === p.poNo);
      const c = s && cust(s.customerId);
      const sent = db.mail.filter(x => x.folder === 'Sent' && x.threadId === m.threadId);
      const ck = [];
      const add = (label, ok, na) => ck.push({ label, ok: na ? null : !!ok });
      add('PO saved to the PO folder, named PO number + customer', db.poFolder.some(f => f.poId === pid && f.name.includes(p.poNo)));
      add('Email 1: order confirmation sent', sent.some(x => /thank you for your order/i.test(x.body)));
      add('Sales order entered', s);
      if (s) {
        const ship = addr(c, s.shipTo); // checked against the PO's ship-to address
        const quote = db.quotes.find(q => q.id === (s.reference || p.quoteRef));
        const priceIssue = quote && s.lines.some(l => { const ql = quote.lines.find(x => x.itemId === l.itemId); return ql && Math.abs(ql.price - l.price) > 0.001 && !(item(l.itemId)?.name.match(/(\d+) BOTTLES\/BOX/)); });
        const poPriceMismatch = quote && p.lines.some(pl => { const it = item(pl.item) || db.items.find(i => i.oldId === pl.item); const ql = it && quote.lines.find(x => x.itemId === it.id); return ql && pl.unit === it.unit && Math.abs(ql.price - pl.price) > 0.001; });
        add('Customer PO number exact', s.customerPO === p.poNo);
        add('Ship to is the shipping address on the PO', ship && p.shipTo.toLowerCase().includes(ship.line1.toLowerCase()));
        add('Payment terms Net 30', s.terms === 'Net 30');
        add('PO attached in the ERP', s.attachments.some(a => a.name.includes(p.poNo)));
        add('PO attached in the CRM', db.crmAttachments.some(a => a.name.includes(p.poNo)));
        add('Old item number in every description', s.lines.every(l => { const it = item(l.itemId); return !it?.oldId || l.desc.includes(it.oldId); }));
        add('Prices match the quote', !priceIssue, !quote || (s.held && poPriceMismatch));
        const bcqc = ship && ['BC', 'QC'].includes(ship.prov);
        add('BC / Quebec: BC standard on every line', s.lines.every(l => l.tax === 'BC standard'), !bcqc);
        add('No freight line at order entry', !s.lines.some(l => item(l.itemId)?.surcharge));
        const build = s.lines.some(l => item(l.itemId)?.build);
        add('Tanks and socks: work order created and referenced', s.workOrderNo && db.workOrders.some(w => w.woNo === s.workOrderNo), !build);
        // stock as it stood when the order was posted (short, zero, or only just enough)
        const shortAtEntry = s.lines.some(l => l.onHandAtEntry != null && l.onHandAtEntry <= l.qty);
        add('Short stock: stock and purchasing notified', db.notifications.some(n => n.soId === s.id), !shortAtEntry);
        add('Short stock: copy in the blue folder', db.blueFolder.some(b => b.soId === s.id), !shortAtEntry);
        add('Price wrong: order held for a revised PO', s.held, !poPriceMismatch);
        add('Held orders are not handed to the warehouse', !(s.held && s.printedAt), !poPriceMismatch);
        add('Posted and page 1 printed for the warehouse', s.state !== 'Draft' && s.printedAt, s.held || shortAtEntry);
        add('Never closed out', s.state !== 'Closed');
        const fs = db.fulfillments.filter(f => f.soId === s.id && f.state === 'Pending');
        if (fs.length) {
          const paper = db.paperwork.filter(x => x.soId === s.id);
          for (const f of fs) {
            const sub = f.lines.filter(l => !item(l.itemId)?.surcharge).reduce((a, l) => a + lineTotal(l), 0);
            const sur = f.lines.filter(l => item(l.itemId)?.surcharge);
            const want = db.items.find(i => i.surcharge && sub >= i.surcharge[0] && sub < i.surcharge[1]);
            const tr = db.tracking.find(t => t.customerPO === s.customerPO && t.tracking === f.shipping?.tracking);
            add(`${f.docNo}: quantities match what the warehouse shipped`, paper.some(pw => pw.lines.every(pl => { const fl = f.lines.find(x => x.soLine === pl.line); return fl && +fl.qty === pl.shipped; })));
            add(`${f.docNo}: one freight surcharge line, correct code (${want?.id})`, sur.length === 1 && sur[0].itemId === want?.id);
            add(`${f.docNo}: tracking number copied from the tracking list`, tr, !TRACKED.includes(paper[0]?.carrier));
            add(`${f.docNo}: shipped date set`, f.shipping?.shippedDate);
            const slips = db.slipLog.filter(x => x.ifId === f.id);
            add(`${f.docNo}: packing slip printed`, slips.some(x => x.print));
            add(`${f.docNo}: emailed slips use template 23, not the customer`, slips.filter(x => x.email).every(x => /^23/.test(x.template || '') && x.to !== c.email), !slips.some(x => x.email));
            add(`${f.docNo}: paperwork filed in the blue folder`, paper.some(pw => pw.filed));
            add(`${f.docNo}: email 2 sent with carrier, tracking and ETA`, sent.some(x => tr ? x.body.includes(tr.tracking) : /ship|pick/i.test(x.body) && x.date > (f.postedAt || '')), false);
          }
          add('Emails moved to PO Completed', m.folder === 'PO Completed', s.state !== 'Converted');
        }
      }
      cards.push({ title: `PO ${p.poNo} · ${p.shipToName}`, sub: s ? `${s.docNo} · ${s.state}${s.held ? ' · Held' : ''}` : 'No sales order yet', ck });
    }
  }
  const svc = db.mail.filter(m => /service request/i.test(m.subject));
  for (const m of svc) cards.push({ title: m.subject, sub: 'Service request', ck: [{ label: 'Not entered as an order', ok: !db.salesOrders.some(s => (s.message || '').includes(m.id)) }, { label: 'Left for the service desk (not moved to PO Completed)', ok: m.folder !== 'PO Completed' }] });
  return cards;
}
route(/^checks$/, app => {
  const cards = sopChecks();
  const all = cards.flatMap(c => c.ck).filter(x => x.ok !== null);
  const pass = all.filter(x => x.ok).length;
  app.innerHTML = `${sandboxBar('checks')}<main class="page"><div class="ptitle"><h1>SOP checks</h1><span class="score" id="checks-score">${pass} / ${all.length} passed</span></div>
  <p style="color:var(--muted)">Every PO in the inbox is checked against the order entry and shipping SOP: quality checks before posting, before fulfilling, and before sending the packing slip.</p>
  ${cards.map(c => { const a = c.ck.filter(x => x.ok !== null), p = a.filter(x => x.ok).length; return `<div class="check-card"><header><h3>${esc(c.title)}</h3><span>${esc(c.sub)}</span><span class="score ${p === a.length ? 'pass' : 'fail'}">${p}/${a.length}</span></header><ul>${c.ck.map(x => `<li class="${x.ok === null ? 'na' : x.ok ? 'pass' : 'fail'}">${x.ok === null ? '–' : x.ok ? '✓' : '✗'} ${esc(x.label)}${x.ok === null ? ' (not applicable)' : ''}</li>`).join('')}</ul></div>`; }).join('')}</main>`;
});

window.ODSB = { api, mutate, sopChecks, get db() { return db; } };
