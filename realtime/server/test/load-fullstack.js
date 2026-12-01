'use strict';

/**
 * Full-stack load test against a live site: real PHP + DB + realtime, inside an
 * isolated "LC Loadtest …" workspace that no real agent can see.
 *
 *   node test/load-fullstack.js setup      # signup workspace + staff (saved to test/.loadtest-state.json)
 *   node test/load-fullstack.js run        # staff log in, visitors chat, invariants checked
 *   node test/load-fullstack.js            # setup (if needed) + run
 *
 * Env: LC_BASE (https://livechat.360cloud.site), ADMINS=25, AGENTS=25, VISITORS=50,
 *      DURATION_S=180, RAMP_S=90 (visitor arrival window; keeps geo lookups under ip-api's 45/min).
 *
 * Afterwards on the server: php tools/loadtest-cleanup.php --company="<company>" [--apply]
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const { percentile, sleep } = require('./helpers');

const BASE = String(process.env.LC_BASE || 'https://livechat.360cloud.site').replace(/\/+$/, '');
const ADMINS = parseInt(process.env.ADMINS || '25', 10);
const AGENTS = parseInt(process.env.AGENTS || '25', 10);
const VISITORS = parseInt(process.env.VISITORS || '50', 10);
const DURATION_S = parseInt(process.env.DURATION_S || '180', 10);
const RAMP_S = parseInt(process.env.RAMP_S || '90', 10);
const POLL_MS = parseInt(process.env.POLL_MS || '4000', 10);
const MAX_CHATS_PER_STAFF = parseInt(process.env.MAX_CHATS_PER_STAFF || '2', 10);
const STATE_FILE = path.join(__dirname, '.loadtest-state.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 lc-loadtest';

const t0 = Date.now();
const since = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
const log = (...a) => console.log('[' + since() + ']', ...a);
const fmt = (n) => (n === null || n === undefined ? '-' : Math.round(n));

// ---------- metrics ----------
const http = {};       // endpoint → { lat: [], codes: {} }
const violations = []; // { kind, detail }
const counters = {};
const lat = { v2a: [], a2v: [], accept: [] };
function bump(k, n) { counters[k] = (counters[k] || 0) + (n || 1); }
function violate(kind, detail) {
  bump('violation:' + kind);
  if (violations.filter((v) => v.kind === kind).length < 5) violations.push({ kind, detail, at: since() });
}

// ---------- HTTP with a per-client cookie jar ----------
function jar() { return { cookies: {} }; }
function cookieHeader(j) { return Object.entries(j.cookies).map(([k, v]) => k + '=' + v).join('; '); }
function storeCookies(j, res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  list.forEach((c) => {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) j.cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  });
}

async function req(j, method, urlPath, opts) {
  opts = opts || {};
  const label = opts.label || urlPath.split('?')[0];
  const m = http[label] || (http[label] = { lat: [], codes: {} });
  const headers = { 'User-Agent': UA, Accept: opts.html ? 'text/html' : 'application/json' };
  if (j && Object.keys(j.cookies).length) headers.Cookie = cookieHeader(j);
  let body;
  if (opts.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(opts.form).toString();
  } else if (opts.json) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.json);
  }
  const started = Date.now();
  let res;
  try {
    res = await fetch(BASE + urlPath, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(20000) });
  } catch (e) {
    m.codes.ERR = (m.codes.ERR || 0) + 1;
    return { status: 0, error: e.message };
  }
  if (j) storeCookies(j, res);
  const text = await res.text().catch(() => '');
  m.lat.push(Date.now() - started);
  m.codes[res.status] = (m.codes[res.status] || 0) + 1;
  let data = null;
  if (!opts.html) { try { data = JSON.parse(text); } catch (e) { data = null; } }
  return { status: res.status, data, text, location: res.headers.get('location') || '' };
}

async function pool(items, size, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  }));
  return out;
}

// ---------- WebSocket ----------
function wsConnect(url, token, onEvent) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { 'User-Agent': UA, Origin: BASE } });
    const timer = setTimeout(() => { try { ws.terminate(); } catch (e) {} reject(new Error('ws auth timeout')); }, 15000);
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch (e) { return; }
      if (msg.type === 'ping') { if (ws.readyState === 1) ws.send('{"type":"pong"}'); return; }
      if (msg.type === 'auth.ok') { clearTimeout(timer); resolve(ws); return; }
      if (msg.type === 'auth.error') { clearTimeout(timer); reject(new Error('ws auth.error')); return; }
      if (onEvent) onEvent(msg);
    });
    ws.on('error', (e) => { bump('ws:error'); });
    ws.on('close', () => { bump('ws:closed'); });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
  });
}

// ---------- setup ----------
async function setup() {
  if (fs.existsSync(STATE_FILE)) {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    log('reusing workspace "' + s.company + '" (' + s.staff.length + ' staff) from ' + path.basename(STATE_FILE));
    return s;
  }
  const d = new Date();
  const stamp = String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '-'
    + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
  const run = crypto.randomBytes(3).toString('hex');
  const company = 'LC Loadtest ' + stamp + ' ' + run;
  const password = 'Lt-' + crypto.randomBytes(9).toString('base64url');
  const email = (n) => 'lcload-' + run + '-' + n + '@example.com';
  const owner = { email: email(0), role: 'admin', name: 'Load Admin 0' };

  log('signup "' + company + '"');
  const oj = jar();
  const su = await req(oj, 'POST', '/admin/login.php', {
    html: true, label: 'signup',
    form: { mode: 'signup', name: owner.name, email: owner.email, company_name: company, password },
  });
  if (su.status !== 302 || /login/.test(su.location)) throw new Error('signup failed: HTTP ' + su.status + ' → ' + su.location);

  const brandsPage = await req(oj, 'GET', '/admin/brands.php', { html: true });
  const keyMatch = brandsPage.text.match(/apply only to <code>([^<]+)<\/code>/)
    || brandsPage.text.match(/class="lc-brand-pick[\s\S]*?<small>([^<]+)<\/small>/);
  const brandKey = keyMatch ? keyMatch[1].trim() : '';
  if (!brandKey) throw new Error('could not read brand key from /admin/brands.php');
  const probe = await req(null, 'POST', '/api/widget-init.php', {
    label: 'widget-init(settings)',
    json: { brand_key: brandKey, visitor_uid: 'lcload-probe-' + run, settings_only: 1, public_ipv4: '185.199.111.250' },
  });
  if (!probe.data || !probe.data.success) throw new Error('brand key "' + brandKey + '" rejected by widget-init');
  log('brand_key=' + brandKey);

  const staff = [owner];
  for (let n = 1; n < ADMINS + AGENTS; n++) {
    staff.push({ email: email(n), role: n < ADMINS ? 'admin' : 'agent', name: (n < ADMINS ? 'Load Admin ' : 'Load Agent ') + n });
  }
  await pool(staff.slice(1), 4, async (s) => {
    const r = await req(oj, 'POST', '/admin/agents.php', {
      html: true, label: 'agents:add',
      form: { action: 'add', name: s.name, email: s.email, password, role: s.role, brand_id: '' },
    });
    if (r.status !== 200 && r.status !== 302) throw new Error('add ' + s.email + ' → HTTP ' + r.status);
  });
  const state = { company, brandKey, password, run, staff, createdAt: new Date().toISOString() };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  log('created ' + staff.length + ' staff (' + ADMINS + ' admin, ' + AGENTS + ' agent); state saved');
  return state;
}

// ---------- run ----------
async function run(state) {
  const brandKey = state.brandKey;
  const chats = new Map(); // cid → { visitor, owner (staff idx), status, supervisors:Set, closedPlan }
  const pendingV2A = new Map(); // nonce → { at, cid }
  const pendingA2V = new Map();
  let brandId = 0;
  let stopping = false;
  const supConfirmed = new Set();

  // Staff: login + realtime
  log('logging in ' + state.staff.length + ' staff');
  const staff = await pool(state.staff, 6, async (s, idx) => {
    const j = jar();
    const r = await req(j, 'POST', '/admin/login.php', { html: true, label: 'login', form: { mode: 'login', email: s.email, password: state.password } });
    if (r.status !== 302 || /login/.test(r.location)) { violate('login_failed', s.email + ' HTTP ' + r.status); return null; }
    const me = { idx, email: s.email, role: s.role, isAdmin: s.role === 'admin', jar: j, id: 0, owned: new Set(), supervising: new Set(), seenAll: new Set(), tabTurn: idx % 3 };
    const tok = await req(j, 'GET', '/api/realtime-token.php');
    if (!tok.data || !tok.data.success) { violate('agent_token', s.email + ' ' + tok.status); return me; }
    try {
      const claims = JSON.parse(Buffer.from(tok.data.token.split('.')[0], 'base64url').toString());
      me.id = parseInt(claims.agent_id, 10) || 0;
    } catch (e) {}
    const wsUrl = tok.data.realtime && tok.data.realtime.wsUrl;
    if (wsUrl) {
      try {
        me.ws = await wsConnect(wsUrl, tok.data.token, (msg) => onStaffFrame(me, msg));
        bump('ws:staff_connected');
      } catch (e) { violate('staff_ws', s.email + ' ' + e.message); }
    }
    return me;
  });
  const live = staff.filter(Boolean);
  const byAgentId = new Map(live.map((s) => [s.id, s]));
  log(live.length + ' staff logged in, ' + live.filter((s) => s.ws).length + ' on realtime');

  function onStaffFrame(me, msg) {
    if (msg.event !== 'message.new' || !msg.data) return;
    const m = msg.data.message || msg.data;
    const text = String((m && (m.message || m.body)) || '');
    const nonce = (text.match(/\[v:[a-z0-9]+\]/) || [])[0];
    if (!nonce) return;
    bump('frames:visitor_msg_to_staff');
    const p = pendingV2A.get(nonce);
    if (!p) return;
    const c = chats.get(p.cid);
    if (c && c.owner === me.idx && !p.done) { p.done = true; lat.v2a.push(Date.now() - p.at); }
  }

  // Visitors: arrive over RAMP_S
  const visitors = [];
  async function startVisitor(i) {
    const uid = 'lcload-' + state.run + '-v' + i + '-' + crypto.randomBytes(3).toString('hex');
    const ip = '185.199.' + (108 + Math.floor(i / 250)) + '.' + (1 + (i % 250));
    const v = { i, uid, ip, cid: 0, token: '', seq: 0, browsing: true };
    const r = await req(null, 'POST', '/api/widget-init.php', {
      json: { brand_key: brandKey, visitor_uid: uid, public_ipv4: ip, page_url: BASE + '/loadtest/page-' + i, name: 'Load Visitor ' + i, initial_message: 'hello from load visitor ' + i },
    });
    if (!r.data || !r.data.success || !r.data.conversation_id) { violate('widget_init', 'v' + i + ' HTTP ' + r.status + ' ' + JSON.stringify(r.data || r.text.slice(0, 80)).slice(0, 160)); return; }
    v.cid = parseInt(r.data.conversation_id, 10);
    v.token = r.data.chat_token;
    v.uid = r.data.visitor_uid || uid;
    brandId = brandId || parseInt(r.data.brand_id, 10) || 0;
    if (chats.has(v.cid)) violate('visitor_chat_collision', 'v' + i + ' landed in cid ' + v.cid + ' of another visitor');
    chats.set(v.cid, { visitor: v, owner: -1, status: r.data.status || 'waiting', supervisors: new Set() });
    bump('chats:created');
    const wsUrl = r.data.realtime && r.data.realtime.wsUrl;
    if (wsUrl && r.data.realtime_token) {
      try {
        v.ws = await wsConnect(wsUrl, r.data.realtime_token, (msg) => {
          if (msg.event !== 'message.new' || !msg.data) return;
          const text = String(((msg.data.message || {}).message) || '');
          const nonce = (text.match(/\[a:[a-z0-9]+\]/) || [])[0];
          if (!nonce) return;
          if ((parseInt(msg.data.conversation_id, 10) || v.cid) !== v.cid) violate('visitor_cross_chat', 'cid ' + v.cid + ' got a frame for ' + msg.data.conversation_id);
          const p = pendingA2V.get(nonce);
          if (p && !p.done) { p.done = true; lat.a2v.push(Date.now() - p.at); }
        });
        sendPresence(v);
        v.presenceTimer = setInterval(() => sendPresence(v), 15000);
      } catch (e) { violate('visitor_ws', 'v' + i + ' ' + e.message); }
    }
    visitors.push(v);
  }
  function sendPresence(v) {
    if (!v.ws || v.ws.readyState !== 1 || !v.browsing) return;
    v.ws.send(JSON.stringify({ type: 'client_event', event: 'visitor.presence', data: {
      conversation_id: v.cid, visitor_presence: { status: 'active', widget_open: true, page_visible: true, window_focused: true, presence_ts: Date.now() },
    } }));
  }
  const rampTimers = [];
  for (let i = 0; i < VISITORS; i++) {
    rampTimers.push(setTimeout(() => { if (!stopping) startVisitor(i).catch((e) => violate('visitor_crash', e.message)); }, Math.floor((RAMP_S * 1000 * i) / VISITORS)));
  }

  // Visitor chatter: each live chat sends every ~8s
  const chatterTimer = setInterval(() => {
    visitors.forEach((v) => {
      const c = chats.get(v.cid);
      if (!c || c.status === 'closed' || Math.random() > 0.5) return;
      const nonce = '[v:' + crypto.randomBytes(4).toString('hex') + ']';
      if (c.owner >= 0) pendingV2A.set(nonce, { at: Date.now(), cid: v.cid });
      req(null, 'POST', '/api/visitor-send.php', { json: { conversation_id: v.cid, chat_token: v.token, visitor_uid: v.uid, public_ipv4: v.ip, message: 'visitor says ' + nonce } })
        .then((r) => { if (!r.data || !r.data.success) bump('visitor_send_fail:' + r.status); });
    });
  }, 4000);

  // Staff loop
  function checkInbox(me, tab, data) {
    const rows = data.conversations || [];
    const waitingRows = rows.filter((r) => r.status === 'waiting' && !r.ip_blocked);
    rows.forEach((r) => {
      const rb = parseInt(r.brand_id, 10) || 0;
      if (brandId && rb && rb !== brandId) violate('cross_workspace_row', me.email + ' saw cid ' + r.id + ' brand ' + rb);
    });
    if (tab === 'waiting') {
      rows.forEach((r) => { if (r.status !== 'waiting') violate('unassigned_tab_non_waiting', me.email + ' cid ' + r.id + ' status=' + r.status + ' agent=' + r.agent_id); });
    }
    if (tab === 'active') {
      rows.forEach((r) => { if (r.status !== 'active' || (parseInt(r.agent_id, 10) || 0) !== me.id) violate('mychats_tab_not_mine', me.email + ' cid ' + r.id + ' status=' + r.status + ' agent=' + r.agent_id); });
    }
    if (tab === 'all' && !me.isAdmin) {
      rows.forEach((r) => {
        const aid = parseInt(r.agent_id, 10) || 0;
        if (r.status === 'active' && aid !== me.id && !r.is_supervising) violate('agent_all_shows_unsupervised_other', me.email + ' cid ' + r.id + ' owner=' + aid);
      });
    }
    if (tab === 'all' || tab === 'waiting') {
      bump('badge_checks');
      if (waitingRows.length !== (parseInt(data.waiting_count, 10) || 0)) {
        bump('badge_mismatch');
        if ((counters.badge_mismatch || 0) <= 3) log('badge ≠ list for ' + me.email + ' tab=' + tab + ': badge=' + data.waiting_count + ' list=' + waitingRows.length);
      }
    }
    if (rows.some((r) => chats.has(parseInt(r.id, 10)))) me.seesWorkspace = true;
    if (tab === 'all') {
      rows.forEach((r) => {
        const rid = parseInt(r.id, 10);
        if (r.is_supervising && !me.supervising.has(rid)) violate('supervising_without_click', me.email + ' cid ' + r.id);
        if (r.is_supervising && r.status === 'active' && me.supervising.has(rid)) supConfirmed.add(me.idx + ':' + rid);
        if (r.status === 'closed') me.seenAll.add('closed:' + r.id);
      });
      me.lastAll = rows;
      me.lastAllAt = Date.now();
    }
    return rows;
  }

  async function staffTick(me) {
    if (stopping) return;
    const tabs = ['all', 'waiting', 'active'];
    const tab = tabs[me.tabTurn++ % 3];
    const r = await req(me.jar, 'GET', '/api/agent-conversations.php?tab=' + tab, { label: 'inbox:' + tab });
    if (!r.data || !r.data.success) { bump('inbox_fail:' + r.status); return; }
    const rows = checkInbox(me, tab, r.data);

    // Grab waiting chats (contention is intentional: many staff race for the same one)
    if (me.owned.size < MAX_CHATS_PER_STAFF && tab !== 'active') {
      const waiting = rows.filter((x) => x.status === 'waiting' && chats.has(parseInt(x.id, 10)));
      if (waiting.length && Math.random() < 0.6) {
        const cid = parseInt(waiting[Math.floor(Math.random() * waiting.length)].id, 10);
        const started = Date.now();
        const a = await req(me.jar, 'POST', '/api/agent-accept.php', { json: { conversation_id: cid } });
        const c = chats.get(cid);
        if (a.data && a.data.success && !a.data.already_assigned) {
          lat.accept.push(Date.now() - started);
          if (c && c.owner >= 0 && c.owner !== me.idx) violate('double_accept', 'cid ' + cid + ' won by ' + live[c.owner].email + ' and ' + me.email);
          if (c) { c.owner = me.idx; c.status = 'active'; }
          me.owned.add(cid);
          bump('accept:won');
          if (me.ws && me.ws.readyState === 1) me.ws.send(JSON.stringify({ type: 'subscribe', channel: 'staff:conv:' + cid }));
        } else {
          bump('accept:lost');
        }
      }
    }

    // Reply on my chats
    for (const cid of me.owned) {
      const c = chats.get(cid);
      if (!c || c.status !== 'active' || Math.random() > 0.5) continue;
      const nonce = '[a:' + crypto.randomBytes(4).toString('hex') + ']';
      pendingA2V.set(nonce, { at: Date.now(), cid });
      const s = await req(me.jar, 'POST', '/api/agent-send.php', { json: { conversation_id: cid, message: 'agent reply ' + nonce } });
      if (!s.data || !s.data.success) bump('agent_send_fail:' + s.status + ':' + ((s.data && s.data.error) || '').slice(0, 40));
    }
  }

  const staffTimers = live.map((me, k) => setTimeout(function loop() {
    staffTick(me).catch((e) => violate('staff_crash', me.email + ' ' + e.message)).finally(() => {
      if (!stopping) me.timer = setTimeout(loop, POLL_MS * (0.75 + Math.random() * 0.5));
    });
  }, 500 + (k * POLL_MS) / live.length));

  // Explicit Supervise at ~45% of the run: up to 10 admins that see the workspace pick
  // another agent's chat; 5 agents try too (the server only lets admins view others' chats).
  setTimeout(async () => {
    const supers = live.filter((s) => s.isAdmin && s.seesWorkspace).slice(0, 10);
    const agentsTry = live.filter((s) => !s.isAdmin).slice(0, 5);
    for (const me of supers.concat(agentsTry)) {
      const target = Array.from(chats.entries()).find(([cid, c]) => c.status === 'active' && c.owner >= 0 && c.owner !== me.idx);
      if (!target) { bump('supervise:no_target'); continue; }
      const cid = target[0];
      me.supervising.add(cid);
      const r = await req(me.jar, 'POST', '/api/agent-supervise.php', { json: { conversation_id: cid }, label: me.isAdmin ? 'supervise(admin)' : 'supervise(agent)' });
      if (r.data && r.data.success) { target[1].supervisors.add(me.idx); bump(me.isAdmin ? 'supervise:admin_ok' : 'supervise:agent_ok'); } else { me.supervising.delete(cid); bump((me.isAdmin ? 'supervise:admin_denied:' : 'supervise:agent_denied:') + r.status); }
    }
    log('supervise: admins ok=' + (counters['supervise:admin_ok'] || 0) + '/' + supers.length + ', agents ok=' + (counters['supervise:agent_ok'] || 0) + '/' + agentsTry.length);
  }, DURATION_S * 450);

  // Close at ~65%: owners close half their chats. Those visitors: half keep browsing, half leave.
  setTimeout(async () => {
    let n = 0;
    for (const me of live) {
      for (const cid of Array.from(me.owned)) {
        if (Math.random() > 0.5) continue;
        const c = chats.get(cid);
        const r = await req(me.jar, 'POST', '/api/agent-close.php', { json: { conversation_id: cid } });
        if (r.data && r.data.success) {
          c.status = 'closed';
          c.closedAt = Date.now();
          me.owned.delete(cid);
          n++;
          if (n % 2 === 0) {
            c.leaves = true;
            c.visitor.browsing = false;
            clearInterval(c.visitor.presenceTimer);
            try { c.visitor.ws.close(); } catch (e) {}
          }
        } else bump('close_fail:' + r.status);
      }
    }
    log('closed ' + n + ' chats (half the visitors keep browsing, half leave)');
  }, DURATION_S * 650);

  // Health samples from Node
  const health = [];
  const healthTimer = setInterval(async () => {
    const h = await req(null, 'GET', '/lc-realtime/health?brief=1', { label: 'health' });
    if (h.data && h.data.process) health.push({ rss: h.data.process.rssMb, lag: h.data.eventLoopLagMs && h.data.eventLoopLagMs.p99, sockets: h.data.sockets && h.data.sockets.total });
  }, 5000);

  const progress = setInterval(() => {
    log('chats=' + chats.size + ' active=' + Array.from(chats.values()).filter((c) => c.status === 'active').length
      + ' v→a=' + lat.v2a.length + ' a→v=' + lat.a2v.length + ' violations=' + violations.length);
  }, 30000);

  await sleep(DURATION_S * 1000);
  stopping = true;
  rampTimers.forEach(clearTimeout);
  clearInterval(chatterTimer);
  clearInterval(progress);
  staffTimers.forEach(clearTimeout);
  live.forEach((s) => clearTimeout(s.timer));
  await sleep(3000);

  // Final: one All poll per staff, then judge closed rows
  await pool(live, 8, async (me) => {
    const r = await req(me.jar, 'GET', '/api/agent-conversations.php?tab=all', { label: 'inbox:all' });
    if (r.data && r.data.success) checkInbox(me, 'all', r.data);
  });
  const closed = Array.from(chats.entries()).filter(([, c]) => c.status === 'closed');
  const browsingClosed = closed.filter(([, c]) => !c.leaves);
  const leftClosed = closed.filter(([, c]) => c.leaves);
  const visibleIn = (cid) => live.filter((s) => (s.lastAll || []).some((r) => parseInt(r.id, 10) === cid)).length;
  const browsingShown = browsingClosed.map(([cid]) => visibleIn(cid));
  const leftShown = leftClosed.map(([cid]) => visibleIn(cid));
  const supChecks = live.flatMap((s) => Array.from(s.supervising).map((cid) => ({ s, cid })));
  const supShown = supChecks.filter(({ s, cid }) => supConfirmed.has(s.idx + ':' + cid)).length;
  const sees = (admin) => live.filter((s) => s.isAdmin === admin && s.seesWorkspace).length + '/' + live.filter((s) => s.isAdmin === admin).length;

  // Teardown: close remaining chats, log everyone out
  log('teardown: closing remaining chats, logging out');
  clearInterval(healthTimer);
  await pool(live, 6, async (me) => {
    for (const cid of me.owned) await req(me.jar, 'POST', '/api/agent-close.php', { json: { conversation_id: cid }, label: 'teardown:close' });
    await req(me.jar, 'GET', '/admin/logout.php', { html: true, label: 'logout' });
    try { me.ws && me.ws.terminate(); } catch (e) {}
  });
  visitors.forEach((v) => { clearInterval(v.presenceTimer); try { v.ws && v.ws.terminate(); } catch (e) {} });

  // ---------- report ----------
  const pct = (a) => 'p50=' + fmt(percentile(a, 50)) + ' p95=' + fmt(percentile(a, 95)) + ' p99=' + fmt(percentile(a, 99)) + ' max=' + fmt(percentile(a, 100)) + ' n=' + a.length;
  console.log('\n===== FULL-STACK RESULTS (' + BASE + ', workspace "' + state.company + '") =====');
  console.log('staff                 ' + live.length + '/' + state.staff.length + ' logged in (' + live.filter((s) => s.isAdmin).length + ' admin, ' + live.filter((s) => !s.isAdmin).length + ' agent), realtime ' + live.filter((s) => s.ws).length);
  console.log('see the workspace     admins ' + sees(true) + ', agents ' + sees(false) + ' (others were split into their own workspace)');
  console.log('visitors / chats      ' + visitors.length + '/' + VISITORS + ' visitors, ' + chats.size + ' chats');
  console.log('accept race           won=' + (counters['accept:won'] || 0) + ' lost=' + (counters['accept:lost'] || 0) + '  latency ' + pct(lat.accept));
  console.log('visitor → owner WS    ' + pct(lat.v2a) + ' (sent to assigned chats: ' + Array.from(pendingV2A.values()).length + ')');
  console.log('agent → visitor WS    ' + pct(lat.a2v) + ' (sent: ' + pendingA2V.size + ')');
  console.log('badge = Unassigned    ' + ((counters.badge_checks || 0) - (counters.badge_mismatch || 0)) + '/' + (counters.badge_checks || 0) + ' polls matched');
  console.log('supervise             ' + supShown + '/' + supChecks.length + ' supervised chats seen under Supervising on the supervisor\'s next All poll');
  const seers = live.filter((s) => s.seesWorkspace).length;
  console.log('closed, still browsing  shown on All for ' + (browsingShown.join(',') || '-') + ' of ' + seers + ' staff that see the workspace (expect all)');
  console.log('closed, visitor left    shown on All for ' + (leftShown.join(',') || '-') + ' of ' + seers + ' (expect 0 once Left lands)');
  console.log('\nHTTP endpoint latency (ms) and status codes:');
  Object.keys(http).sort().forEach((k) => {
    console.log('  ' + k.padEnd(34) + pct(http[k].lat).padEnd(44) + JSON.stringify(http[k].codes));
  });
  const rss = health.map((h) => h.rss).filter(Boolean);
  const lag = health.map((h) => h.lag).filter((x) => x !== undefined);
  if (health.length) console.log('Node                  RSS ' + fmt(rss[0]) + '→' + fmt(rss[rss.length - 1]) + 'MB, loop lag p99 max ' + fmt(Math.max(...lag, 0)) + 'ms, sockets max ' + Math.max(...health.map((h) => h.sockets || 0)));
  const other = Object.keys(counters).filter((k) => /fail|error|closed/.test(k));
  if (other.length) console.log('counters              ' + other.map((k) => k + '=' + counters[k]).join(' '));
  console.log('\nInvariant violations: ' + (violations.length ? '' : 'none'));
  Object.keys(counters).filter((k) => k.startsWith('violation:')).forEach((k) => console.log('  ' + k.slice(10) + ' ×' + counters[k]));
  violations.forEach((v) => console.log('    [' + v.at + '] ' + v.kind + ': ' + v.detail));
  console.log('\nCleanup on the server:  php tools/loadtest-cleanup.php --company="' + state.company + '" --apply');
}

(async () => {
  const mode = process.argv[2] || 'all';
  const state = await setup();
  if (mode === 'setup') return;
  await run(state);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
