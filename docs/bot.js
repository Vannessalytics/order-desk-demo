/* Order Desk automation - drives the sandbox screens through the UI, the way a browser bot
   (Playwright, Claude in Chrome, an RPA tool) would drive the live system. It reads what is on
   screen, types into fields and clicks buttons; it never writes to the database directly. */
'use strict';

route(/^bot$/, app => {
  app.innerHTML = `${sandboxBar('bot')}<div class="bot">
  <div class="ctl">
    <h2>Order desk automation</h2>
    <p style="margin:0;color:var(--muted);font-size:13px">Runs the SOP on the screens to the right. Process 1 takes every PO email in the Inbox to a posted, printed sales order. Process 2 takes returned warehouse paperwork to a posted fulfillment, packing slip and tracking email.</p>
    <div class="row"><button class="btn primary" id="bot-p1">Run Process 1</button><button class="btn primary" id="bot-p2">Run Process 2</button><button class="btn" id="bot-stop">Stop</button></div>
    <div class="row"><button class="btn small" id="bot-wh" title="The warehouse picks and ships. This is the human step between the two processes.">Simulate warehouse shipping</button>
      <label style="font-size:13px">Speed <select id="bot-speed"><option value="0.5">Slow</option><option value="1" selected>Normal</option><option value="4">Fast</option></select></label></div>
    <div class="row"><a class="btn small" href="#/checks" target="_blank">Open SOP checks</a><a class="btn small" href="#/desk" target="_blank">Open desk</a></div>
    <div class="log" id="bot-log"></div>
  </div>
  <iframe id="bot-frame" src="./#/oe/so" title="Sandbox driven by the automation"></iframe></div>`;
  Bot.init($('#bot-frame'), $('#bot-log'));
  $('#bot-p1').onclick = () => Bot.run('Process 1', Bot.process1);
  $('#bot-p2').onclick = () => Bot.run('Process 2', Bot.process2);
  $('#bot-wh').onclick = () => Bot.run('Warehouse', Bot.warehouse);
  $('#bot-stop').onclick = () => { Bot.stop = true; };
  $('#bot-speed').onchange = e => Bot.speed = +e.target.value;
});

