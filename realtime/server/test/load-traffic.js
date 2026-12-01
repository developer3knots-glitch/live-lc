'use strict';

/**
 * Traffic-page lifecycle load test against a live site, inside an isolated
 * "LC Loadtest …" workspace. Visitors behave like the widget (settings init, page
 * views/hops/pings, presence socket, visit.event outbox, chat socket, Left beacons)
 * and every Traffic row transition is checked twice: on the owner's realtime socket
 * (traffic.changed latency) and on /api/agent-traffic.php (what the page reconciles to).
 *
 *   node test/load-traffic.js          # setup (if needed) + run
 *
 * Chats run one at a time (all simulated visitors share this machine's IP, and the
 * server joins same-IP chats), while every visitor browses concurrently.
 *
 * Env: LC_BASE (https://livechat.360cloud.site), VISITORS=50, RAMP_S=75
 * Afterwards on the server: php tools/loadtest-cleanup.php --company="<company>" --apply
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const { percentile, sleep } = require('./helpers');

const BASE = String(process.env.LC_BASE || 'https://livechat.360cloud.site').replace(/\/+$/, '');
const VISITORS = parseInt(process.env.VISITORS || '50', 10);
const RAMP_S = parseInt(process.env.RAMP_S || '75', 10);
const STATE_FILE = path.join(__dirname, '.loadtest-traffic-state.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 lc-loadtest';
const BROWSE_ROLES = ['browse_leave', 'browse_crash', 'return_later', 'quick_reload'];
const CHAT_ROLES = ['chat_agent_close', 'chat_visitor_close', 'proactive', 'chat_then_leave', 'two_device', 'queued_visitor_close'];
const ROLES = BROWSE_ROLES.concat(CHAT_ROLES);

const t0 = Date.now();
const since = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
const log = (...a) => console.log('[' + since() + ']', ...a);
const fmt = (n) => (n === null || n === undefined ? '-' : Math.round(n));
const hex = (n) => crypto.randomBytes(n).toString('hex');

const http = {};
const counters = {};
const violations = [];
const lat = { v2a: [], a2v: [] };
function bump(k, n) { counters[k] = (counters[k] || 0) + (n || 1); }
function violate(kind, detail) {
  bump('violation:' + kind);
  if (violations.filter((v) => v.kind === kind).length < 6) violations.push({ kind, detail, at: since() });
}

function jar() { return { cookies: {} }; }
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
  if (j && Object.keys(j.cookies).length) headers.Cookie = Object.entries(j.cookies).map(([k, v]) => k + '=' + v).join('; ');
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
    return { status: 0, error: e.message, data: null, text: '' };
  }
  if (j) storeCookies(j, res);
  const text = await res.text().catch(() => '');
  m.lat.push(Date.now() - started);
  m.codes[res.status] = (m.codes[res.status] || 0) + 1;
  let data = null;
  if (!opts.html) { try { data = JSON.parse(text); } catch (e) { data = null; } }
  return { status: res.status, data, text, location: res.headers.get('location') || '' };
}

function wsOpen(url, token, onFrame) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { 'User-Agent': UA, Origin: BASE } });
    const timer = setTimeout(() => { try { ws.terminate(); } catch (e) {} reject(new Error('ws auth timeout')); }, 15000);
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch (e) { return; }
      if (msg.type === 'ping') { if (ws.readyState === 1) ws.send('{"type":"pong"}'); return; }
      if (msg.type === 'auth.ok') { clearTimeout(timer); resolve(ws); return; }
      if (msg.type === 'auth.error') { clearTimeout(timer); reject(new Error('ws auth.error')); return; }
      if (onFrame) onFrame(msg);
    });
    ws.on('error', () => bump('ws:error'));
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
  });
}
function wsSend(ws, obj) {
  if (!ws || ws.readyState !== 1) return false;
  ws.send(JSON.stringify(obj));
  return true;
}

// ---------- setup: workspace with only the owner (the owner sees every brand row) ----------
async function setup() {
  if (fs.existsSync(STATE_FILE)) {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    log('reusing workspace "' + s.company + '" from ' + path.basename(STATE_FILE));
    return s;
  }
  const d = new Date();
  const stamp = String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '-'
    + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0');
  const run = hex(3);
  const company = 'LC Loadtest ' + stamp + ' ' + run;
  const password = 'Lt-' + crypto.randomBytes(9).toString('base64url');
  const email = 'lcload-' + run + '-0@example.com';
  log('signup "' + company + '"');
  const oj = jar();
  const su = await req(oj, 'POST', '/admin/login.php', {
    html: true, label: 'signup',
    form: { mode: 'signup', name: 'Load Admin 0', email, company_name: company, password },
  });
  if (su.status !== 302 || /login/.test(su.location)) throw new Error('signup failed: HTTP ' + su.status + ' → ' + su.location);
  const brandsPage = await req(oj, 'GET', '/admin/brands.php', { html: true });
  const keyMatch = brandsPage.text.match(/apply only to <code>([^<]+)<\/code>/)
    || brandsPage.text.match(/class="lc-brand-pick[\s\S]*?<small>([^<]+)<\/small>/);
  const brandKey = keyMatch ? keyMatch[1].trim() : '';
  if (!brandKey) throw new Error('could not read brand key from /admin/brands.php');
  const state = { company, brandKey, password, run, email, createdAt: new Date().toISOString() };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  log('brand_key=' + brandKey + ' (state saved)');
  return state;
}

// ---------- run ----------
async function run(state) {
  const brandKey = state.brandKey;
  const visitors = [];
  const byCid = new Map();
  const pendingV2A = new Map();
  const pendingA2V = new Map();
  let stopping = false;

  // Owner: login + realtime (brand inbox carries traffic.changed)
  const owner = { jar: jar() };
  const lr = await req(owner.jar, 'POST', '/admin/login.php', { html: true, label: 'login', form: { mode: 'login', email: state.email, password: state.password } });
  if (lr.status !== 302 || /login/.test(lr.location)) throw new Error('owner login failed HTTP ' + lr.status);
  const tok = await req(owner.jar, 'GET', '/api/realtime-token.php');
  if (!tok.data || !tok.data.success) throw new Error('owner realtime token failed');
  const wsUrl = tok.data.realtime && tok.data.realtime.wsUrl;
  owner.ws = await wsOpen(wsUrl, tok.data.token, onOwnerFrame);
  log('owner logged in, realtime on ' + wsUrl);

  // ---- checks: Traffic state (HTTP poll) + traffic.changed frame (WS) ----
  const checks = [];
  const results = {};
  let allRows = new Map();
  let leftRows = new Map();
  let allAt = 0;
  let leftAt = 0;
  const trafficFrames = [];

  function result(name) {
    return results[name] || (results[name] = { pass: 0, fail: 0, poll: [], frame: [], frameMiss: 0, fails: [] });
  }
  /**
   * spec: { state(A, L) → bool, frame(d) → bool, needLeft, timeoutS }.
   * Clock starts at the visitor's last action (v.actAt): the server publishes inside
   * the request, so the frame often lands before the HTTP reply does.
   */
  function expect(v, name, spec) {
    return new Promise((resolve) => {
      const c = Object.assign({ v, name, at: v.actAt || Date.now(), timeoutS: 10, resolve }, spec);
      checks.push(c);
      if (c.frame) {
        for (const f of trafficFrames) {
          if (f.at < c.at || !frameIsFor(f.d, v)) continue;
          let ok = false;
          try { ok = !!c.frame(f.d); } catch (e) { ok = false; }
          if (ok) { c.frameMs = f.at - c.at; break; }
        }
      }
    });
  }
  function frameIsFor(d, v) {
    return String(d.visitor_uid || '') === v.uid || (v.visitorId > 0 && parseInt(d.visitor_id, 10) === v.visitorId);
  }
  function rowsFor(c) { return { A: allRows.get(c.v.uid), L: leftRows.get(c.v.uid) }; }
  function evaluate() {
    const now = Date.now();
    for (const c of checks) {
      if (c.done) continue;
      const { A, L } = rowsFor(c);
      if (c.pollMs === undefined && allAt > c.at && (!c.needLeft || leftAt > c.at)) {
        let ok = false;
        try { ok = !!c.state(A, L); } catch (e) { ok = false; }
        if (ok) { c.pollMs = now - c.at; c.row = A || L; }
      }
      const expired = now - c.at > c.timeoutS * 1000;
      const frameDone = !c.frame || c.frameMs !== undefined;
      if ((c.pollMs !== undefined && (frameDone || expired)) || expired) {
        c.done = true;
        const r = result(c.name);
        if (c.pollMs !== undefined) { r.pass++; r.poll.push(c.pollMs); } else {
          r.fail++;
          if (r.fails.length < 4) r.fails.push(c.v.label + ' all=' + (A ? A.status + '/' + (A.conversation_id || '-') + '/' + A.activity_label + '/t' + A.time_on_pages_seconds : 'none') + ' left=' + (L ? L.status : 'none'));
        }
        if (c.frame) { if (c.frameMs !== undefined) r.frame.push(c.frameMs); else r.frameMiss++; }
        c.resolve(c.pollMs !== undefined ? (c.row || A || L) : null);
      }
    }
  }
  function onOwnerFrame(msg) {
    if (msg.event === 'traffic.changed' && msg.data) {
      const d = msg.data;
      bump('frames:traffic');
      const now = Date.now();
      trafficFrames.push({ at: now, d });
      for (const c of checks) {
        if (c.done || !c.frame || c.frameMs !== undefined) continue;
        if (!frameIsFor(d, c.v)) continue;
        let ok = false;
        try { ok = !!c.frame(d); } catch (e) { ok = false; }
        if (ok) c.frameMs = now - c.at;
      }
      return;
    }
    if (msg.event === 'message.new' && msg.data) {
      const m = msg.data.message || msg.data;
      const nonce = (String((m && (m.message || m.body)) || '').match(/\[v:[a-f0-9]+\]/) || [])[0];
      const p = nonce && pendingV2A.get(nonce);
      if (p && !p.done) { p.done = true; lat.v2a.push(Date.now() - p.at); }
      return;
    }
    if (/typing/i.test(String(msg.event || ''))) bump('frames:typing_to_staff');
  }

  // Poll Traffic like the page reconciles: All often, Left less often
  async function pollAll() {
    const at = Date.now();
    const r = await req(owner.jar, 'GET', '/api/agent-traffic.php?tab=all', { label: 'traffic:all' });
    if (!r.data || !r.data.success) { bump('traffic_poll_fail:' + r.status); return; }
    const m = new Map();
    (r.data.visitors || []).forEach((row) => m.set(String(row.visitor_uid), row));
    for (const v of visitors) {
      const row = m.get(v.uid);
      const prev = allRows.get(v.uid);
      if (row) {
        v.visitorId = v.visitorId || parseInt(row.visitor_id, 10) || 0;
        v.brandId = v.brandId || parseInt(row.brand_id, 10) || 0;
        if (prev && row.status !== 'left' && prev.status !== 'left' && !v.allowReset
            && row.time_on_pages_seconds < prev.time_on_pages_seconds - 2) {
          violate('timer_went_back', v.label + ' ' + prev.time_on_pages_seconds + 's → ' + row.time_on_pages_seconds + 's (' + row.status + ')');
        }
        if (v.chatActive && row.status === 'browsing') violate('open_chat_shown_as_browsing', v.label + ' cid ' + v.cid);
        if (v.chatActive && !row.conversation_id) violate('open_chat_without_open_chat_button', v.label);
        if (!v.chatActive && !v.chatQueued && row.conversation_id && row.status === 'browsing') violate('browsing_row_kept_chat', v.label + ' cid ' + row.conversation_id);
        v.seen = true;
      } else if (v.onSite && v.seen && !v.transitionUntil) {
        violate('row_missing_while_on_site', v.label + ' (' + v.role + ')');
      }
    }
    allRows = m;
    allAt = at;
    evaluate();
  }
  async function pollLeft() {
    const at = Date.now();
    const r = await req(owner.jar, 'GET', '/api/agent-traffic.php?tab=left', { label: 'traffic:left' });
    if (!r.data || !r.data.success) { bump('traffic_poll_fail:' + r.status); return; }
    const m = new Map();
    (r.data.visitors || []).forEach((row) => m.set(String(row.visitor_uid), row));
    leftRows = m;
    leftAt = at;
    evaluate();
  }
  let polling = true;
  (async function loopAll() { while (polling) { await pollAll().catch(() => {}); await sleep(1500); } })();
  (async function loopLeft() { while (polling) { await pollLeft().catch(() => {}); await sleep(3000); } })();
  const evalTimer = setInterval(evaluate, 500);

  // ---- expectations ----
  const isBrowsing = (A) => A && A.status === 'browsing' && !A.conversation_id;
  const isLeft = (A, L) => !A && L && L.status === 'left';
  async function expAppear(v, label) {
    const row = await expect(v, label || 'appear: Browsing', { state: isBrowsing, frame: (d) => d.presence === 'browsing', timeoutS: 10 });
    if (row) {
      const maxT = (Date.now() - v.visitStartAt) / 1000 + 4;
      if (row.time_on_pages_seconds > maxT) violate('timer_not_from_zero', v.label + ' shows ' + row.time_on_pages_seconds + 's, visit is ' + Math.round(maxT - 4) + 's old');
    }
    v.allowReset = false;
    return row;
  }
  async function expFrozenLeft(v, name) {
    const row = await expect(v, name, { state: isLeft, needLeft: true, frame: (d) => d.presence === 'left', timeoutS: name.includes('crash') ? 45 : 10 });
    if (!row) return;
    const t1 = row.time_on_pages_seconds;
    await sleep(8000);
    const later = leftRows.get(v.uid);
    if (later && Math.abs(later.time_on_pages_seconds - t1) > 1) violate('left_timer_not_frozen', v.label + ' ' + t1 + 's → ' + later.time_on_pages_seconds + 's');
    else if (later) bump('ok:left_timer_frozen');
  }
  const expQueued = (v) => expect(v, 'chat started: Incoming (queued)', {
    state: (A) => A && A.status === 'queued' && parseInt(A.conversation_id, 10) === v.cid,
    frame: (d) => d.presence === 'queued', timeoutS: 10,
  });
  const expChatting = (v, name) => expect(v, name || 'accepted: Chatting + Open chat', {
    state: (A) => A && A.status === 'chatting' && parseInt(A.conversation_id, 10) === v.cid,
    frame: (d) => d.presence === 'chatting', timeoutS: 10,
  });
  const expEndedBrowsing = (v, cid, by) => expect(v, 'chat closed by ' + by + ': Browsing + Start chat', {
    state: isBrowsing, frame: (d) => d.chat_ended && parseInt(d.ended_conversation_id, 10) === cid && d.presence === 'browsing', timeoutS: 10,
  });

  // ---- visitor model ----
  function makeVisitor(i, role, opts) {
    opts = opts || {};
    const v = {
      i, role, label: (opts.label || 'v' + i),
      ip: opts.ip || ('185.199.' + (110 + Math.floor(i / 250)) + '.' + (1 + (i % 250))),
      uid: 'lcload-' + state.run + '-t' + i + (opts.suffix || '') + '-' + hex(3),
      outbox: new Map(), acked: 0, sentEvents: 0,
      cid: 0, token: '', onSite: false, chatActive: false, chatQueued: false, seen: false,
      visitorId: 0, brandId: 0, invites: 0,
    };
    visitors.push(v);
    return v;
  }
  function visitorFrame(v, msg) {
    if (msg.event === 'visit.ack') {
      ((msg.data && msg.data.ids) || []).forEach((id) => { if (v.outbox.delete(String(id))) v.acked++; });
      return;
    }
    if (msg.event === 'chat.invite') { v.invites++; return; }
    if (msg.event === 'message.new' && msg.data) {
      const text = String(((msg.data.message || {}).message) || '');
      const nonce = (text.match(/\[a:[a-f0-9]+\]/) || [])[0];
      const p = nonce && pendingA2V.get(nonce);
      if (p && !p.done) { p.done = true; lat.a2v.push(Date.now() - p.at); }
    }
  }
  function sock(v) { return [v.chatWs, v.ws].find((w) => w && w.readyState === 1) || null; }
  function flushVisits(v) {
    if (!v.outbox.size) return;
    const events = Array.from(v.outbox.values()).slice(0, 50);
    if (wsSend(sock(v), { type: 'client_event', event: 'visit.event', data: { sent_at: Date.now(), events } })) bump('visit_event_batches');
  }
  function queueVisit(v, type, fields) {
    const ev = Object.assign({ id: hex(16), type, at: Date.now(), url: '', title: '', referrer: '', page_event_id: '', duration: 0 }, fields);
    v.outbox.set(ev.id, ev);
    v.sentEvents++;
    flushVisits(v);
    return ev.id;
  }
  async function pv(v, extra) {
    const r = await req(null, 'POST', '/api/visitor-pageview.php', {
      label: 'pageview:' + extra.event,
      json: Object.assign({
        visitor_uid: v.uid, brand_key: brandKey, page_url: v.page, page_title: 'Load page', referrer: '',
        website_url: '', public_ipv4: v.ip, client_ts: Date.now(), chat_open: v.cid ? 1 : 0, page_visible: 1,
      }, extra),
    });
    if (r.data && r.data.success && r.data.visitor_uid && r.data.visitor_uid !== v.uid) {
      violate('visitor_uid_rotated', v.label + ' ' + v.uid + ' → ' + r.data.visitor_uid);
      v.uid = r.data.visitor_uid;
    }
    if (!r.data || !r.data.success) bump('pageview_fail:' + extra.event + ':' + r.status);
    return r;
  }
  async function view(v, page) {
    v.page = BASE + '/loadtest/' + page;
    v.enteredAt = Date.now();
    v.viewId = queueVisit(v, 'page_view', { url: v.page, title: 'Load page' });
    await pv(v, { event: 'view' });
  }
  async function hop(v, page) {
    const dur = Math.max(1, Math.round((Date.now() - v.enteredAt) / 1000));
    queueVisit(v, 'page_leave', { url: v.page, page_event_id: v.viewId, duration: dur });
    await pv(v, { event: 'leave', page_url: v.page, duration_seconds: dur });
    await view(v, page);
  }
  async function connectPresence(v) {
    const t = await req(null, 'GET', '/api/realtime-token.php?visitor_uid=' + encodeURIComponent(v.uid) + '&brand_key=' + encodeURIComponent(brandKey), { label: 'realtime-token(visitor)' });
    if (!t.data || !t.data.success) { violate('presence_token', v.label + ' HTTP ' + t.status); return; }
    try {
      v.ws = await wsOpen(t.data.realtime.wsUrl, t.data.token, (m) => visitorFrame(v, m));
      bump('ws:presence_connected');
      flushVisits(v);
    } catch (e) { violate('presence_ws', v.label + ' ' + e.message); }
  }
  async function boot(v, page) {
    v.visitStartAt = v.actAt = Date.now();
    v.onSite = true;
    v.seen = false;
    const r = await req(null, 'POST', '/api/widget-init.php', {
      label: 'widget-init(settings)',
      json: { brand_key: brandKey, visitor_uid: v.uid, settings_only: 1, public_ipv4: v.ip, page_url: BASE + '/loadtest/' + page },
    });
    if (!r.data || !r.data.success) violate('widget_init_settings', v.label + ' HTTP ' + r.status);
    else if (r.data.visitor_uid && r.data.visitor_uid !== v.uid) v.uid = r.data.visitor_uid;
    await view(v, page);
    await connectPresence(v);
    v.pingTimer = setInterval(() => {
      pv(v, { event: 'ping', page_url: v.page, duration_seconds: Math.round((Date.now() - v.enteredAt) / 1000) });
    }, 20000);
    v.flushTimer = setInterval(() => flushVisits(v), 3000);
    v.presenceTimer = setInterval(() => {
      if (v.cid && v.chatWs) {
        wsSend(v.chatWs, { type: 'client_event', event: 'visitor.presence', data: {
          conversation_id: v.cid, visitor_presence: { status: 'active', widget_open: true, page_visible: true, presence_ts: Date.now() },
        } });
      }
    }, 15000);
  }
  function stopTimers(v) {
    clearInterval(v.pingTimer); clearInterval(v.flushTimer); clearInterval(v.presenceTimer);
  }
  /** Tab closed: Left presence + unload beacon, then the sockets go. */
  async function leaveClean(v) {
    v.actAt = Date.now();
    v.onSite = false;
    stopTimers(v);
    const dur = Math.max(1, Math.round((Date.now() - v.enteredAt) / 1000));
    queueVisit(v, 'page_leave', { url: v.page, page_event_id: v.viewId, duration: dur });
    if (v.cid && v.chatWs) {
      wsSend(v.chatWs, { type: 'client_event', event: 'visitor.presence', data: {
        conversation_id: v.cid, visitor_presence: { status: 'left', left_site: true, left_reason: 'tab_closed', widget_open: false, page_visible: false, presence_ts: Date.now() },
      } });
    }
    await Promise.all([
      req(null, 'POST', '/api/visitor-presence.php', { label: 'visitor-presence(left)', json: {
        visitor_uid: v.uid, brand_key: brandKey, conversation_id: v.cid || undefined, chat_open: 0, page_visible: 0, window_focused: 0,
        status: 'left', left_site: 1, left_reason: 'tab_closed', presence_ts: Date.now(), public_ipv4: v.ip, event: 'presence',
      } }),
      pv(v, { event: 'unload', page_url: v.page, duration_seconds: dur, left_reason: 'tab_closed' }),
    ]);
    await sleep(300);
    [v.ws, v.chatWs].forEach((w) => { try { w && w.close(); } catch (e) {} });
    v.ws = null; v.chatWs = null;
  }
  /** Browser killed / network gone: no beacon, the socket just dies. */
  function crash(v) {
    v.actAt = Date.now();
    v.onSite = false;
    stopTimers(v);
    [v.ws, v.chatWs].forEach((w) => { try { w && w.terminate(); } catch (e) {} });
    v.ws = null; v.chatWs = null;
  }
  async function openChatSocket(v, rtToken, rtUrl) {
    try {
      v.chatWs = await wsOpen(rtUrl, rtToken, (m) => visitorFrame(v, m));
      bump('ws:chat_connected');
      // Widget drops the presence socket once the chat socket is authenticated.
      try { v.ws && v.ws.close(); } catch (e) {}
      v.ws = null;
      flushVisits(v);
    } catch (e) { violate('chat_ws', v.label + ' ' + e.message); }
  }
  async function startChat(v) {
    v.actAt = Date.now();
    const r = await req(null, 'POST', '/api/widget-init.php', {
      label: 'widget-init(chat)',
      json: { brand_key: brandKey, visitor_uid: v.uid, public_ipv4: v.ip, page_url: v.page, name: 'Load Visitor ' + v.label, initial_message: 'hello from ' + v.label },
    });
    if (!r.data || !r.data.success || !r.data.conversation_id) { violate('chat_start', v.label + ' HTTP ' + r.status + ' ' + String(r.text).slice(0, 120)); return false; }
    v.cid = parseInt(r.data.conversation_id, 10);
    v.token = r.data.chat_token;
    v.chatQueued = true;
    if (byCid.has(v.cid)) violate('chat_collision', v.label + ' got cid ' + v.cid + ' of ' + byCid.get(v.cid).label);
    byCid.set(v.cid, v);
    if (r.data.realtime_token && r.data.realtime && r.data.realtime.wsUrl) await openChatSocket(v, r.data.realtime_token, r.data.realtime.wsUrl);
    return true;
  }
  function staffSubscribe(cid) { wsSend(owner.ws, { type: 'subscribe', channel: 'staff:conv:' + cid }); }
  async function accept(v) {
    v.actAt = Date.now();
    staffSubscribe(v.cid);
    const a = await req(owner.jar, 'POST', '/api/agent-accept.php', { json: { conversation_id: v.cid } });
    if (!a.data || !a.data.success) { violate('accept_failed', v.label + ' HTTP ' + a.status + ' ' + ((a.data && a.data.error) || '')); return false; }
    v.chatQueued = false;
    v.chatActive = true;
    return true;
  }
  async function agentClose(v) {
    v.actAt = Date.now();
    const cid = v.cid;
    v.chatActive = false; v.chatQueued = false;
    const r = await req(owner.jar, 'POST', '/api/agent-close.php', { json: { conversation_id: cid } });
    if (!r.data || !r.data.success) violate('agent_close_failed', v.label + ' HTTP ' + r.status);
    v.closedCid = cid;
    return cid;
  }
  async function visitorClose(v) {
    v.actAt = Date.now();
    const cid = v.cid;
    v.chatActive = false; v.chatQueued = false;
    const r = await req(null, 'POST', '/api/visitor-close.php', { json: { conversation_id: cid, visitor_uid: v.uid, chat_token: v.token } });
    if (!r.data || !r.data.success) violate('visitor_close_failed', v.label + ' HTTP ' + r.status + ' ' + ((r.data && r.data.error) || ''));
    v.closedCid = cid;
    return cid;
  }
  const at = (v, s) => sleep(Math.max(0, v.arrivedAt + s * 1000 - Date.now()));
  const rel = (L, s) => sleep(Math.max(0, L + s * 1000 - Date.now()));

  // Every simulated visitor shares this machine's IPv4, and the server joins a new
  // chat to any open chat on the same IP. One chat at a time keeps each visitor's
  // chat its own; the other visitors keep browsing meanwhile.
  let lane = Promise.resolve();
  function inLane(v) {
    const run = lane.then(() => chatScenario(v).catch((e) => violate('chat_scenario_crash', v.label + ' ' + e.stack)));
    lane = run;
    return run;
  }

  async function chatScenario(v) {
    const L = Date.now();
    log('chat lane: ' + v.label + ' ' + v.role + ' (waited ' + Math.round((L - v.arrivedAt) / 1000) + 's on site)');
    if (v.role === 'proactive') {
      if (!v.visitorId || !v.brandId) { violate('proactive_no_row', v.label); return; }
      v.actAt = Date.now();
      const r = await req(owner.jar, 'POST', '/api/agent-start-chat.php', { json: { visitor_id: v.visitorId, brand_id: v.brandId, greeting: 0 } });
      if (!r.data || !r.data.success) { violate('agent_start_chat', v.label + ' HTTP ' + r.status + ' ' + ((r.data && r.data.error) || '')); return; }
      v.cid = parseInt(r.data.conversation_id, 10);
      if (byCid.has(v.cid)) violate('chat_collision', v.label + ' got cid ' + v.cid + ' of ' + byCid.get(v.cid).label);
      byCid.set(v.cid, v);
      staffSubscribe(v.cid);
      v.chatActive = true;
      await expChatting(v, 'agent Start chat: Chatting + Open chat');
      const j = await req(null, 'POST', '/api/widget-init.php', {
        label: 'widget-init(join invite)',
        json: { brand_key: brandKey, visitor_uid: v.uid, public_ipv4: v.ip, page_url: v.page, conversation_id: v.cid },
      });
      if (j.data && j.data.success && parseInt(j.data.conversation_id, 10) === v.cid) {
        v.token = j.data.chat_token;
        bump('ok:proactive_visitor_joined');
        if (j.data.realtime_token && j.data.realtime) await openChatSocket(v, j.data.realtime_token, j.data.realtime.wsUrl);
      } else violate('proactive_join', v.label + ' widget-init gave cid ' + (j.data && j.data.conversation_id));
      await rel(L, 14);
      const cid = await agentClose(v);
      await expEndedBrowsing(v, cid, 'agent');
      return;
    }

    if (!(await startChat(v))) return;
    await expQueued(v);
    if (v.role === 'queued_visitor_close') {
      await rel(L, 10);
      const cid = await visitorClose(v);
      await expEndedBrowsing(v, cid, 'visitor (unanswered)');
      return;
    }
    await rel(L, 3);
    if (!(await accept(v))) return;
    await expChatting(v);
    await rel(L, 9);
    await hop(v, 'checkout-' + v.i); // a page hop while chatting must stay Chatting

    if (v.role === 'two_device') {
      const b = makeVisitor(v.i, 'device_b', { ip: v.ip, suffix: 'b', label: v.label + 'b' });
      b.arrivedAt = Date.now();
      await boot(b, 'phone-' + v.i);
      await expect(b, 'second device: its own Browsing row, chat stays on device A', {
        state: (B) => isBrowsing(B) && (allRows.get(v.uid) || {}).status === 'chatting', timeoutS: 10,
      });
      await sleep(4000);
      await leaveClean(b);
      await expect(b, 'second device closed: Left website', { state: isLeft, needLeft: true, frame: (d) => d.presence === 'left', timeoutS: 10 });
      const a = allRows.get(v.uid);
      if (!a || a.status !== 'chatting') violate('device_b_leave_touched_device_a', v.label + ' now ' + (a ? a.status : 'missing'));
    }

    if (v.role === 'chat_then_leave') {
      await rel(L, 14);
      await leaveClean(v);
      const row = await expect(v, 'left site while chatting: Chatting (left website), timer stops', {
        state: (A) => A && A.status === 'chatting' && A.visitor_left === true && /left website/i.test(A.activity_label),
        frame: (d) => d.presence === 'left', timeoutS: 10,
      });
      if (row) {
        const t1 = row.time_on_pages_seconds;
        await sleep(8000);
        const later = allRows.get(v.uid);
        if (later && later.time_on_pages_seconds - t1 > 1) violate('chatting_left_timer_not_frozen', v.label + ' ' + t1 + 's → ' + later.time_on_pages_seconds + 's');
        else bump('ok:chatting_left_timer_frozen');
      }
      const cid = await agentClose(v);
      await expect(v, 'closed after visitor left: Left website', {
        state: isLeft, needLeft: true, frame: (d) => d.chat_ended && parseInt(d.ended_conversation_id, 10) === cid && d.presence === 'left', timeoutS: 10,
      });
      return;
    }

    await rel(L, 18);
    const by = v.role === 'chat_visitor_close' ? 'visitor' : 'agent';
    const cid = by === 'agent' ? await agentClose(v) : await visitorClose(v);
    await expEndedBrowsing(v, cid, by);
  }

  // ---- roles ----
  async function lifecycle(v) {
    v.arrivedAt = Date.now();
    await boot(v, 'home-' + v.i);
    const appear = expAppear(v);
    switch (v.role) {
      case 'browse_leave':
        await at(v, 20); await hop(v, 'pricing-' + v.i);
        await at(v, 50); await leaveClean(v);
        await expFrozenLeft(v, 'closed site: Left website + timer frozen');
        break;
      case 'browse_crash':
        await at(v, 25); await hop(v, 'docs-' + v.i);
        await at(v, 45); crash(v);
        await expFrozenLeft(v, 'socket died (crash): Left website');
        break;
      case 'return_later': {
        await appear;
        await at(v, 30); await leaveClean(v);
        await expFrozenLeft(v, 'closed site: Left website + timer frozen');
        await at(v, 110);
        v.allowReset = true;
        await boot(v, 'home-again-' + v.i);
        await expAppear(v, 'came back after 60s+: new visit, timer from 0');
        await at(v, 140); await leaveClean(v);
        await expFrozenLeft(v, 'closed site: Left website + timer frozen');
        break;
      }
      case 'quick_reload': {
        await appear;
        await at(v, 40);
        const before = allRows.get(v.uid);
        const tBefore = before ? before.time_on_pages_seconds : 0;
        // Reload: page leave, socket drops, the next page connects a few seconds later.
        const dur = Math.max(1, Math.round((Date.now() - v.enteredAt) / 1000));
        queueVisit(v, 'page_leave', { url: v.page, page_event_id: v.viewId, duration: dur });
        await pv(v, { event: 'leave', page_url: v.page, duration_seconds: dur });
        stopTimers(v);
        try { v.ws && v.ws.close(); } catch (e) {}
        v.ws = null;
        await sleep(3000);
        await boot(v, 'home-' + v.i);
        const row = await expect(v, 'reload within 60s: same visit, timer continues', {
          state: (A) => isBrowsing(A) && A.time_on_pages_seconds >= tBefore, timeoutS: 10,
        });
        if (!row) violate('reload_reset_timer', v.label + ' before=' + tBefore + 's now=' + ((allRows.get(v.uid) || {}).time_on_pages_seconds));
        await at(v, 90); await leaveClean(v);
        await expFrozenLeft(v, 'closed site: Left website + timer frozen');
        break;
      }
      default:
        await appear;
        await inLane(v);
        if (v.onSite) {
          await sleep(6000);
          await leaveClean(v);
          await expFrozenLeft(v, 'closed site: Left website + timer frozen');
        }
        break;
    }
    await appear;
  }

  // Chatter both ways + typing on open chats
  const chatter = setInterval(() => {
    if (stopping) return;
    visitors.forEach((v) => {
      if (!v.cid || !v.token || !(v.chatActive || v.chatQueued) || !v.onSite || Math.random() > 0.4) return;
      const nonce = '[v:' + hex(4) + ']';
      if (v.chatActive) pendingV2A.set(nonce, { at: Date.now() });
      req(null, 'POST', '/api/typing.php', { json: { conversation_id: v.cid, visitor_uid: v.uid, chat_token: v.token, typing: 1, draft: 'typing…' } });
      req(null, 'POST', '/api/visitor-send.php', { json: { conversation_id: v.cid, chat_token: v.token, visitor_uid: v.uid, public_ipv4: v.ip, message: 'visitor says ' + nonce } })
        .then((r) => { if (!r.data || !r.data.success) bump('visitor_send_fail:' + r.status); });
    });
    visitors.forEach((v) => {
      if (!v.chatActive || Math.random() > 0.4) return;
      const nonce = '[a:' + hex(4) + ']';
      pendingA2V.set(nonce, { at: Date.now() });
      req(owner.jar, 'POST', '/api/agent-send.php', { json: { conversation_id: v.cid, message: 'agent reply ' + nonce } })
        .then((r) => { if (!r.data || !r.data.success) bump('agent_send_fail:' + r.status); });
    });
  }, 5000);

  const healthOf = async () => {
    const h = await req(null, 'GET', '/lc-realtime/health', { label: 'health' });
    return (h.data) || {};
  };
  const h0 = await healthOf();
  const health = [];
  const healthTimer = setInterval(async () => {
    const h = await healthOf();
    if (h.process) health.push({ rss: h.process.rssMb, lag: h.eventLoopLagMs && h.eventLoopLagMs.p99, sockets: h.sockets && h.sockets.total });
  }, 10000);
  const progress = setInterval(() => {
    const st = {};
    allRows.forEach((r) => { if (visitors.some((v) => v.uid === r.visitor_uid)) st[r.status] = (st[r.status] || 0) + 1; });
    log('traffic rows ' + JSON.stringify(st) + ' left-tab=' + Array.from(leftRows.keys()).filter((u) => visitors.some((v) => v.uid === u)).length
      + ' frames=' + (counters['frames:traffic'] || 0) + ' checks ok=' + Object.values(results).reduce((a, r) => a + r.pass, 0)
      + ' fail=' + Object.values(results).reduce((a, r) => a + r.fail, 0) + ' violations=' + violations.length);
  }, 20000);

  log('starting ' + VISITORS + ' visitors over ' + RAMP_S + 's, roles: ' + ROLES.join(', '));
  const runs = [];
  let chatN = 0;
  let browseN = 0;
  for (let i = 0; i < VISITORS; i++) {
    const chat = i % 4 === 1 && chatN < CHAT_ROLES.length * 2;
    const v = makeVisitor(i, chat ? CHAT_ROLES[chatN++ % CHAT_ROLES.length] : BROWSE_ROLES[browseN++ % BROWSE_ROLES.length]);
    runs.push(sleep(Math.floor((RAMP_S * 1000 * i) / VISITORS)).then(() => lifecycle(v)).catch((e) => violate('visitor_crash', v.label + ' ' + e.stack)));
  }
  await Promise.all(runs);
  await sleep(3000);
  stopping = true;
  polling = false;
  clearInterval(chatter);
  clearInterval(progress);
  clearInterval(evalTimer);
  clearInterval(healthTimer);
  evaluate();

  // Teardown: close anything still open, drop every socket
  for (const v of visitors) {
    stopTimers(v);
    if (v.chatActive || v.chatQueued) await agentClose(v).catch(() => {});
    [v.ws, v.chatWs].forEach((w) => { try { w && w.terminate(); } catch (e) {} });
  }
  await sleep(6000);
  const h1 = await healthOf();
  await req(owner.jar, 'GET', '/admin/logout.php', { html: true, label: 'logout' });
  try { owner.ws.terminate(); } catch (e) {}

  // ---------- report ----------
  const pct = (a) => 'p50=' + fmt(percentile(a, 50)) + ' p95=' + fmt(percentile(a, 95)) + ' max=' + fmt(percentile(a, 100)) + ' n=' + a.length;
  console.log('\n===== TRAFFIC LIFECYCLE RESULTS (' + BASE + ', workspace "' + state.company + '") =====');
  console.log('visitors ' + visitors.length + ' (incl. second devices), chats ' + byCid.size + ', traffic.changed frames ' + (counters['frames:traffic'] || 0));
  console.log('\nTraffic checks (poll = state on /api/agent-traffic.php, frame = traffic.changed on the admin socket, ms after the action):');
  Object.keys(results).forEach((k) => {
    const r = results[k];
    console.log('  ' + (r.fail ? 'FAIL ' : 'ok   ') + k);
    console.log('        pass ' + r.pass + '/' + (r.pass + r.fail) + '   poll ' + pct(r.poll) + '   frame ' + pct(r.frame) + (r.frameMiss ? '   frame MISSING ×' + r.frameMiss : ''));
    r.fails.forEach((f) => console.log('        ✗ ' + f));
  });
  const pending = checks.filter((c) => !c.done).length;
  if (pending) console.log('  (' + pending + ' checks still pending at the end)');
  console.log('\nChat messages        visitor → agent socket ' + pct(lat.v2a) + ' (sent ' + pendingV2A.size + ')');
  console.log('                     agent → visitor socket ' + pct(lat.a2v) + ' (sent ' + pendingA2V.size + ')');
  console.log('                     typing frames to staff ' + (counters['frames:typing_to_staff'] || 0) + ', proactive invites seen by visitor ' + visitors.reduce((a, v) => a + v.invites, 0));
  const sent = visitors.reduce((a, v) => a + v.sentEvents, 0);
  const acked = visitors.reduce((a, v) => a + v.acked, 0);
  const vk = (h, k) => ((h.visits || {})[k] || 0);
  console.log('\nVisits pipeline      widget events ' + sent + ', acked by Node ' + acked + ', unacked ' + (sent - acked)
    + ' | Node received +' + (vk(h1, 'received') - vk(h0, 'received')) + ' uploaded +' + (vk(h1, 'uploaded') - vk(h0, 'uploaded'))
    + ' rejected +' + (vk(h1, 'rejected') - vk(h0, 'rejected')) + ' dropped +' + (vk(h1, 'dropped') - vk(h0, 'dropped'))
    + ' uploadFail +' + (vk(h1, 'uploadFail') - vk(h0, 'uploadFail')) + ' queued=' + vk(h1, 'queued') + ' pendingEnds=' + vk(h1, 'pendingEnds')
    + (h1.visits && h1.visits.lastError ? ' lastError=' + h1.visits.lastError : ''));
  console.log('\nHTTP endpoint latency (ms) and status codes:');
  Object.keys(http).sort().forEach((k) => console.log('  ' + k.padEnd(30) + pct(http[k].lat).padEnd(40) + JSON.stringify(http[k].codes)));
  const rss = health.map((h) => h.rss).filter(Boolean);
  const lag = health.map((h) => h.lag).filter((x) => x !== undefined && x !== null);
  if (health.length) console.log('Node                RSS ' + fmt(rss[0]) + '→' + fmt(rss[rss.length - 1]) + 'MB, loop lag p99 max ' + fmt(Math.max(...lag, 0)) + 'ms, sockets max ' + Math.max(...health.map((h) => h.sockets || 0)));
  const other = Object.keys(counters).filter((k) => /fail|error|ok:/.test(k));
  if (other.length) console.log('counters            ' + other.map((k) => k + '=' + counters[k]).join(' '));
  console.log('\nInvariant violations: ' + (violations.length ? '' : 'none'));
  Object.keys(counters).filter((k) => k.startsWith('violation:')).forEach((k) => console.log('  ' + k.slice(10) + ' ×' + counters[k]));
  violations.forEach((v) => console.log('    [' + v.at + '] ' + v.kind + ': ' + v.detail));
  console.log('\nCleanup on the server:  php tools/loadtest-cleanup.php --company="' + state.company + '" --apply');
}

(async () => {
  const state = await setup();
  if (process.argv[2] === 'setup') return;
  await run(state);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