const Bot = {
  F: null, logEl: null, speed: 1, stop: false, running: false, items: null,

  init(frame, logEl) { this.F = frame; this.logEl = logEl; this.stop = false; },
  W() { return this.F.contentWindow; },
  D() { return this.F.contentDocument; },
  log(text, cls = '') { const d = document.createElement('div'); if (cls) d.className = cls; d.textContent = text; this.logEl.appendChild(d); this.logEl.scrollTop = 1e9; },

  async run(name, fn) {
    if (this.running) return;
    this.running = true; this.stop = false; this.items = null;
    this.log(`▶ ${name} started`, 's');
    try { await fn.call(this); this.log(`■ ${name} finished`, 'ok'); }
    catch (e) { this.log(`✗ ${name} stopped: ${e.message}`, 'e'); }
    this.running = false;
  },

  /* ---- low-level driving ---- */
  async pause(ms = 260) { await sleep(ms / this.speed); if (this.stop) throw new Error('stopped by user'); },
  async until(fn, timeout = 15000, what = 'page') {
    const t0 = Date.now();
    for (;;) { const v = fn(); if (v) return v; if (this.stop) throw new Error('stopped by user'); if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`); await sleep(60); }
  },
  q(sel, root) { return (root || this.D()).querySelector(sel); },
  qa(sel, root) { return [...(root || this.D()).querySelectorAll(sel)]; },
  async el(sel) { return this.until(() => this.q(sel), 15000, sel); },
  hl(el) { el.classList.add('bot-hl'); setTimeout(() => el.classList.remove('bot-hl'), 600 / this.speed); try { el.scrollIntoView({ block: 'center' }); } catch {} },
  ready() { return this.D()?.body?.dataset.ready; },
  async settle(prev) { await this.until(() => this.ready() && this.ready() !== prev, 20000, 'page load'); await this.loginIfNeeded(); await this.pause(); },

  async nav(hash) {
    hash = hash.replace(/^#?\/?/, '');
    const prev = this.ready();
    if (this.W().location.hash.replace(/^#?\/?/, '') === hash) this.W().render(); else this.W().location.hash = '/' + hash;
    await this.settle(prev);
  },
  async click(sel) { const el = typeof sel === 'string' ? await this.el(sel) : sel; this.hl(el); el.click(); await this.pause(); },
  async clickNav(sel) { const prev = this.ready(); await this.click(sel); await this.settle(prev); },
  async type(sel, value) {
    const el = typeof sel === 'string' ? await this.el(sel) : sel; this.hl(el); el.focus();
    el.value = value; el.dispatchEvent(new (this.W().Event)('input', { bubbles: true })); el.dispatchEvent(new (this.W().Event)('change', { bubbles: true }));
    await this.pause(160);
  },
  async enter(sel) { const el = typeof sel === 'string' ? await this.el(sel) : sel; el.dispatchEvent(new (this.W().KeyboardEvent)('keydown', { key: 'Enter', bubbles: true })); },
  async enterNav(sel) { const prev = this.ready(); await this.enter(sel); await this.settle(prev); },
  async post() {
    const prev = this.ready(); await this.click('#btn-post');
    await this.until(() => this.ready() !== prev || this.q('#form-msg .banner.err'), 20000, 'post');
    if (this.ready() !== prev) await this.settle(prev);
    return this.q('#form-msg .banner.err')?.textContent || '';
  },
  clearFilters() { try { ['so', 'if'].forEach(k => this.W().sessionStorage.removeItem('odsb.filter.' + k)); this.W().sessionStorage.removeItem('odsb.mailq'); } catch {} },
  async pick(sel, value) { const el = await this.el(sel); const opt = [...el.options].find(o => o.value === value || o.text === value); if (!opt) throw new Error(`option "${value}" not found in ${sel}`); await this.type(el, opt.value); },

  /* The live system asks for a password and a 2-step code. The bot types the user name and password
     it was given, then hands the code to a person: it is never automated. */
  async loginIfNeeded() {
    if (!this.q('#lg-go')) return;
    this.log('Login screen: session timed out or not signed in.', 'w');
    await this.type('#lg-pass', 'sandbox');
    await this.click('#lg-go');
    this.log('Waiting for a person to enter the 2-step code in the frame…', 'w');
    const prev = this.ready();
    await this.until(() => !this.q('#lg-go') || this.ready() !== prev, 5 * 60000, '2-step code');
    await this.until(() => !this.q('#lg-go'), 5 * 60000, 'sign-in');
    this.log('Signed in.', 'ok');
    await this.pause();
  },

  /* ---- reading screens ---- */
  async loadItems() {
    if (this.items) return this.items;
    await this.nav('/oe/items');
    this.items = this.qa('#items-table tbody tr').map(tr => { const td = [...tr.children].map(x => x.textContent.trim()); return { id: td[0], oldId: td[1], name: td[2], unit: td[3], price: parseFloat(td[4].replace(/,/g, '')), onHand: td[5] === '' ? null : +td[5] }; });
    return this.items;
  },
  resolveItem(code) { return this.items.find(i => i.id === code) || this.items.find(i => i.oldId && i.oldId.toUpperCase() === code.toUpperCase()); },
  readPO() {
    const lines = this.qa('#po-lines tr[data-item]').map(tr => ({ item: tr.dataset.item, qty: +tr.dataset.qty, unit: tr.dataset.unit, price: +tr.dataset.price, desc: tr.dataset.desc }));
    return {
      poNo: this.q('#po-number').textContent.trim(), quote: this.q('#po-quote')?.textContent.trim() || '',
      buyer: this.q('#po-doc h1').textContent.trim(), billTo: this.q('#po-billto').textContent.trim(),
      shipTo: this.q('#po-shipto').textContent.trim(), shipToName: this.q('#po-shipto').dataset.name, notes: this.q('#po-notes')?.textContent.trim() || '', lines,
    };
  },

  /* ================= Process 1: email order entry ================= */
  async process1() {
    this.clearFilters();
    await this.loadItems();
    await this.nav('/mail/Inbox');
    const ids = this.qa('[data-mail]').map(a => a.dataset.mail);
    if (!ids.length) { this.log('Inbox is empty.'); return; }
    for (const id of ids.reverse()) {
      await this.nav('/mail/msg/' + id);
      const subject = this.q('#mail-subject').textContent, body = this.q('#mail-body').textContent;
      const poIds = this.qa('#mail-attachments [data-po]').map(a => a.dataset.po);
      const bodyPo = this.q('#mail-print-body')?.getAttribute('href').split('/').pop();
      this.log(`✉ "${subject}"`, 's');
      if (!poIds.length && !bodyPo) {
        if (/service|technician|repair|alarm|visit/i.test(subject + body)) this.log('  Service request: not an order. Left in the Inbox for the service desk.', 'w');
        else this.log('  No PO found in this email. Left for a person to review.', 'w');
        continue;
      }
      // 6.3 Save every PO before opening the ERP
      const pos = [];
      for (const pid of bodyPo ? [bodyPo] : poIds) {
        await this.nav('/po/' + pid);
        const po = this.readPO();
        await this.type('#po-filename', `${po.poNo} ${po.shipToName}`);
        await this.click('#po-save');
        po.file = `${po.poNo} ${po.shipToName}.pdf`;
        this.log(`  Saved ${po.file}`);
        pos.push(po);
      }
      // 6.4 Email 1: confirmation (reply, signature, send), then move to Working
      await this.nav('/mail/compose/' + id);
      const greet = `Hello,\n\nWe have received ${pos.length > 1 ? 'POs ' + pos.map(p => p.poNo).join(' and ') : 'PO ' + pos[0].poNo}.`;
      const bodyEl = await this.el('#cm-body');
      await this.type(bodyEl, greet + bodyEl.value);
      await this.type('#cm-sig', 'sig1');
      await this.clickNav('#cm-send');
      this.log('  Email 1 sent: order confirmation');
      await this.nav('/mail/msg/' + id);
      const prev = this.ready(); await this.type('#mail-move', 'Working'); await this.settle(prev);
      // 6.5-6.9 one order at a time
      for (const po of pos) await this.enterOrder(po, id);
    }
  },

  async enterOrder(po, mailId) {
    this.log(`  PO ${po.poNo} → ${po.shipToName}`, 's');
    // 6.5 CRM: find the account matching the ship-to, read Notes
    await this.nav('/crm');
    await this.type('#crm-search', po.shipToName); await this.enterNav('#crm-search');
    let acct = this.qa('[data-acct]').find(a => a.textContent.trim() === po.shipToName) || this.qa('[data-acct]')[0];
    if (!acct) { await this.type('#crm-search', po.buyer); await this.enterNav('#crm-search'); acct = this.qa('[data-acct]').find(a => a.textContent.trim() === po.buyer); }
    if (!acct) { this.log(`  ✗ No CRM account for ${po.shipToName}. Needs a person.`, 'e'); return; }
    const acctId = acct.dataset.acct;
    await this.clickNav(acct);
    const notes = this.qa('#crm-notes li').map(li => li.textContent.trim()).filter(t => t !== 'No notes');
    const quotes = this.qa('[data-quote]').map(a => a.dataset.quote);
    const parentName = this.q('.field .ro a[href^="#/crm/acct/"]')?.textContent.trim() || this.q('#crm-name').textContent.trim();
    const owner = this.q('#crm-owner').textContent.trim();
    if (notes.length) this.log(`  CRM notes: ${notes.join(' | ')}`);

    // 6.6 Price check against the quote
    const lines = [];
    for (const pl of po.lines) {
      const it = this.resolveItem(pl.item);
      if (!it) { this.log(`  ✗ Item ${pl.item} not found in the item list. Needs a person.`, 'e'); return; }
      let qty = pl.qty, price = pl.price, note = '';
      const per = it.name.match(/(\d+) BOTTLES\/BOX/i);
      if (pl.unit.toLowerCase() !== it.unit.toLowerCase() && per && /bottle/i.test(pl.unit)) {
        qty = pl.qty / +per[1]; price = Math.round(pl.price * +per[1] * 100) / 100; note = ` (${pl.qty} bottles)`;
        this.log(`  Unit: PO is in bottles, stock is in boxes → ${qty} box(es)${note}`);
      }
      lines.push({ it, qty, price, desc: `${it.oldId ? it.oldId + ' ' : ''}${it.name}${note}`, poItem: pl.item });
    }
    let quoteId = po.quote, priceIssue = null;
    const quoteLines = {};
    for (const qid of (quoteId ? [quoteId] : quotes)) {
      await this.nav('/crm/quote/' + qid);
      this.qa('#quote-lines tr[data-item]').forEach(tr => { quoteLines[tr.dataset.item] ??= { price: +tr.dataset.price, quote: qid }; });
    }
    for (const l of lines) {
      const ql = quoteLines[l.it.id];
      if (!ql) continue;
      if (!quoteId) quoteId = ql.quote;
      if (Math.abs(ql.price - l.price) > 0.001) priceIssue = `${l.it.id}: PO ${l.price.toFixed(2)}, quote ${ql.quote} ${ql.price.toFixed(2)}`;
    }
    if (!Object.keys(quoteLines).length) this.log(`  No quote on file. List prices used; sales owner (${owner}) confirms if a price looks wrong.`, 'w');
    if (priceIssue) this.log(`  ✗ Price does not match the quote (${priceIssue}). Order will be held for a revised PO.`, 'w');

    // 6.6 step 29: attach the PO in the CRM
    await this.nav('/crm/acct/' + acctId);
    await this.click('#crm-attach');
    await this.clickNav(await this.el(`#att-list li[data-name="${CSS.escape(po.file)}"]`));

    // 6.10 tanks and socks: work order first
    let woNo = '';
    if (lines.some(l => /^700-/.test(l.it.id))) {
      await this.nav('/oe/wo/new');
      const custOpt = [...this.q('#wo-customer').options].find(o => o.text.endsWith('--' + po.shipToName)) || [...this.q('#wo-customer').options].find(o => o.text.endsWith('--' + po.buyer));
      await this.type('#wo-customer', custOpt.value);
      await this.type('#wo-po', po.poNo);
      await this.type('#wo-freight', 'Truck');
      await this.click('#wo-save');
      woNo = (await this.el('#wo-number')).textContent.trim();
      this.log(`  Work order ${woNo} created`);
    }

    // 6.7 Create the sales order
    await this.nav('/oe/so');
    await this.clickNav('#btn-add');
    await this.click('#f-customer-pick');
    await this.type('#cp-search', parentName);
    const li = await this.until(() => this.qa('#cp-results [data-cid]').find(x => x.textContent.includes('--' + parentName)), 5000, 'customer in search');
    await this.click(li);
    if (this.q('#cp-current')) {
      let found = false;
      const total = +this.q('#cp-nav small').textContent.split(' of ')[1];
      for (let i = 0; i < total; i++) {
        if (this.q('#cp-current').textContent.endsWith('--' + po.shipToName)) { found = true; break; }
        await this.click('#cp-next');
      }
      if (!found) { while (!this.q('#cp-current').textContent.endsWith('--' + parentName)) await this.click('#cp-next'); this.log('  Site not listed: entered under the parent account.', 'w'); }
    }
    const prev = this.ready();
    await this.click(this.q('#cp-select') || li);
    await this.until(() => this.q('#f-customer')?.value, 8000, 'customer selected');
    await this.pause();
    // Ship to: the address on the PO, never left on the billing default
    const shipOpt = [...this.q('#f-shipto').options].find(o => o.dataset.addr === po.shipTo) || [...this.q('#f-shipto').options].find(o => o.dataset.type === 'Shipping');
    if (shipOpt) await this.type('#f-shipto', shipOpt.value);
    const shipProv = (po.shipTo.match(/\b(ON|BC|QC|NS|AB|MB|SK|NB|NL|PE)\b/) || [])[1];
    if (this.q('#f-terms').value !== 'Net 30') { this.log(`  Payment terms were ${this.q('#f-terms').value}. Set to Net 30.`, 'w'); await this.type('#f-terms', 'Net 30'); }
    await this.type('#f-custpo', po.poNo);
    if (quoteId) await this.type('#f-ref', quoteId);
    if (woNo) await this.type('#f-wono', woNo);
    // Shipping method rules from the SOP
    const ups = notes.join(' ').match(/UPS account:?\s*([\w-]+)/i);
    const pickup = /pick(ed)? ?up/i.test(notes.join(' ') + ' ' + po.notes);
    let via = '', message = po.notes;
    if (woNo) via = 'Company Delivery';
    else if (lines.some(l => /REAGENT|LIQUID/i.test(l.it.name))) via = 'Purolator';
    else if (pickup) { via = 'Customer pick-up'; message = [message, 'Customer pick-up. Warehouse to advise weight and skid size when ready.'].filter(Boolean).join(' '); }
    else if (ups) { via = 'Customer UPS account'; message = [message, `Ship on customer's UPS account ${ups[1]}.`].filter(Boolean).join(' '); }
    if (via) await this.type('#f-shipvia', via);
    if (message) await this.type('#f-message', message);
    await this.click('#f-attach');
    await this.click(await this.el(`#att-list li[data-name="${CSS.escape(po.file)}"]`));
    await this.until(() => this.q('#f-attachments')?.textContent.includes(po.poNo), 5000, 'attachment');
    // 6.8 Entries
    const short = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (i > 0) { await this.click('#add-line'); }
      await this.type(await this.el(`#entries tr[data-line="${i}"] [data-k="itemId"]`), l.it.id);
      await this.until(() => this.q(`#entries [data-k="desc"][data-l="${i}"]`)?.value, 4000, 'item details');
      await this.type(this.q(`#entries [data-k="desc"][data-l="${i}"]`), l.desc);
      await this.type(this.q(`#entries tr[data-line="${i}"] [data-k="qty"]`), String(l.qty));
      await this.type(this.q(`#entries tr[data-line="${i}"] [data-k="unit"]`), l.it.unit);
      await this.type(this.q(`#entries tr[data-line="${i}"] [data-k="price"]`), String(l.price));
      if (shipProv === 'BC' || shipProv === 'QC') await this.type(this.q(`#entries [data-k="tax"][data-l="${i}"]`), 'BC standard');
      const onHand = this.q(`[data-onhand="${i}"]`).textContent.trim();
      if (onHand !== '' && +onHand <= l.qty) short.push(`${l.it.id}: ordered ${l.qty}, on hand ${onHand}`);
    }
    if (shipProv === 'BC' || shipProv === 'QC') this.log(`  Ship-to in ${shipProv}: BC standard tax on every line. Total ${this.q('#sum-total').textContent}`);
    // 6.9 Post
    const err = await this.post();
    if (err) { this.log(`  ✗ Post refused: ${err}`, 'e'); return; }
    // find the posted order by customer PO
    await this.type('[data-filter="customerPO"]', po.poNo); await this.enterNav('[data-filter="customerPO"]');
    const row = await this.el('#list-table tbody tr[data-id]');
    const soId = row.dataset.id, docNo = row.dataset.docno;
    this.clearFilters();
    this.log(`  ${docNo} posted`, 'ok');
    await this.nav('/oe/so/' + soId);
    if (short.length) {
      this.log(`  Short stock (${short.join('; ')}): notifying stock and purchasing, copy to the blue folder.`, 'w');
      await this.click('#ma-notify'); await this.click('#nt-send');
      await this.click('#ma-blue');
    }
    if (priceIssue) {
      await this.clickNav('#ma-held');
      this.log(`  ${docNo} on the held-orders list. Not printed for the warehouse.`, 'w');
      await this.nav('/mail/compose/' + mailId);
      const b = await this.el('#cm-body');
      await this.type(b, `Hello,\n\nThank you for PO ${po.poNo}. The price on the PO does not match our quote ${quoteId} (${priceIssue}). Could you please send a revised PO?\n\n` + b.value);
      await this.type('#cm-sig', 'sig2');
      await this.clickNav('#cm-send');
      this.log('  Revised PO requested from the customer.');
      return;
    }
    if (short.length) { this.log(`  ${docNo} filed in the blue folder until the stock arrives.`, 'w'); return; }
    await this.click('#btn-print');
    if (!this.q('#pe-print').checked) await this.click('#pe-print');
    if (this.q('#pe-email').checked) await this.click('#pe-email');
    { const pv = this.ready(); await this.click('#pe-ok'); await this.settle(pv); }
    this.log(`  ${docNo} page 1 printed for the warehouse.`, 'ok');
  },

  /* ================= Warehouse (human step, simulated) ================= */
  async warehouse() {
    await this.nav('/wh');
    const links = this.qa('a[href^="#/wh/ship/"]').map(a => a.getAttribute('href').replace(/^#\//, ''));
    if (!links.length) { this.log('Nothing with the warehouse.'); return; }
    for (const l of links) { await this.nav(l); await this.clickNav('#wh-save'); this.log(`Shipped ${l.split('/').pop()} and returned the paperwork.`); }
  },

  /* ================= Process 2: shipping ================= */
  async process2() {
    this.clearFilters();
    await this.loadItems();
    await this.nav('/wh');
    const papers = this.qa('#paperwork tr[data-filed="0"]').map(tr => ({ docNo: tr.dataset.so, soId: tr.dataset.soid, po: tr.dataset.po, carrier: tr.dataset.carrier, shipped: JSON.parse(tr.dataset.shipped) }));
    if (!papers.length) { this.log('No returned paperwork waiting.'); return; }
    for (const p of papers) await this.ship(p);
  },

  async ship(p) {
    this.log(`📦 ${p.docNo} (PO ${p.po}) shipped by ${p.carrier}`, 's');
    // 7.0 match the tracking list line by customer PO
    await this.nav('/wh/tracking');
    const tr = this.qa('#tracking-table tbody tr').filter(r => r.dataset.po === p.po).pop();
    const trk = tr ? { tracking: tr.dataset.tracking, cost: tr.dataset.cost, eta: tr.dataset.eta, carrier: tr.dataset.carrier } : null;
    if (!trk && ['UPS', 'Purolator'].includes(p.carrier)) { this.log('  ✗ No tracking line for this PO yet. Try again after the next import.', 'e'); return; }
    if (trk) this.log(`  Tracking ${trk.tracking}, freight ${trk.cost}, ETA ${trk.eta}`);
    // 7.1 find the order: % + number
    await this.nav('/oe/so');
    await this.type('[data-filter="docNo"]', '%' + p.docNo.replace(/\D/g, '')); await this.enterNav('[data-filter="docNo"]');
    const count = this.q('#record-count').textContent;
    const row = this.q(`#list-table tr[data-docno="${CSS.escape(p.docNo)}"]`);
    if (!row) { this.log(`  ✗ ${p.docNo} not found (${count}).`, 'e'); return; }
    // 7.2 Convert → Inventory Fulfillment (never Close-Out)
    await this.click(this.q('[data-convert]', row));
    await this.clickNav('#convert-menu [data-to="if"]');
    this.clearFilters();
    if (!this.q('#f-convfrom')?.value.includes(p.docNo)) { this.log('  ✗ Converted from does not show this order.', 'e'); return; }
    // 7.3 quantities = what shipped
    let partial = false;
    for (let i = this.qa('#entries tbody tr[data-line]').length - 1; i >= 0; i--) {
      const tr2 = this.q(`#entries tr[data-line="${i}"]`);
      const id = this.q('[data-k="itemId"]', tr2).value.split('--')[0].trim();
      const s = p.shipped.find(x => x.item === id);
      const cur = +this.q('[data-k="qty"]', tr2).value;
      if (!s) { partial = true; await this.click(this.q('[data-rm]', tr2)); continue; }
      if (s.shipped !== cur) { partial = true; await this.type(this.q('[data-k="qty"]', tr2), String(s.shipped)); }
    }
    if (partial) this.log('  Partial shipment: only what shipped is fulfilled.', 'w');
    // freight surcharge line from the order range
    const sub = parseFloat(this.q('#sum-sub').textContent.replace(/,/g, ''));
    const code = sub >= 1000 ? '903' : sub >= 300 ? '902' : '901';
    await this.click('#add-line');
    const n = this.qa('#entries tbody tr[data-line]').length - 1;
    await this.type(await this.el(`#entries tr[data-line="${n}"] [data-k="itemId"]`), code);
    this.log(`  Freight surcharge ${code} added (goods ${sub.toFixed(2)})`);
    if (this.q('#f-shipvia').value !== p.carrier && [...this.q('#f-shipvia').options].some(o => o.text === p.carrier)) await this.type('#f-shipvia', p.carrier);
    // shipping dates: tracking + shipped date
    if (this.q('#ship-body').hidden) await this.click('#ship-toggle');
    if (trk) await this.type('#f-tracking', trk.tracking);
    await this.type('#f-shipped', todayISO());
    // Post (number already used → -1, -2 for later shipments)
    let docNo = p.docNo;
    for (let k = 0; k < 5; k++) {
      await this.type('#f-docno', docNo);
      const err = await this.post();
      if (!err) break;
      if (!/already exists/.test(err)) { this.log('  ✗ ' + err, 'e'); return; }
      docNo = `${p.docNo}-${k + 1}`;
    }
    this.log(`  Fulfillment ${docNo} posted`, 'ok');
    // 7.4 packing slip
    await this.nav('/oe/if');
    await this.type('[data-filter="docNo"]', '%' + docNo.replace(/^SO-/, '')); await this.enterNav('[data-filter="docNo"]');
    const frow = this.q(`#list-table tr[data-docno="${CSS.escape(docNo)}"]`);
    await this.click(this.q('[data-print]', frow));
    if (!this.q('#pe-print').checked) await this.click('#pe-print');
    const emailed = this.q('#pe-email').checked;
    if (emailed) {
      await this.type('#pe-template', '23');
      const t = [...this.q('#pe-templates').options].find(o => o.value.startsWith('23'));
      await this.type('#pe-template', t.value);
      if (this.q('#pe-to').value.includes('@') && !this.q('#pe-to').value.startsWith('shipping-records')) { this.log('  ✗ Template 23 did not apply. Not sending.', 'e'); return; }
    }
    const prev = this.ready(); await this.click('#pe-ok'); await this.settle(prev);
    this.clearFilters();
    this.log('  Packing slip printed' + (emailed ? ' and emailed with template 23' : ''));
    // paperwork to the blue folder
    await this.nav('/wh');
    const fb = this.q(`#paperwork tr[data-soid="${CSS.escape(p.soId)}"][data-filed="0"] [data-file]`);
    if (fb) await this.clickNav(fb);
    // 7.5 email 2: reply in the same thread with carrier, tracking, ETA
    await this.nav('/mail/Sent');
    await this.type('#mail-search', p.po); await this.enterNav('#mail-search');
    const sent = this.q('[data-mail]');
    if (sent) {
      await this.clickNav(sent);
      await this.clickNav('#mail-reply');
      const b = await this.el('#cm-body');
      const ship = trk ? `Your order (PO ${p.po}) shipped today by ${trk.carrier}.\nTracking number: ${trk.tracking}\nExpected delivery: ${fmtDate(trk.eta)}` : `Your order (PO ${p.po}) is ready${p.carrier === 'Customer pick-up' ? ' for pick-up' : ' and on its way by ' + p.carrier}.`;
      await this.type(b, `Hello,\n\n${ship}${partial ? '\nThe remaining items will follow and we will send tracking when they ship.' : ''}\n\n` + b.value);
      await this.type('#cm-sig', 'sig2');
      await this.clickNav('#cm-send');
      this.log('  Email 2 sent: carrier, tracking and ETA');
    } else this.log('  ✗ No confirmation email found to reply to.', 'e');
    // move the thread to PO Completed once nothing is left to ship
    await this.nav('/oe/so');
    await this.type('[data-filter="docNo"]', '%' + p.docNo.replace(/\D/g, '')); await this.enterNav('[data-filter="docNo"]');
    const state = this.q(`#list-table tr[data-docno="${CSS.escape(p.docNo)}"] [data-col="state"]`)?.textContent;
    this.clearFilters();
    if (state === 'Converted') {
      await this.nav('/mail/Working');
      await this.type('#mail-search', p.po); await this.enterNav('#mail-search');
      const orig = this.q('[data-mail]');
      if (orig) {
        // one email can carry several POs: move it only when every one of them has shipped
        await this.clickNav(orig);
        const others = this.qa('#mail-attachments [data-po]').map(a => a.textContent.match(/[\w-]*\d[\w-]*/)?.[0]).filter(n => n && !n.includes(p.po) && !p.po.includes(n.replace(/^PO_?/, '')));
        let open = [];
        for (const n of others) {
          const poNo = n.replace(/^PO_?/, '');
          await this.nav('/oe/so'); await this.type('[data-filter="customerPO"]', poNo); await this.enterNav('[data-filter="customerPO"]');
          const st = this.q('#list-table [data-col="state"]')?.textContent; this.clearFilters();
          if (st !== 'Converted') open.push(poNo);
        }
        if (open.length) this.log(`  Email stays in Working: PO ${open.join(', ')} in the same email has not shipped yet.`);
        else { await this.nav('/mail/msg/' + orig.dataset.mail); const pv = this.ready(); await this.type('#mail-move', 'PO Completed'); await this.settle(pv); this.log('  Emails moved to PO Completed', 'ok'); }
      }
    }
    this.clearFilters();
    await this.nav('/mail/Inbox');
  },
};
window.Bot = Bot;
