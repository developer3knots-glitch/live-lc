/** GENERATED from realtime/server/modules */
/* realtime/server/modules/01-server.js — part 1 of server.js */
'use strict';

const fs = require('fs');
const path = require('path');

(function loadDotEnv() {
  // Tests run an isolated server — never inherit live PHP bridge URLs.
  if (process.env.LC_SKIP_DOTENV === '1') return;
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(function (line) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.charAt(0) === '#') return;
    const idx = trimmed.indexOf('=');
    if (idx < 1) return;
    const key = trimmed.slice(0, idx).trim();
    let val = trimmed.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  });
})();

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { monitorEventLoopDelay } = require('perf_hooks');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '6001', 10);
const HOST = process.env.HOST || '127.0.0.1';
const SSL_PORT = parseInt(process.env.SSL_PORT || '6002', 10);
const SSL_HOST = process.env.SSL_HOST || '0.0.0.0';
const SSL_CERT = process.env.SSL_CERT || '';
const SSL_KEY = process.env.SSL_KEY || '';
const SECRET = process.env.LC_REALTIME_SECRET || '';

if (!SECRET) {
  console.error('[livechat-realtime] LC_REALTIME_SECRET is required');
  process.exit(1);
}

/** @type {Map<string, Set<import('ws').WebSocket>>} */
const channelSubs = new Map();
/** @type {Set<import('ws').WebSocket>} */
const allSockets = new Set();
/** @type {Map<string, import('ws').WebSocket>} visitor_uid → newest live socket */
const visitorSockets = new Map();
/** @type {Map<string, Set<import('ws').WebSocket>>} visitor_uid → every authed socket (all tabs) */
const visitorSocketsByUid = new Map();

function indexVisitorSocket(ws) {
  unindexVisitorSocket(ws);
  const claims = ws._lcClaims || {};
  const uid = String(claims.visitor_uid || '');
  if (String(claims.role || '') !== 'visitor' || !uid) return;
  let set = visitorSocketsByUid.get(uid);
  if (!set) {
    set = new Set();
    visitorSocketsByUid.set(uid, set);
  }
  set.add(ws);
  ws._lcIndexedUid = uid;
}

function unindexVisitorSocket(ws) {
  const uid = ws && ws._lcIndexedUid;
  if (!uid) return;
  const set = visitorSocketsByUid.get(uid);
  if (set) {
    set.delete(ws);
    if (!set.size) visitorSocketsByUid.delete(uid);
  }
  ws._lcIndexedUid = '';
}
/** @type {Map<string, string[]>} visitor_uid → pending raw event frames */
const visitorPending = new Map();
const VISITOR_PENDING_MAX = 40;
/** @type {Map<string, Set<import('http').ServerResponse>>} visitor_uid → SSE responses */
const visitorSse = new Map();
/** @type {Map<string, {uid:string, raw:string, tries:number, timer:NodeJS.Timeout|null}>} */
const visitorMsgAcks = new Map();
/** Last message.new publish — exposed on /health for live debugging */
let lastMessageNew = null;
const REALTIME_BUILD = 46;

function envInt(name, fallback) {
  const n = parseInt(process.env[name] || '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** RFC 6455 ping cadence. Browsers answer in the network stack, even in throttled tabs. */
const HEARTBEAT_MS = envInt('LC_HEARTBEAT_MS', 15000);
/** Missed pongs before a socket is declared dead and terminated. */
const HEARTBEAT_MAX_MISSED = envInt('LC_HEARTBEAT_MAX_MISSED', 2);
/** Visitor socket counts as live if it answered (pong or frame) within this window. */
const VISITOR_FRESH_MS = envInt('LC_VISITOR_FRESH_MS', 60000);
/** Unacked message.new is re-sent on ping/refresh only after this long without an ack. */
const VISITOR_UNACKED_RESEND_MS = envInt('LC_VISITOR_UNACKED_RESEND_MS', 3000);
/**
 * Every message.new stays here until the widget acks the paint, and is re-sent on
 * each new visitor socket. Covers phones that slept past the replay window and
 * sends into a socket that still looked alive. Bounded per visitor.
 */
const VISITOR_UNACKED_TTL_MS = envInt('LC_VISITOR_UNACKED_TTL_MS', 30 * 60 * 1000);
const VISITOR_UNACKED_MAX = 100;
/** A frame the widget keeps refusing to ack (filtered line) stops being re-sent. */
const VISITOR_UNACKED_MAX_RESENDS = 8;
/** @type {Map<string, Map<string, {raw:string, at:number, resends:number}>>} uid → message id → frame */
const visitorUnacked = new Map();

/** Keep-alive pools for Node → PHP bridge calls (no TLS handshake per message). */
const phpHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, timeout: 15000 });
const phpHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, timeout: 15000 });
function phpAgentFor(u) {
  return u && u.protocol === 'https:' ? phpHttpsAgent : phpHttpAgent;
}

/** Boot id — changes on every restart so clients can tell a fresh server state. */
const RT_EPOCH = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const rtStats = {
  bootAt: Date.now(),
  zombieTerminated: 0,
  lastZombieAt: 0,
  socketGoneLeft: 0,
  presenceDropped: 0,
  ackSamples: [],
  slowMax: {},
};

/** Max ms per hot path in the current minute (exposed on /health). */
function noteSlow(name, ms) {
  if (!(ms > (rtStats.slowMax[name] || 0))) return;
  rtStats.slowMax[name] = ms;
}
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

function recordAckLatency(ms) {
  if (!(ms >= 0)) return;
  rtStats.ackSamples.push(ms);
  if (rtStats.ackSamples.length > 200) rtStats.ackSamples.shift();
}

function percentile(list, p) {
  if (!list.length) return null;
  const sorted = list.slice().sort(function (a, b) { return a - b; });
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

/** visitor_uid → newest conversation id seen on any frame (token claims go stale on reopen). */
const visitorLatestCid = new Map();
function noteVisitorCid(uid, cid, ws) {
  uid = String(uid || '');
  cid = parseInt(cid, 10) || 0;
  if (!uid || cid < 1) return;
  visitorLatestCid.set(uid, cid);
  if (ws) ws._lcLatestCid = cid;
}
/**
 * visitor_uid → { lastTs, offset } in the visitor's browser clock. Desks and PHP
 * order presence by that clock, so a server-made Left must be stamped in it too.
 */
const visitorClock = new Map();
function noteVisitorClock(uid, presenceTs) {
  uid = String(uid || '');
  presenceTs = parseInt(presenceTs, 10) || 0;
  if (!uid || presenceTs < 1) return;
  const prev = visitorClock.get(uid);
  visitorClock.set(uid, {
    lastTs: prev ? Math.max(prev.lastTs, presenceTs) : presenceTs,
    offset: presenceTs - Date.now(),
  });
}
/** "Now" in this visitor's clock, never at or before anything they already sent. */
function visitorClockNow(uid, floorTs) {
  const c = visitorClock.get(String(uid || ''));
  let ts = Date.now() + (c ? c.offset : 0);
  if (c && ts <= c.lastTs) ts = c.lastTs + 1;
  floorTs = parseInt(floorTs, 10) || 0;
  if (ts <= floorTs) ts = floorTs + 1;
  return ts;
}
function visitorSocketCid(ws) {
  if (!ws) return 0;
  const uid = String((ws._lcClaims && ws._lcClaims.visitor_uid) || '');
  return (uid && visitorLatestCid.get(uid))
    || parseInt(ws._lcLatestCid, 10)
    || parseInt((ws._lcClaims && ws._lcClaims.conversation_id) || 0, 10)
    || 0;
}
/** Optional PHP visitor-ack bridge (e.g. http://127.0.0.1/api/visitor-ack.php or full https URL). */
const VISITOR_ACK_URL = String(process.env.LC_VISITOR_ACK_URL || '').trim();
/** Browser never POSTs visitor-send. Node saves the row, then replies on the same socket. */
const VISITOR_SEND_URL = String(process.env.LC_VISITOR_SEND_URL || '').trim()
  || (VISITOR_ACK_URL ? VISITOR_ACK_URL.replace(/visitor-ack\.php/i, 'visitor-send.php') : '');
const VISITOR_ACK_HOST = String(process.env.LC_VISITOR_ACK_HOST || '').trim();
/** PHP presence bridge — used for socket-gone deferred Left when browser beacon never arrives. */
const VISITOR_PRESENCE_URL = String(process.env.LC_VISITOR_PRESENCE_URL || '').trim()
  || (VISITOR_ACK_URL ? VISITOR_ACK_URL.replace(/visitor-ack\.php/i, 'visitor-presence.php') : '')
  || (VISITOR_SEND_URL ? VISITOR_SEND_URL.replace(/visitor-send\.php/i, 'visitor-presence.php') : '');
/** Optional PHP agent last_seen touch — replaces browser agent-status.php ping polling. */
const AGENT_TOUCH_URL = String(process.env.LC_AGENT_TOUCH_URL || '').trim();
const AGENT_TOUCH_HOST = String(process.env.LC_AGENT_TOUCH_HOST || '').trim();
/** @type {Map<number, number>} agent_id → last touch ms */
const agentTouchAt = new Map();
const AGENT_TOUCH_MIN_MS = 15000;
/** @type {Map<string, NodeJS.Timeout>} visitor_uid → deferred Left after last socket gone */
const visitorSocketGoneLeftTimers = new Map();
/** Short delay when last presence was active (reload / same-site hop reconnects inside it). */
const VISITOR_SOCKET_GONE_LEFT_MS = envInt('LC_SOCKET_GONE_LEFT_MS', 2500);
/** Longer delay when last presence was away/minimized (mobile background WS drop). */
const VISITOR_SOCKET_GONE_LEFT_SOFT_MS = envInt('LC_SOCKET_GONE_LEFT_SOFT_MS', 10000);
/** Browsing visitor (no chat): longest full-page hop / reload we still treat as "still here". */
const VISITOR_SOCKET_GONE_LEFT_BROWSE_MS = envInt('LC_SOCKET_GONE_LEFT_BROWSE_MS', 15000);
/** @type {Map<string, {at: number, conversation_id: number}>} uid → Node stamped Left on socket gone */
const visitorGoneMarked = new Map();

/** Keep compact avatar meta; drop only huge base64 data-URI blobs. */
function slimAvatarField(value) {
  if (!value) return undefined;
  if (typeof value === 'string') {
    if (value.indexOf('data:') === 0) return undefined;
    return value;
  }
  if (typeof value !== 'object') return undefined;
  const url = String(value.url || '');
  if (url.indexOf('data:') === 0) {
    return {
      url: '',
      initials: String(value.initials || ''),
      color: String(value.color || ''),
    };
  }
  const out = {};
  if (url) out.url = url;
  if (value.initials) out.initials = String(value.initials);
  if (value.color) out.color = String(value.color);
  return Object.keys(out).length ? out : undefined;
}

/** Compact visitor.presence — desk only needs status + flags + ts. */
function slimPresenceFields(presence) {
  if (!presence || typeof presence !== 'object') return null;
  const status = String(presence.status || '').toLowerCase();
  if (!status) return null;
  const out = { status: status };
  if (presence.widget_open !== undefined) out.widget_open = !!presence.widget_open;
  if (presence.page_visible !== undefined) out.page_visible = !!presence.page_visible;
  if (presence.left_site || status === 'left') out.left_site = true;
  const ts = parseInt(presence.presence_ts || presence.ts || 0, 10) || 0;
  if (ts > 0) out.presence_ts = ts;
  const from = String(presence.from_status || '').toLowerCase();
  if (from) out.from_status = from;
  const reason = String(presence.left_reason || '');
  if (status === 'left' && reason) out.left_reason = reason.slice(0, 40);
  return out;
}

/** Strip fat fields so hot WS frames stay small (presence/typing/messages). */
function slimEventData(event, data) {
  if (!data || typeof data !== 'object') return data || {};
  if (event === 'visitor.presence') {
    const cid = parseInt(data.conversation_id, 10) || 0;
    const slimP = slimPresenceFields(data.visitor_presence || data);
    if (!slimP) return { conversation_id: cid };
    const out = { conversation_id: cid, visitor_presence: slimP };
    const vid = parseInt(data.visitor_id, 10) || 0;
    if (vid > 0) out.visitor_id = vid;
    return out;
  }
  if (event === 'typing') {
    const out = {
      conversation_id: parseInt(data.conversation_id, 10) || 0,
      role: String(data.role || ''),
      typing: !(data.typing === false || data.typing === 0 || data.typing === '0' || data.typing === 'false'),
    };
    if (data.cleared) out.cleared = 1;
    const name = String(data.name || '').slice(0, 80);
    if (name) out.name = name;
    if (out.typing) {
      const preview = String(data.preview || data.draft || '').slice(0, 160);
      if (preview) out.preview = preview;
    }
    return out;
  }
  if (event !== 'message.new' && event !== 'staff.message') return data;
  const out = Object.assign({}, data);
  if (out.message && typeof out.message === 'object') {
    const m = Object.assign({}, out.message);
    const av = slimAvatarField(m.agent_avatar || m.avatar || m.agentAvatar);
    delete m.avatar;
    delete m.agentAvatar;
    if (av) m.agent_avatar = av;
    else delete m.agent_avatar;
    out.message = m;
  }
  const topAv = slimAvatarField(out.agent_avatar || out.avatar);
  delete out.avatar;
  if (topAv) out.agent_avatar = topAv;
  else delete out.agent_avatar;
  return out;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.', 2);
  const expected = crypto
    .createHmac('sha256', SECRET)
    .update(body)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  if (expected !== sig) return null;
  let json;
  try {
    const pad = body.length % 4 ? '='.repeat(4 - (body.length % 4)) : '';
    const raw = Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
    json = JSON.parse(raw);
  } catch (e) {
    return null;
  }
  if (!json || typeof json.exp !== 'number' || json.exp < Math.floor(Date.now() / 1000)) {
    return null;
  }
  return json;
}

function subscribe(ws, channel) {
  if (!channelSubs.has(channel)) channelSubs.set(channel, new Set());
  const set = channelSubs.get(channel);
  // Keep every live visitor socket on the channel. Removing "duplicates" used to
  // drop the real chat tab when a second connection briefly subscribed.
  // Dead sockets are pruned on send failure / close.
  set.add(ws);
  if (!ws._lcChannels) ws._lcChannels = new Set();
  ws._lcChannels.add(channel);
}

function touchVisitorSocket(ws) {
  if (!ws) return;
  ws._lcLastClientAt = Date.now();
  ws._lcMissedPongs = 0;
}

function detachVisitorSocket(ws) {
  if (!ws) return;
  if (ws._lcChannels) {
    ws._lcChannels.forEach(function (ch) {
      const set = channelSubs.get(ch);
      if (set) {
        set.delete(ws);
        if (!set.size) channelSubs.delete(ch);
      }
    });
    ws._lcChannels.clear();
  }
}

function registerVisitorSocket(ws) {
  const role = String((ws._lcClaims && ws._lcClaims.role) || '');
  const uid = String((ws._lcClaims && ws._lcClaims.visitor_uid) || '');
  if (role !== 'visitor' || !uid) return;
  touchVisitorSocket(ws);
  cancelVisitorSocketGoneLeft(uid);
  // Prefer chat sockets (conversation_id > 0) as map tip. NEVER terminate the
  // previous socket — killing the live chat tab while presence/reconnect races
  // was the main reason visitorDelivered>0 but the browser never painted.
  const convId = parseInt((ws._lcClaims && ws._lcClaims.conversation_id) || 0, 10) || 0;
  const prev = visitorSockets.get(uid);
  if (!prev || prev === ws || prev.readyState !== 1) {
    visitorSockets.set(uid, ws);
  } else {
    const prevConv = parseInt((prev._lcClaims && prev._lcClaims.conversation_id) || 0, 10) || 0;
    if (convId > 0 || prevConv < 1) {
      visitorSockets.set(uid, ws);
    }
  }
  flushVisitorPending(uid);
}

function unregisterVisitorSocket(ws) {
  const uid = String((ws._lcClaims && ws._lcClaims.visitor_uid) || '');
  if (!uid) return;
  if (visitorSockets.get(uid) === ws) {
    visitorSockets.delete(uid);
  }
}

/* realtime/server/modules/02-server.js — part 2 of server.js */
function queueVisitorPending(uid, rawPayload) {
  uid = String(uid || '');
  if (!uid || !rawPayload) return;
  let list = visitorPending.get(uid) || [];
  list.push(rawPayload);
  if (list.length > VISITOR_PENDING_MAX) list = list.slice(-VISITOR_PENDING_MAX);
  visitorPending.set(uid, list);
}

function isVisitorSocketFresh(client) {
  if (!client || client.readyState !== 1) return false;
  const last = client._lcLastClientAt || 0;
  // No traffic yet (just authed) — allow. Protocol pongs refresh `last`, so only
  // sockets the heartbeat is about to terminate fall outside the window.
  if (!last) return true;
  return (Date.now() - last) <= VISITOR_FRESH_MS;
}

/** Collect live sockets that should get visitor traffic for this uid. */
function socketsForVisitorUid(uid, opts) {
  uid = String(uid || '');
  opts = opts || {};
  const allowStale = !!opts.allowStale;
  const out = [];
  const seen = new Set();
  function add(client) {
    if (!client || seen.has(client)) return;
    if (!allowStale && !isVisitorSocketFresh(client)) return;
    if (client.readyState !== 1) return;
    seen.add(client);
    out.push(client);
  }
  // 1) Map tip
  add(visitorSockets.get(uid));
  // 2) Fresh channel subscribers (live tab may not be map tip yet)
  const vSet = channelSubs.get('visitor:' + uid);
  if (vSet) vSet.forEach(add);
  // 3) Every other authed tab for this uid
  const tabs = visitorSocketsByUid.get(uid);
  if (tabs) tabs.forEach(add);
  return out;
}

function ackKey(uid, messageId) {
  return String(uid || '') + '#' + String(messageId || '');
}

function rememberVisitorUnacked(uid, messageId, raw) {
  uid = String(uid || '');
  messageId = String(messageId || '');
  if (!uid || !messageId || !raw) return;
  let byId = visitorUnacked.get(uid);
  if (!byId) {
    byId = new Map();
    visitorUnacked.set(uid, byId);
  }
  const prev = byId.get(messageId);
  if (prev) {
    prev.raw = raw;
    return;
  }
  byId.set(messageId, { raw: raw, at: Date.now(), resends: 0 });
  while (byId.size > VISITOR_UNACKED_MAX) byId.delete(byId.keys().next().value);
}

function forgetVisitorUnacked(uid, messageId) {
  uid = String(uid || '');
  const byId = visitorUnacked.get(uid);
  if (!byId) return;
  byId.delete(String(messageId || ''));
  if (!byId.size) visitorUnacked.delete(uid);
}

/** New visitor socket: re-send every reply this visitor has not acked yet, oldest first. */
function resendVisitorUnacked(ws) {
  const uid = String((ws && ws._lcClaims && ws._lcClaims.visitor_uid) || '');
  const byId = uid ? visitorUnacked.get(uid) : null;
  if (!byId || !ws || ws.readyState !== 1) return 0;
  const now = Date.now();
  let n = 0;
  byId.forEach(function (entry, mid) {
    if ((now - entry.at) > VISITOR_UNACKED_TTL_MS || entry.resends >= VISITOR_UNACKED_MAX_RESENDS) {
      byId.delete(mid);
      return;
    }
    try {
      ws.send(entry.raw);
      entry.resends += 1;
      n += 1;
    } catch (eS) { /* ignore */ }
  });
  if (!byId.size) visitorUnacked.delete(uid);
  return n;
}

function pruneVisitorUnacked() {
  const now = Date.now();
  visitorUnacked.forEach(function (byId, uid) {
    byId.forEach(function (entry, mid) {
      if ((now - entry.at) > VISITOR_UNACKED_TTL_MS) byId.delete(mid);
    });
    if (!byId.size) visitorUnacked.delete(uid);
  });
}

function clearVisitorMsgAck(uid, messageId) {
  forgetVisitorUnacked(uid, messageId);
  const key = ackKey(uid, messageId);
  const entry = visitorMsgAcks.get(key);
  if (!entry) return;
  if (entry.at) recordAckLatency(Date.now() - entry.at);
  if (entry.timer) {
    try { clearTimeout(entry.timer); } catch (eT) { /* ignore */ }
  }
  visitorMsgAcks.delete(key);
}

/** If browser never ACKs message.new, retransmit a few times (dead pipes are left to the heartbeat). */
function armVisitorMsgAck(uid, messageId, raw) {
  uid = String(uid || '');
  messageId = String(messageId || '');
  if (!uid || !messageId || !raw) return;
  const key = ackKey(uid, messageId);
  const existing = visitorMsgAcks.get(key);
  if (existing) {
    existing.raw = raw;
    return;
  }
  const entry = { uid: uid, raw: raw, tries: 0, timer: null, at: Date.now() };
  function tick() {
    if (!visitorMsgAcks.has(key)) return;
    entry.tries += 1;
    entry.lastSentAt = Date.now();
    flushVisitorPending(uid);
    socketsForVisitorUid(uid, { allowStale: true }).forEach(function (client) {
      try { client.send(entry.raw); } catch (eS) { /* ignore */ }
    });
    // Dead pipes are terminated by the protocol heartbeat. A late paint ack
    // (throttled tab) is not proof of a dead socket, so never kill it here.
    if (entry.tries >= 4) {
      visitorMsgAcks.delete(key);
      return;
    }
    entry.timer = setTimeout(tick, entry.tries === 1 ? 350 : (entry.tries === 2 ? 700 : 1200));
  }
  visitorMsgAcks.set(key, entry);
  entry.timer = setTimeout(tick, 400);
}

/** Deliver to every FRESH visitor socket for this uid.
 * @param {Set<import('ws').WebSocket>|null} [skipClients] already got channel fanout this hop
 */
function isVisitorClosePayload(event, data) {
  if (event === 'chat.closed') return true;
  if (event === 'conversation.updated' && data && String(data.status || '') === 'closed') return true;
  if (event === 'message.new' && data) {
    const text = String((data.message && data.message.message) || data.message || '');
    return /chat closed by agent|closed the chat|closed automatically due to inactivity|IP blocked|chat moved to history/i.test(text);
  }
  return false;
}

/** Close, join, and rejoin must hit the open widget even if its presence pulse looks idle. */
function isVisitorLifecyclePayload(event, data) {
  if (isVisitorClosePayload(event, data)) return true;
  if (event === 'conversation.updated' && data) {
    const by = String(data.reopened_by || '');
    if (by === 'agent' || by === 'assign' || data.proactive) return true;
  }
  if (event === 'message.new' && data) {
    const text = String((data.message && data.message.message) || '');
    if (/re-?joined the (?:chat|conversation)|joined the (?:chat|conversation)/i.test(text)) return true;
  }
  return false;
}

function deliverToVisitorUid(uid, event, data, skipClients) {
  uid = String(uid || '');
  if (!uid) return 0;
  data = slimEventData(event, data || {});
  const raw = JSON.stringify({
    type: 'event',
    event: event,
    data: data,
  });
  const closePayload = isVisitorLifecyclePayload(event, data);
  let n = 0;
  let reached = false;
  // Close + agent messages must reach open-but-quiet (Tab/away) sockets.
  socketsForVisitorUid(uid, { allowStale: closePayload || event === 'message.new' }).forEach(function (client) {
    // Skip sockets that already received this frame via channel fanout
    if (skipClients && skipClients.has(client)) {
      reached = true;
      return;
    }
    try {
      client.send(raw);
      n += 1;
      reached = true;
      if (skipClients) skipClients.add(client);
    } catch (e) { /* ignore */ }
  });
  if (event === 'message.new' || closePayload) {
    // Ack timer retransmits if the widget never confirms; the heartbeat kills dead pipes.
    const mid = (data && data.message && data.message.id) || (data && data.message_id) || 0;
    if (event === 'message.new' && mid) {
      rememberVisitorUnacked(uid, mid, raw);
      armVisitorMsgAck(uid, mid, raw);
    }
    // No live socket got it: hold until the visitor reconnects (flushed on auth/pong).
    if (!reached) {
      queueVisitorPending(uid, raw);
      setTimeout(function () {
        const list = visitorPending.get(uid) || [];
        const remain = list.filter(function (item) { return item !== raw; });
        if (remain.length) visitorPending.set(uid, remain);
        else visitorPending.delete(uid);
      }, RECENT_TTL_MS);
    }
  }
  return n;
}

/* realtime/server/modules/03-server.js — part 3 of server.js */
/** Touch agents.last_seen via PHP so browser never polls agent-status.php. */
function forwardAgentPresenceTouch(claims) {
  if (!AGENT_TOUCH_URL || !SECRET) return;
  const role = String((claims && claims.role) || '');
  if (role !== 'agent') return;
  const agentId = parseInt((claims && claims.agent_id) || 0, 10) || 0;
  if (agentId < 1) return;
  const now = Date.now();
  const prev = agentTouchAt.get(agentId) || 0;
  if (now - prev < AGENT_TOUCH_MIN_MS) return;
  agentTouchAt.set(agentId, now);
  const ts = Math.floor(now / 1000);
  const sig = crypto.createHmac('sha256', SECRET).update(String(agentId) + '|' + String(ts)).digest('hex');
  const body = JSON.stringify({ agent_id: agentId, ts: ts, sig: sig });
  try {
    const u = new URL(AGENT_TOUCH_URL);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(AGENT_TOUCH_HOST ? { Host: AGENT_TOUCH_HOST } : {}),
      },
      agent: phpAgentFor(u),
      timeout: 2500,
    }, function (res) {
      res.resume();
    });
    req.on('error', function () { /* ignore */ });
    req.on('timeout', function () {
      try { req.destroy(); } catch (eT) { /* ignore */ }
    });
    req.write(body);
    req.end();
  } catch (eFwd) { /* ignore */ }
}

/**
 * Instant agent-desk ticks over WS (no poll). PHP ack still persists DB + authoritative republish.
 * Covers the gap when LC_VISITOR_ACK_URL hairpins/fails — message already on visitor screen.
 */
function publishOptimisticAgentReceipts(claims, data) {
  const cid = parseInt((data && data.conversation_id) || (claims && claims.conversation_id) || 0, 10) || 0;
  if (cid < 1) return;
  const msgObj = (data && data.message && typeof data.message === 'object') ? data.message : null;
  const mid = parseInt(
    (data && (data.message_id || data.id))
      || (msgObj && msgObj.id)
      || 0,
    10
  ) || 0;
  const viewing = !!(data && (data.viewing === 1 || data.viewing === '1' || data.viewing === true));
  const status = viewing ? 'read' : 'delivered';
  const agentId = parseInt(
    (claims && claims.agent_id)
      || (data && data.agent_id)
      || (msgObj && msgObj.agent_id)
      || 0,
    10
  ) || 0;
  const receipts = [];
  if (mid > 0) {
    receipts.push({
      id: mid,
      delivery_status: status,
      is_read: status === 'read',
      is_delivered: true,
    });
  }
  // Cascading high-water: also include any message_ids array from widget
  const extraIds = Array.isArray(data && data.message_ids) ? data.message_ids : [];
  extraIds.forEach(function (raw) {
    const id = parseInt(raw, 10) || 0;
    if (id < 1 || id === mid) return;
    receipts.push({
      id: id,
      delivery_status: status,
      is_read: status === 'read',
      is_delivered: true,
    });
  });
  if (!receipts.length) return;
  const payload = {
    conversation_id: cid,
    for: 'agent',
    receipts: receipts,
  };
  const channels = ['staff:conv:' + cid, 'conv:' + cid];
  if (agentId > 0) channels.push('agent:' + agentId);
  try {
    publishMany(channels, 'message.receipts', payload);
  } catch (ePub) { /* ignore */ }
}

/** cid → last persist ms — mark_messages_delivered covers the whole thread, so coalesce. */
const deliveredPersistAt = new Map();

/**
 * Persist Delivered (not Seen) via visitor-ack so reload matches desk ticks.
 * viewing=0 → gray double only; Tab/away must never invent blue Seen here.
 */
function persistAgentDeliveredHttp(cid, uid, chatToken) {
  if (!VISITOR_ACK_URL) return;
  cid = parseInt(cid, 10) || 0;
  uid = String(uid || '').trim();
  if (cid < 1 || !uid) return;
  const now = Date.now();
  const prev = deliveredPersistAt.get(cid) || 0;
  if (now - prev < 250) return;
  deliveredPersistAt.set(cid, now);
  if (deliveredPersistAt.size > 5000) {
    deliveredPersistAt.forEach(function (at, key) {
      if (now - at > 60000) deliveredPersistAt.delete(key);
    });
  }
  const body = JSON.stringify({
    conversation_id: cid,
    visitor_uid: uid,
    chat_token: String(chatToken || ''),
    viewing: '0',
  });
  try {
    const u = new URL(VISITOR_ACK_URL);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(VISITOR_ACK_HOST ? { Host: VISITOR_ACK_HOST } : {}),
      },
      agent: phpAgentFor(u),
      timeout: 2500,
    }, function (res) {
      res.resume();
    });
    req.on('error', function () { /* ignore */ });
    req.on('timeout', function () {
      try { req.destroy(); } catch (eT) { /* ignore */ }
    });
    req.write(body);
    req.end();
  } catch (ePersist) { /* ignore */ }
}

/**
 * Socket write reached the visitor → upgrade agent desk ticks to Delivered
 * without waiting for widget paint ack (that path was leaving single ticks stuck).
 * Also persist delivered_at — optimistic WS alone made reload fall back to single tick.
 */
function emitDeliveredReceiptAfterVisitorWire(data) {
  if (!data || typeof data !== 'object') return;
  const msgObj = (data.message && typeof data.message === 'object') ? data.message : null;
  const sender = String(
    data.sender_type
      || (msgObj && msgObj.sender_type)
      || ''
  ).toLowerCase();
  if (sender && sender !== 'agent') return;
  const mid = parseInt(data.message_id || (msgObj && msgObj.id) || 0, 10) || 0;
  const cid = parseInt(data.conversation_id || 0, 10) || 0;
  if (mid < 1 || cid < 1) return;
  const uid = String(data.visitor_uid || '').trim();
  // if (presence == left site) → keep single tick; do not wait for WS death.
  // Tab/active/away bypass this — delivered/read resume as soon as they return.
  if (typeof visitorPresenceMeansLeft === 'function' && visitorPresenceMeansLeft(cid, uid)) {
    return;
  }
  const agentId = parseInt(data.agent_id || (msgObj && msgObj.agent_id) || 0, 10) || 0;
  try {
    publishOptimisticAgentReceipts(null, {
      conversation_id: cid,
      message_id: mid,
      agent_id: agentId,
      viewing: 0,
    });
  } catch (eEmit) { /* ignore */ }
  if (uid) {
    try { persistAgentDeliveredHttp(cid, uid, data.chat_token || ''); } catch (ePers) { /* ignore */ }
  }
}

/** Bridge visitor receipt ack → PHP (marks delivered/read + publishes message.receipts). */
function forwardVisitorReceiptAck(claims, data) {
  // Always paint agent ticks first over WS — never wait on PHP/HTTP bridge.
  try { publishOptimisticAgentReceipts(claims, data); } catch (eOpt) { /* ignore */ }
  if (!VISITOR_ACK_URL) return;
  const uid = String((claims && claims.visitor_uid) || (data && data.visitor_uid) || '');
  const cid = parseInt((data && data.conversation_id) || (claims && claims.conversation_id) || 0, 10) || 0;
  if (!uid || cid < 1) return;
  noteVisitorCid(uid, data && data.conversation_id, null);
  const viewing = (data && (data.viewing === 1 || data.viewing === '1' || data.viewing === true)) ? '1' : '0';
  const body = JSON.stringify({
    conversation_id: cid,
    visitor_uid: uid,
    chat_token: String((data && data.chat_token) || (claims && claims.chat_token) || ''),
    viewing: viewing,
  });
  try {
    const u = new URL(VISITOR_ACK_URL);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...(VISITOR_ACK_HOST ? { Host: VISITOR_ACK_HOST } : {}),
      },
      agent: phpAgentFor(u),
      timeout: 2500,
    }, function (res) {
      res.resume();
    });
    req.on('error', function () { /* ignore */ });
    req.on('timeout', function () {
      try { req.destroy(); } catch (eT) { /* ignore */ }
    });
    req.write(body);
    req.end();
  } catch (eFwd) { /* ignore */ }
}

function visitorIpFromRequest(req) {
  const headers = (req && req.headers) || {};
  const fwd = String(headers['x-forwarded-for'] || headers['x-real-ip'] || '');
  const parts = fwd.split(',');
  for (let i = 0; i < parts.length; i++) {
    const ip = parts[i].trim().replace(/^::ffff:/, '');
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) continue;
    if (ip === '127.0.0.1' || ip.indexOf('10.') === 0 || ip.indexOf('192.168.') === 0) continue;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) continue;
    return ip;
  }
  return '';
}

function replyVisitorSend(ws, payload) {
  if (!ws || ws.readyState !== 1) return;
  try {
    ws.send(JSON.stringify({
      type: 'event',
      event: 'visitor.message_result',
      data: payload || {},
    }));
  } catch (eSend) { /* ignore */ }
}

/* realtime/server/modules/04-server.js — part 4 of server.js */
/** One save at a time per chat so burst sends keep id order. */
const visitorSendTail = new Map();

function forwardVisitorMessage(ws, claims, data) {
  const cid = parseInt((data && data.conversation_id) || 0, 10) || 0;
  const uid = String((claims && claims.visitor_uid) || '');
  const key = cid > 0 ? ('c:' + cid) : ('u:' + uid);
  const prev = visitorSendTail.get(key) || Promise.resolve();
  const run = prev.then(function () {
    return forwardVisitorMessageNow(ws, claims, data);
  }, function () {
    return forwardVisitorMessageNow(ws, claims, data);
  });
  const tail = run.then(function () { return null; }, function () { return null; });
  visitorSendTail.set(key, tail);
  tail.then(function () {
    if (visitorSendTail.get(key) === tail) visitorSendTail.delete(key);
  });
}

/** Persist a visitor bubble via PHP, then return message_id on this socket only. */
function forwardVisitorMessageNow(ws, claims, data) {
  const tempId = String((data && data.temp_id) || '').replace(/[^\w.-]/g, '').slice(0, 80);
  const uid = String((claims && claims.visitor_uid) || '');
  const cid = parseInt((data && data.conversation_id) || 0, 10) || 0;
  const message = String((data && data.message) || '').trim();
  if (!uid || cid < 1 || !message || !VISITOR_SEND_URL) {
    replyVisitorSend(ws, { temp_id: tempId, success: false, error: 'Could not send. Please try again.' });
    return Promise.resolve();
  }
  if (message.length > 2000) {
    replyVisitorSend(ws, { temp_id: tempId, success: false, error: 'Message too long.' });
    return Promise.resolve();
  }
  noteVisitorCid(uid, cid, ws);
  const ip = String((ws && ws._lcIp) || (data && data.public_ipv4) || '');
  const bodyObj = {
    conversation_id: cid,
    visitor_uid: uid,
    chat_token: String((data && data.chat_token) || ''),
    brand_key: String((data && data.brand_key) || ''),
    message: message,
    lc_hp: String((data && data.lc_hp) || ''),
    presence_ts: Date.now(),
  };
  if (ip) bodyObj.public_ipv4 = ip;
  const body = JSON.stringify(bodyObj);
  let u;
  try { u = new URL(VISITOR_SEND_URL); } catch (eUrl) {
    replyVisitorSend(ws, { temp_id: tempId, success: false, error: 'Could not send. Please try again.' });
    return Promise.resolve();
  }
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise(function (resolve) {
  const req = lib.request({
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port || (u.protocol === 'https:' ? 443 : 80),
    path: u.pathname + (u.search || ''),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'User-Agent': String((ws && ws._lcUa) || 'LiveChat-Realtime').slice(0, 400),
      ...(VISITOR_ACK_HOST ? { Host: VISITOR_ACK_HOST } : {}),
    },
    agent: phpAgentFor(u),
    timeout: 8000,
  }, function (res) {
    let raw = '';
    res.on('data', function (chunk) {
      raw += chunk;
      if (raw.length > 100000) raw = raw.slice(0, 100000);
    });
    res.on('end', function () {
      let parsed = null;
      try { parsed = raw ? JSON.parse(raw) : null; } catch (eParse) { parsed = null; }
      if (!parsed || !parsed.success) {
        replyVisitorSend(ws, {
          temp_id: tempId,
          success: false,
          error: (parsed && parsed.error) ? String(parsed.error) : 'Could not send. Please try again.',
        });
        resolve();
        return;
      }
      const savedId = parseInt(parsed.message_id, 10) || 0;
      // PHP's curl back into /publish never arrives while this HTTP call is still
      // open (nginx holds the worker). Fan out here, on the socket that already
      // delivered typing, before we tell the widget the id.
      try {
        publishSavedVisitorMessage(claims, data, {
          conversation_id: cid,
          message_id: savedId,
          message: message,
          status: String(parsed.status || ''),
        });
      } catch (ePub) { /* widget still gets the id */ }
      replyVisitorSend(ws, {
        temp_id: tempId,
        success: true,
        message_id: savedId,
        status: String(parsed.status || ''),
        reopened: !!parsed.reopened,
      });
      resolve();
    });
  });
  req.on('error', function () {
    replyVisitorSend(ws, { temp_id: tempId, success: false, error: 'Could not send. Please try again.' });
    resolve();
  });
  req.on('timeout', function () {
    try { req.destroy(); } catch (eT) { /* ignore */ }
    replyVisitorSend(ws, { temp_id: tempId, success: false, error: 'Could not send. Please try again.' });
    resolve();
  });
  req.write(body);
  req.end();
  });
}

/** Staff rooms only. conv:/visitor: would arm a visitor ack and force-reconnect. */
function publishSavedVisitorMessage(claims, data, saved) {
  const cid = parseInt(saved && saved.conversation_id, 10) || 0;
  const mid = parseInt(saved && saved.message_id, 10) || 0;
  if (cid < 1 || mid < 1) return;
  const brandId = parseInt((claims && claims.brand_id) || (data && data.brand_id) || 0, 10) || 0;
  const agentId = parseInt((claims && claims.agent_id) || (data && data.agent_id) || 0, 10) || 0;
  const channels = ['staff:conv:' + cid];
  if (brandId > 0) channels.push('brand:' + brandId + ':inbox');
  if (agentId > 0) channels.push('agent:' + agentId);
  const payload = {
    conversation_id: cid,
    message_id: mid,
    visitor_uid: String((claims && claims.visitor_uid) || ''),
    message: {
      id: mid,
      sender_type: 'visitor',
      message: String((saved && saved.message) || ''),
      created_at: new Date().toISOString(),
      delivery_status: 'sent',
      is_read: false,
      is_delivered: false,
    },
  };
  if (String((saved && saved.status) || '') === 'active') payload.alert = 'message';
  try { rememberMessageNew(channels, payload); } catch (eMem) { /* ignore */ }
  const result = publishMany(channels, 'message.new', payload);
  const delivered = (result && typeof result === 'object') ? (result.delivered | 0) : (parseInt(result, 10) || 0);
  lastMessageNew = {
    at: Date.now(),
    conversation_id: cid,
    message_id: mid,
    delivered: delivered,
    visitorDelivered: 0,
    channels: channels.slice(0, 8),
    visitorTargets: [],
    bytes: Buffer.byteLength(JSON.stringify(payload)),
  };
  publishMany(channels, 'typing', {
    conversation_id: cid,
    role: 'visitor',
    typing: false,
    cleared: 1,
    preview: '',
    draft: '',
    name: '',
  });
}

/** Replay recent chat frames + pending to a live visitor socket. */
function refreshVisitorSocket(ws) {
  if (!ws || ws.readyState !== 1) return;
  // Pending queue only. Replaying the last 25 messages on every ping was
  // filling the socket so live typing frames sat behind old bubbles.
  const uid = String((ws._lcClaims && ws._lcClaims.visitor_uid) || '');
  if (!uid) return;
  flushVisitorPending(uid);
  // Join/agent frames the widget never acked. A ping is enough to land Assign
  // without a page reload, without replaying the whole recent backlog.
  // Only stragglers: resending every unacked frame on each call made bursts O(n²).
  const prefix = uid + '#';
  const now = Date.now();
  visitorMsgAcks.forEach(function (entry, key) {
    if (String(key).indexOf(prefix) !== 0 || !entry || !entry.raw) return;
    if (now - (entry.lastSentAt || entry.at || 0) < VISITOR_UNACKED_RESEND_MS) return;
    entry.lastSentAt = now;
    try { ws.send(entry.raw); } catch (eAck) { /* ignore */ }
  });
  replayVisitorJoinFrames(ws, uid);
}

/** Resend recent "joined the chat" frames. Later agent text can arrive on a
 * socket that missed Assign; the widget dedupes by message id. */
function replayVisitorJoinFrames(ws, uid) {
  if (!ws || ws.readyState !== 1) return;
  const cid = parseInt((ws._lcClaims && ws._lcClaims.conversation_id) || 0, 10) || 0;
  const keys = ['visitor:' + String(uid || '')];
  if (cid > 0) keys.push('conv:' + cid);
  const now = Date.now();
  const seen = {};
  keys.forEach(function (key) {
    const list = recentMessageNew.get(key) || [];
    list.forEach(function (item) {
      if (!item || !item.raw || (now - (item.ts || 0)) > RECENT_TTL_MS) return;
      let text = '';
      try {
        const parsed = JSON.parse(item.raw);
        text = String((parsed && parsed.data && parsed.data.message && parsed.data.message.message) || '');
        const mid = (parsed && parsed.data && parsed.data.message && parsed.data.message.id) || 0;
        if (mid && seen[mid]) return;
        if (mid) seen[mid] = 1;
      } catch (eParse) { return; }
      if (!/joined the (?:chat|conversation)/i.test(text)) return;
      try { ws.send(item.raw); } catch (eSend) { /* ignore */ }
    });
  });
}

function registerVisitorSse(uid, res) {
  uid = String(uid || '');
  if (!uid || !res) return;
  if (!visitorSse.has(uid)) visitorSse.set(uid, new Set());
  visitorSse.get(uid).add(res);
  res.on('close', function () {
    const set = visitorSse.get(uid);
    if (!set) return;
    set.delete(res);
    if (!set.size) visitorSse.delete(uid);
  });
}

/** Push event to all SSE clients for a visitor uid. Returns how many got it. */
function sseDeliverToVisitorUid(uid, event, data) {
  uid = String(uid || '');
  if (!uid) return 0;
  const set = visitorSse.get(uid);
  if (!set || !set.size) return 0;
  // Default `message` event (most compatible). Also named event for listeners.
  const payload = JSON.stringify({
    event: String(event || 'message'),
    data: data || {},
  });
  const frame = 'data: ' + payload + '\n\n'
    + 'event: ' + String(event || 'message') + '\n'
    + 'data: ' + JSON.stringify(data || {}) + '\n\n';
  let n = 0;
  set.forEach(function (res) {
    try {
      res.write(frame);
      if (typeof res.flush === 'function') {
        try { res.flush(); } catch (eF) { /* ignore */ }
      }
      n += 1;
    } catch (e) {
      try { set.delete(res); } catch (eDel) { /* ignore */ }
    }
  });
  return n;
}

function flushVisitorPending(uid) {
  uid = String(uid || '');
  if (!uid) return 0;
  const list = visitorPending.get(uid) || [];
  if (!list.length) return 0;
  const targets = socketsForVisitorUid(uid, { allowStale: true });
  if (!targets.length) return 0;
  let n = 0;
  const remain = [];
  list.forEach(function (raw) {
    let sent = 0;
    targets.forEach(function (client) {
      try {
        client.send(raw);
        sent += 1;
        n += 1;
      } catch (e) { /* ignore */ }
    });
    if (!sent) {
      remain.push(raw);
      return;
    }
    // Pending agent messages that finally land → Delivered ticks + DB persist.
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && parsed.event === 'message.new' && parsed.data) {
        const data = Object.assign({}, parsed.data, { visitor_uid: uid });
        emitDeliveredReceiptAfterVisitorWire(data);
      }
    } catch (eFlushTick) { /* ignore */ }
  });
  if (remain.length) visitorPending.set(uid, remain);
  else visitorPending.delete(uid);
  return n;
}

function cancelVisitorSocketGoneLeft(uid) {
  uid = String(uid || '');
  if (!uid) return;
  const t = visitorSocketGoneLeftTimers.get(uid);
  if (t) {
    clearTimeout(t);
    visitorSocketGoneLeftTimers.delete(uid);
  }
}

function countLiveVisitorSockets(uid, exceptWs) {
  uid = String(uid || '');
  if (!uid) return 0;
  let n = 0;
  const tabs = visitorSocketsByUid.get(uid);
  if (!tabs) return 0;
  tabs.forEach(function (client) {
    if (!client || client === exceptWs) return;
    if (client.readyState !== 0 && client.readyState !== 1) return;
    n += 1;
  });
  return n;
}

/** Persist Left via PHP so DB + staff poll match WS fanout. */
function persistVisitorLeftHttp(claims, presence) {
  if (!VISITOR_PRESENCE_URL) return;
  const uid = String((claims && claims.visitor_uid) || '');
  const cid = parseInt((claims && claims.conversation_id) || 0, 10) || 0;
  if (!uid) return;
  const bodyObj = {
    visitor_uid: uid,
    conversation_id: cid > 0 ? cid : undefined,
    chat_open: 0,
    page_visible: 0,
    window_focused: 0,
    status: 'left',
    left_site: 1,
    left_reason: (presence && presence.left_reason) || 'socket_gone',
    presence_ts: (presence && presence.presence_ts) || Date.now(),
    event: 'presence',
  };
  postVisitorPresenceHttp(bodyObj);
}

/** Socket back for a visitor Node had marked Left → PHP clears Left and pushes Traffic. */
function noteVisitorSocketBack(claims) {
  const uid = String((claims && claims.visitor_uid) || '');
  const mark = uid ? visitorGoneMarked.get(uid) : null;
  if (!mark) return;
  visitorGoneMarked.delete(uid);
  const cid = visitorLatestCid.get(uid) || parseInt(claims.conversation_id, 10) || mark.conversation_id || 0;
  postVisitorPresenceHttp({
    visitor_uid: uid,
    conversation_id: cid,
    page_visible: 1,
    presence_ts: visitorClockNow(uid, 0),
    event: 'presence',
  });
}

/**
 * Store Active / Minimized / Tab in the DB. Those frames only travel over WS, so
 * without this the DB keeps whatever the last HTTP write said and a desk loading
 * the inbox paints a stale status first, then flips when the WS replay lands.
 * Trailing debounce per visitor; only status changes are written. Left is not
 * written here (the widget beacons it and persistVisitorLeftHttp covers the rest).
 */
const PRESENCE_PERSIST_MS = envInt('LC_PRESENCE_PERSIST_MS', 1500);
const presencePersistByUid = new Map(); // uid → { timer, pending, lastKey }

function presencePersistKey(presence) {
  return String(presence.status || '') + ':' + (presence.widget_open ? 1 : 0) + ':' + (presence.page_visible ? 1 : 0);
}

function postPresencePersist(uid, cid, presence, extra) {
  postVisitorPresenceHttp(Object.assign({
    visitor_uid: uid,
    conversation_id: cid,
    chat_open: presence.widget_open ? 1 : 0,
    page_visible: presence.page_visible ? 1 : 0,
    status: String(presence.status || ''),
    presence_ts: presence.presence_ts || visitorClockNow(uid, 0),
    event: 'presence',
    persist_only: 1,
  }, extra || {}));
}

function schedulePresencePersist(uid, cid, presence) {
  uid = String(uid || '');
  if (!uid || !VISITOR_PRESENCE_URL || !presence) return;
  const status = String(presence.status || '').toLowerCase();
  if (!status) return;
  cid = parseInt(cid, 10) || 0;
  let rec = presencePersistByUid.get(uid);
  if (status === 'left') {
    // Next status after Left must be written even if it matches the one before.
    if (rec) {
      if (rec.timer) clearTimeout(rec.timer);
      presencePersistByUid.delete(uid);
    }
    return;
  }
  if (!rec) {
    if (presencePersistByUid.size >= 20000) prunePresencePersist();
    rec = { timer: null, pending: null, lastKey: '', lastStatus: '' };
    presencePersistByUid.set(uid, rec);
  }
  const prevStatus = rec.lastStatus;
  rec.lastStatus = status;
  // Active → Minimized is a transcript event (agent-only line), not just a flag:
  // write it now so a quick minimize + reopen is not folded away by the debounce.
  if (status === 'minimized' && prevStatus === 'active' && cid > 0) {
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = null;
    rec.pending = null;
    rec.lastKey = presencePersistKey(presence);
    postPresencePersist(uid, cid, presence, { from_status: 'active', log_minimize: 1 });
    return;
  }
  rec.pending = { cid: cid, presence: presence };
  if (rec.timer) return;
  rec.timer = setTimeout(function () {
    rec.timer = null;
    const job = rec.pending;
    rec.pending = null;
    if (!job) return;
    const key = presencePersistKey(job.presence);
    if (key === rec.lastKey) return;
    rec.lastKey = key;
    postPresencePersist(uid, job.cid, job.presence);
  }, PRESENCE_PERSIST_MS);
  if (rec.timer.unref) rec.timer.unref();
}

function prunePresencePersist() {
  presencePersistByUid.forEach(function (rec, uid) {
    if (!rec.timer) presencePersistByUid.delete(uid);
  });
}

function postVisitorPresenceHttp(bodyObj) {
  if (!VISITOR_PRESENCE_URL) return;
  if (!bodyObj.conversation_id) delete bodyObj.conversation_id;
  const body = JSON.stringify(bodyObj);
  let u;
  try { u = new URL(VISITOR_PRESENCE_URL); } catch (eUrl) { return; }
  const lib = u.protocol === 'https:' ? https : http;
  try {
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'LiveChat-Realtime-SocketGone',
        ...(VISITOR_ACK_HOST ? { Host: VISITOR_ACK_HOST } : {}),
      },
      agent: phpAgentFor(u),
      timeout: 5000,
    }, function (res) {
      res.on('data', function () {});
      res.on('end', function () {});
    });
    req.on('error', function () {});
    req.on('timeout', function () {
      try { req.destroy(); } catch (eT) { /* ignore */ }
    });
    req.write(body);
    req.end();
  } catch (eReq) { /* ignore */ }
}

/**
 * Last visitor socket gone — if browser never beacons Left (force-kill),
 * stamp Left after a short grace. Soft delay when Away/Minimized already set
 * so mobile background WS drops do not instantly flip to Left.
 */
function scheduleVisitorSocketGoneLeft(ws) {
  const claims = (ws && ws._lcClaims) || {};
  const role = String(claims.role || '');
  const uid = String(claims.visitor_uid || '');
  if (role !== 'visitor' || !uid) return;
  if (countLiveVisitorSockets(uid, ws) > 0) return;

  const lastStatus = String((ws._lcLastPresenceStatus || claims._lcLastPresenceStatus || '')).toLowerCase();
  if (lastStatus === 'left') return;

  cancelVisitorSocketGoneLeft(uid);
  const soft = (lastStatus === 'away' || lastStatus === 'minimized' || lastStatus === 'tab' || lastStatus === 'window');
  const tokenCid = parseInt(claims.conversation_id, 10) || 0;
  const snapClaims = {
    visitor_uid: uid,
    conversation_id: visitorLatestCid.get(uid) || visitorSocketCid(ws),
    brand_id: parseInt(claims.brand_id, 10) || 0,
    agent_id: parseInt(claims.agent_id, 10) || 0,
  };
  // Browsing only (no chat): a slow full-page hop must reconnect inside this.
  const wait = (parseInt(snapClaims.conversation_id, 10) || 0) < 1
    ? VISITOR_SOCKET_GONE_LEFT_BROWSE_MS
    : (soft ? VISITOR_SOCKET_GONE_LEFT_SOFT_MS : VISITOR_SOCKET_GONE_LEFT_MS);

  const timer = setTimeout(function () {
    visitorSocketGoneLeftTimers.delete(uid);
    if (countLiveVisitorSockets(uid, null) > 0) return;
    if (visitorSockets.get(uid)) return;

    // A reopen during the grace window moves the visitor to a newer chat.
    const cid = visitorLatestCid.get(uid) || parseInt(snapClaims.conversation_id, 10) || 0;
    rtStats.socketGoneLeft += 1;
    visitorGoneMarked.set(uid, { at: Date.now(), conversation_id: cid });
    if (cid < 1) {
      // No chat room to tell; PHP marks Left and pushes the Traffic row.
      persistVisitorLeftHttp(snapClaims, {
        status: 'left',
        left_reason: 'socket_gone',
        presence_ts: visitorClockNow(uid, Date.now()),
      });
      return;
    }
    snapClaims.conversation_id = cid;

    const presence = {
      status: 'left',
      widget_open: false,
      page_visible: false,
      left_site: true,
      left_reason: 'socket_gone',
      presence_ts: visitorClockNow(uid, lastVisitorPresenceTs(cid)),
    };
    if (lastStatus) presence.from_status = lastStatus;
    const channels = ['conv:' + cid, 'staff:conv:' + cid];
    // Agents may still sit on the chat the token was minted for.
    if (tokenCid > 0 && tokenCid !== cid) channels.push('staff:conv:' + tokenCid);
    if (snapClaims.brand_id > 0) channels.push('brand:' + snapClaims.brand_id + ':inbox');
    if (snapClaims.agent_id > 0) channels.push('agent:' + snapClaims.agent_id);
    try {
      publishMany(channels, 'visitor.presence', {
        conversation_id: cid,
        visitor_presence: presence,
      });
    } catch (ePub) { /* ignore */ }
    persistVisitorLeftHttp(snapClaims, presence);
  }, wait);

  visitorSocketGoneLeftTimers.set(uid, timer);
}

/* realtime/server/modules/05-server.js — part 5 of server.js */
function visitorUidsFromChannels(channels) {
  const uids = [];
  (channels || []).forEach(function (ch) {
    const name = String(ch || '');
    if (name.indexOf('visitor:') === 0) {
      const uid = name.slice('visitor:'.length);
      if (uid && uids.indexOf(uid) === -1) uids.push(uid);
    }
  });
  return uids;
}

function unsubscribeAll(ws) {
  unregisterVisitorSocket(ws);
  if (!ws._lcChannels) return;
  ws._lcChannels.forEach(function (ch) {
    const set = channelSubs.get(ch);
    if (set) {
      set.delete(ws);
      if (!set.size) channelSubs.delete(ch);
    }
  });
  ws._lcChannels.clear();
}

function publish(channel, event, data) {
  const set = channelSubs.get(channel);
  if (!set || !set.size) return 0;
  const payload = JSON.stringify({ type: 'event', channel, event, data: data || {} });
  let n = 0;
  set.forEach(function (client) {
    if (client.readyState === 1) {
      client.send(payload);
      n += 1;
    }
  });
  return n;
}

/** Recent message.new — replay on late subscribe (missed live publish). */
const recentMessageNew = new Map(); // key: conv:ID | visitor:UID → [{payload, ts}]
const RECENT_MAX = 25;
const RECENT_TTL_MS = envInt('LC_RECENT_TTL_MS', 120000);

function rememberMessageNew(channels, data) {
  const payload = {
    type: 'event',
    event: 'message.new',
    data: data || {},
  };
  const raw = JSON.stringify(payload);
  const ts = Date.now();
  const keys = [];
  const cid = parseInt(data && data.conversation_id, 10) || 0;
  if (cid > 0) {
    keys.push('conv:' + cid);
    keys.push('staff:conv:' + cid);
  }
  (channels || []).forEach(function (ch) {
    const name = String(ch || '');
    // Remember on every room that may join late (agent reconnect / open chat).
    // Staff replay replaces HTTP catch-up poll.
    if (
      name.indexOf('visitor:') === 0 ||
      name.indexOf('conv:') === 0 ||
      name.indexOf('staff:conv:') === 0 ||
      name.indexOf('agent:') === 0
    ) {
      if (keys.indexOf(name) === -1) keys.push(name);
    }
  });
  keys.forEach(function (key) {
    let list = recentMessageNew.get(key) || [];
    list.push({ raw: raw, ts: ts });
    if (list.length > RECENT_MAX) list = list.slice(-RECENT_MAX);
    recentMessageNew.set(key, list);
  });
}

function replayMessageNew(ws, channel) {
  const list = recentMessageNew.get(String(channel || '')) || [];
  if (!list.length || !ws || ws.readyState !== 1) return 0;
  const now = Date.now();
  let n = 0;
  list.forEach(function (item) {
    if (!item || (now - (item.ts || 0)) > RECENT_TTL_MS) return;
    try {
      ws.send(item.raw);
      n += 1;
    } catch (e) { /* ignore */ }
  });
  return n;
}

function publishMany(channels, event, data) {
  data = slimEventData(event, data || {});
  if (event === 'visitor.presence' && !acceptVisitorPresence(channels, data)) {
    rtStats.presenceDropped += 1;
    return { delivered: 0, visitorDelivered: 0, dropped: true };
  }
  const payload = JSON.stringify({
    type: 'event',
    channel: String((channels && channels[0]) || ''),
    event: event,
    data: data,
  });
  const seenClients = new Set();
  let n = 0;
  let visitorDelivered = 0;
  (channels || []).forEach(function (ch) {
    const name = String(ch || '');
    if (!name) return;
    const set = channelSubs.get(name);
    if (!set || !set.size) return;
    set.forEach(function (client) {
      if (client.readyState !== 1 || seenClients.has(client)) return;
      const role = String((client._lcClaims && client._lcClaims.role) || '');
      // Presence is staff-facing — never echo back onto the visitor socket.
      if (event === 'visitor.presence' && role === 'visitor') return;
      // Close / lifecycle always land. message.new also goes to open-but-quiet
      // sockets (Tab/away often stops app frames while the pipe is still up) —
      // freshness skip left those visitors on single ticks despite a live WS.
      // Heartbeat still terminates true ghosts.
      seenClients.add(client);
      try {
        client.send(payload);
        n += 1;
        if (role === 'visitor') visitorDelivered += 1;
      } catch (e) {
        try { set.delete(client); } catch (eDel) { /* ignore */ }
      }
    });
  });
  // Also deliver via uid map (fresh sockets + pending retransmit)
  if (event === 'message.new' || event === 'typing' || event === 'message.receipts'
    || event === 'conversation.updated' || event === 'chat.closed') {
    const uids = visitorUidsFromChannels(channels);
    const dataUid = String((data && data.visitor_uid) || '');
    if (dataUid && uids.indexOf(dataUid) === -1) uids.push(dataUid);
    // Also any visitor sitting on conv:ID (even if visitor: channel missing from publish list)
    (channels || []).forEach(function (ch) {
      const name = String(ch || '');
      const m = /^conv:(\d+)$/.exec(name);
      if (!m) return;
      const set = channelSubs.get(name);
      if (!set) return;
      set.forEach(function (client) {
        const claims = client._lcClaims || {};
        if (String(claims.role || '') !== 'visitor') return;
        const uid = String(claims.visitor_uid || '');
        if (uid && uids.indexOf(uid) === -1) uids.push(uid);
      });
    });
    uids.forEach(function (uid) {
      // Pass seenClients so uid path does not re-send the same socket this hop.
      const extra = deliverToVisitorUid(uid, event, data, seenClients);
      if (extra > 0) {
        n += extra;
        visitorDelivered += extra;
      }
      // SSE path — independent of WS ghosts (EventSource is the reliable visitor pipe)
      if (event === 'message.new' || event === 'typing' || event === 'message.receipts'
        || event === 'conversation.updated') {
        const sseN = sseDeliverToVisitorUid(uid, event, data);
        if (sseN > 0) {
          n += sseN;
          visitorDelivered += sseN;
        }
      }
    });
  }
  return { delivered: n, visitorDelivered: visitorDelivered };
}

function readJson(req) {
  return new Promise(function (resolve, reject) {
    let raw = '';
    req.on('data', function (chunk) { raw += chunk; });
    req.on('end', function () {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/* realtime/server/modules/05b-presence-cache.js — ordered visitor presence per conversation */
/**
 * One presence record per conversation, ordered by presence_ts (the visitor's
 * browser clock — PHP stores the same clock in visitors.presence_ts). Every room
 * (staff:conv, conv, brand inbox, agent) replays this one record, so a refreshing
 * desk can never get Left from one room and Minimized from another.
 */
const visitorPresenceByCid = new Map(); // cid → { presence, ts, at, rooms:Set }
const presenceCidsByRoom = new Map(); // room → Set<cid>
const PRESENCE_REPLAY_TTL_MS = envInt('LC_PRESENCE_REPLAY_TTL_MS', 30 * 60 * 1000);
/** A frame this much older than the record is a corrected browser clock, not a late frame. */
const PRESENCE_CLOCK_RESET_MS = 10 * 60 * 1000;
const PRESENCE_ROOM_REPLAY_MAX = 500;

function isPresenceRoom(name) {
  return /^conv:\d+$/.test(name)
    || /^staff:conv:\d+$/.test(name)
    || /^agent:\d+$/.test(name)
    || /^brand:\d+:inbox$/.test(name);
}

function presenceRecordFresh(rec, now) {
  return !!rec && (now - rec.at) <= PRESENCE_REPLAY_TTL_MS;
}

/**
 * Store the frame if it is not older than what desks already have.
 * @returns {boolean} false → stale or duplicate; caller must not fan it out.
 */
function acceptVisitorPresence(channels, data) {
  data = data || {};
  const presence = data.visitor_presence || null;
  if (!presence || typeof presence !== 'object') return true;
  const status = String(presence.status || '').toLowerCase();
  if (!status) return true;
  const cid = parseInt(data.conversation_id, 10) || 0;
  if (cid < 1) return true;
  const now = Date.now();
  const ts = parseInt(presence.presence_ts, 10) || 0;
  const prev = visitorPresenceByCid.get(cid);
  if (presenceRecordFresh(prev, now) && ts > 0 && prev.ts > 0) {
    if (ts < prev.ts && (prev.ts - ts) < PRESENCE_CLOCK_RESET_MS) return false;
    if (ts === prev.ts
      && status === prev.presence.status
      && !!presence.widget_open === !!prev.presence.widget_open
      && !!presence.page_visible === !!prev.presence.page_visible) {
      return false;
    }
  }
  const rooms = (prev && prev.rooms) || new Set();
  rooms.add('conv:' + cid);
  rooms.add('staff:conv:' + cid);
  (channels || []).forEach(function (ch) {
    const name = String(ch || '');
    if (isPresenceRoom(name)) rooms.add(name);
  });
  rooms.forEach(function (room) {
    let set = presenceCidsByRoom.get(room);
    if (!set) {
      set = new Set();
      presenceCidsByRoom.set(room, set);
    }
    set.add(cid);
  });
  visitorPresenceByCid.set(cid, {
    presence: presence,
    ts: ts > 0 ? ts : ((prev && prev.ts) || 0),
    at: now,
    rooms: rooms,
  });
  return true;
}

/** Newest presence_ts the desk has for this conversation (visitor clock), or 0. */
function lastVisitorPresenceTs(cid) {
  const rec = visitorPresenceByCid.get(parseInt(cid, 10) || 0);
  return rec ? rec.ts : 0;
}

/**
 * Desk shows Left site → never upgrade agent ticks to Delivered.
 * Tab/away/active return false so normal delivered/read still work.
 * When the visitor comes back, presence updates and this gate opens again.
 */
function visitorPresenceMeansLeft(cid, uid) {
  cid = parseInt(cid, 10) || 0;
  if (cid > 0) {
    const rec = visitorPresenceByCid.get(cid);
    if (rec && rec.presence && presenceRecordFresh(rec, Date.now())) {
      const st = String(rec.presence.status || '').toLowerCase();
      if (st === 'left' || rec.presence.left_site) return true;
    }
  }
  uid = String(uid || '').trim();
  if (uid && typeof visitorGoneMarked !== 'undefined' && visitorGoneMarked.has(uid)) {
    return true;
  }
  return false;
}

function prunePresenceStore() {
  const now = Date.now();
  visitorPresenceByCid.forEach(function (rec, cid) {
    if (presenceRecordFresh(rec, now)) return;
    rec.rooms.forEach(function (room) {
      const set = presenceCidsByRoom.get(room);
      if (!set) return;
      set.delete(cid);
      if (!set.size) presenceCidsByRoom.delete(room);
    });
    visitorPresenceByCid.delete(cid);
  });
}

/** Newest status a live visitor tab reported for this chat (record expired / server restarted). */
function liveVisitorPresenceForCid(cid) {
  cid = parseInt(cid, 10) || 0;
  if (cid < 1 || typeof visitorSockets === 'undefined') return null;
  let best = null;
  let bestTs = -1;
  allSockets.forEach(function (sock) {
    if (!sock || sock.readyState !== 1 || !sock._lcLastPresencePayload) return;
    if (visitorSocketCid(sock) !== cid) return;
    const payload = sock._lcLastPresencePayload;
    const ts = parseInt(payload.visitor_presence && payload.visitor_presence.presence_ts, 10) || 0;
    if (ts > bestTs) {
      best = payload;
      bestTs = ts;
    }
  });
  return best;
}

function presenceReplayFrame(room, data) {
  return JSON.stringify({ type: 'event', channel: room, event: 'visitor.presence', data: data });
}

function replayVisitorPresence(ws, channel) {
  const room = String(channel || '');
  if (!ws || ws.readyState !== 1 || !isPresenceRoom(room)) return 0;
  const now = Date.now();
  const frames = [];
  const conv = /^(?:staff:)?conv:(\d+)$/.exec(room);
  if (conv) {
    const cid = parseInt(conv[1], 10);
    const rec = visitorPresenceByCid.get(cid);
    if (presenceRecordFresh(rec, now)) {
      frames.push(presenceReplayFrame(room, { conversation_id: cid, visitor_presence: rec.presence }));
    } else {
      const live = liveVisitorPresenceForCid(cid);
      if (live) frames.push(presenceReplayFrame(room, live));
    }
  } else {
    const cids = presenceCidsByRoom.get(room);
    if (cids) {
      cids.forEach(function (cid) {
        if (frames.length >= PRESENCE_ROOM_REPLAY_MAX) return;
        const rec = visitorPresenceByCid.get(cid);
        if (!presenceRecordFresh(rec, now)) return;
        frames.push(presenceReplayFrame(room, { conversation_id: cid, visitor_presence: rec.presence }));
      });
    }
  }
  let n = 0;
  frames.forEach(function (raw) {
    try {
      ws.send(raw);
      n += 1;
    } catch (eReplay) { /* ignore */ }
  });
  return n;
}

/** Ask the live visitor to re-emit current Active/Tab/Minimized (WS-only). */
function nudgeVisitorPresenceRefresh(channel) {
  const m = /^(?:staff:)?conv:(\d+)$/.exec(String(channel || ''));
  if (!m) return 0;
  const cid = parseInt(m[1], 10) || 0;
  if (cid < 1) return 0;
  const convCh = 'conv:' + cid;
  const raw = JSON.stringify({
    type: 'event',
    channel: convCh,
    event: 'presence.refresh',
    data: { conversation_id: cid },
  });
  let n = 0;
  const set = channelSubs.get(convCh);
  if (set) {
    set.forEach(function (client) {
      if (!client || client.readyState !== 1) return;
      if (String((client._lcClaims && client._lcClaims.role) || '') !== 'visitor') return;
      try { client.send(raw); n += 1; } catch (eN) { /* ignore */ }
    });
  }
  return n;
}

/* realtime/server/modules/05c-visits.js — durable visit events (shadow mode) */
/**
 * Widget sends visit.event over its socket → we append to a local log file →
 * ack the browser (it then forgets the event) → upload batches to PHP every
 * second. The log survives pm2 restarts and PHP/MySQL outages; PHP dedupes by
 * event id, so replays and browser resends never double count.
 */
const visitsNet = require('net');
const VISITS_INGEST_URL = String(process.env.LC_VISITS_INGEST_URL || '').trim()
  || (VISITOR_SEND_URL ? VISITOR_SEND_URL.replace(/visitor-send\.php/i, 'visit-ingest.php') : '');
const VISITS_ENABLED = !!VISITS_INGEST_URL && String(process.env.LC_VISITS_ENABLED || '1') !== '0';
const VISITS_WAL_DIR = String(process.env.LC_VISITS_WAL_DIR || '').trim()
  || path.join(__dirname, 'data', 'visits-wal');
const VISITS_FLUSH_MS = envInt('LC_VISITS_FLUSH_MS', 200);
const VISITS_UPLOAD_MS = envInt('LC_VISITS_UPLOAD_MS', 1000);
const VISITS_BATCH_MAX = envInt('LC_VISITS_BATCH_MAX', 500);
/** Past this many unsent events we stop acking; browsers keep them and retry. */
const VISITS_QUEUE_MAX = envInt('LC_VISITS_QUEUE_MAX', 50000);
/** Also keeps Traffic's last_seen fresh — must stay well under its 60 s online window. */
const VISITS_ALIVE_MS = envInt('LC_VISITS_ALIVE_MS', 45000);
/** Last socket gone this long → visit_end (same-site navigation reconnects well inside it). */
const VISITS_END_GRACE_MS = envInt('LC_VISITS_END_GRACE_MS', 60000);
const VISITS_SEGMENT_MAX_LINES = 5000;
const VISITS_SEGMENT_MAX_MS = envInt('LC_VISITS_SEGMENT_MS', 60000);
const VISITS_PER_SOCKET_PER_MIN = 120;
/** An event PHP neither accepts nor rejects this many times is dropped so its segment can go. */
const VISITS_MAX_TRIES = 20;

const visitsState = {
  walOk: false,
  /** {ev, ws} waiting for the log write */
  buffer: [],
  writing: false,
  /** {ev, seg, ws, tries} logged (or held in memory when the disk failed), waiting for upload */
  queue: [],
  uploading: false,
  backoffMs: 0,
  nextUploadAt: 0,
  segName: '',
  segLines: 0,
  segOpenedAt: 0,
  /** segment file → events from it not yet uploaded */
  segRemaining: new Map(),
  /** brand_id → Set(visitor_uid) to report as alive with the next upload */
  pendingAlive: null,
  /** uid|brand → timer for visit_end */
  endTimers: new Map(),
  stats: {
    received: 0, logged: 0, uploaded: 0, rejected: 0, dropped: 0, refused: 0,
    replayed: 0, uploadFail: 0, lastUploadAt: 0, lastError: '',
  },
};

function visitsIpFromRequest(req) {
  const h = (req && req.headers) || {};
  const list = [h['cf-connecting-ip'], String(h['x-forwarded-for'] || '').split(',')[0], h['x-real-ip'],
    req && req.socket && req.socket.remoteAddress];
  for (let i = 0; i < list.length; i++) {
    const ip = String(list[i] || '').trim().replace(/^::ffff:(?=\d)/, '');
    if (ip && visitsNet.isIP(ip)) return ip;
  }
  return '';
}

function visitsStr(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function visitsId(v) {
  return String(v == null ? '' : v).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

/** Browser event → stored event. Identity, IP and UA come from the socket, never the payload. */
function visitsFromClient(raw, claims, ws, offsetMs, now) {
  if (!raw || typeof raw !== 'object') return null;
  const id = visitsId(raw.id);
  const type = String(raw.type || '');
  const uid = String(claims.visitor_uid || '');
  const brandId = parseInt(claims.brand_id, 10) || 0;
  if (!id || !uid || brandId < 1) return null;
  if (type !== 'page_view' && type !== 'page_leave') return null;
  let at = parseInt(raw.at, 10) || 0;
  at = at > 0 ? at + offsetMs : now;
  if (at > now) at = now;
  return {
    id: id,
    type: type,
    visitor_uid: uid,
    brand_id: brandId,
    at: at,
    ip: ws._lcVisitIp || '',
    ua: ws._lcUa || '',
    url: visitsStr(raw.url, 500),
    title: visitsStr(raw.title, 255),
    referrer: visitsStr(raw.referrer, 500),
    page_event_id: visitsId(raw.page_event_id),
    duration: Math.max(0, Math.min(86400, parseInt(raw.duration, 10) || 0)),
  };
}

function visitsBacklog() {
  return visitsState.buffer.length + visitsState.queue.length;
}

/** client_event visit.event: {events: [...], sent_at: ms}. */
function visitsAccept(ws, claims, data) {
  if (!VISITS_ENABLED) return;
  const now = Date.now();
  if (!ws._lcVisitRate || now - ws._lcVisitRate.at > 60000) ws._lcVisitRate = { at: now, n: 0 };
  const list = Array.isArray(data && data.events) ? data.events.slice(0, 50) : [];
  const sentAt = parseInt(data && data.sent_at, 10) || 0;
  const offset = sentAt > 0 ? now - sentAt : 0;
  list.forEach(function (raw) {
    if (ws._lcVisitRate.n >= VISITS_PER_SOCKET_PER_MIN) return;
    const ev = visitsFromClient(raw, claims, ws, offset, now);
    if (!ev) return;
    ws._lcVisitRate.n += 1;
    if (visitsBacklog() >= VISITS_QUEUE_MAX) {
      visitsState.stats.refused += 1;
      return;
    }
    visitsState.stats.received += 1;
    visitsState.buffer.push({ ev: ev, ws: ws });
  });
}

function visitsAck(items) {
  const byWs = new Map();
  items.forEach(function (it) {
    if (!it.ws || it.ws.readyState !== 1) return;
    if (!byWs.has(it.ws)) byWs.set(it.ws, []);
    byWs.get(it.ws).push(it.ev.id);
  });
  byWs.forEach(function (ids, ws) {
    try {
      ws.send(JSON.stringify({ type: 'event', event: 'visit.ack', data: { ids: ids } }));
    } catch (e) { /* ignore */ }
  });
}

function visitsSegPath(seg) {
  return path.join(VISITS_WAL_DIR, seg);
}

function visitsDropSegmentIfDone(seg) {
  if (!seg || seg === visitsState.segName) return;
  if ((visitsState.segRemaining.get(seg) || 0) > 0) return;
  visitsState.segRemaining.delete(seg);
  fs.unlink(visitsSegPath(seg), function () {});
}

function visitsRollSegment() {
  const now = Date.now();
  if (visitsState.segName
    && visitsState.segLines < VISITS_SEGMENT_MAX_LINES
    && now - visitsState.segOpenedAt < VISITS_SEGMENT_MAX_MS) return;
  const prev = visitsState.segName;
  visitsState.segName = 'seg-' + now + '-' + crypto.randomBytes(3).toString('hex') + '.jsonl';
  visitsState.segLines = 0;
  visitsState.segOpenedAt = now;
  if (prev) visitsDropSegmentIfDone(prev);
}

function visitsFlushLog() {
  if (visitsState.writing) return;
  if (!visitsState.buffer.length) {
    // Quiet period: retire the current segment so it is deleted once uploaded.
    if (visitsState.segName && Date.now() - visitsState.segOpenedAt >= VISITS_SEGMENT_MAX_MS) {
      const idle = visitsState.segName;
      visitsState.segName = '';
      visitsDropSegmentIfDone(idle);
    }
    return;
  }
  const batch = visitsState.buffer.splice(0, visitsState.buffer.length);
  const holdInMemory = function () {
    batch.forEach(function (b) { visitsState.queue.push({ ev: b.ev, seg: '', ws: b.ws, tries: 0 }); });
  };
  if (!visitsState.walOk) { holdInMemory(); return; }
  visitsRollSegment();
  const seg = visitsState.segName;
  const body = batch.map(function (b) { return JSON.stringify(b.ev); }).join('\n') + '\n';
  visitsState.writing = true;
  fs.appendFile(visitsSegPath(seg), body, function (err) {
    visitsState.writing = false;
    if (err) {
      // No ack yet: these are acked once PHP has them.
      visitsState.stats.lastError = 'wal ' + (err.code || err.message);
      holdInMemory();
      return;
    }
    visitsState.segLines += batch.length;
    visitsState.segRemaining.set(seg, (visitsState.segRemaining.get(seg) || 0) + batch.length);
    visitsState.stats.logged += batch.length;
    batch.forEach(function (b) { visitsState.queue.push({ ev: b.ev, seg: seg, ws: null, tries: 0 }); });
    visitsAck(batch);
  });
}

function visitsTakeAlive() {
  const alive = visitsState.pendingAlive;
  if (!alive) return null;
  visitsState.pendingAlive = null;
  const out = {};
  alive.forEach(function (uids, brandId) { out[brandId] = Array.from(uids); });
  return out;
}

function visitsRestoreAlive(alive) {
  if (!alive) return;
  if (!visitsState.pendingAlive) visitsState.pendingAlive = new Map();
  Object.keys(alive).forEach(function (brandId) {
    if (!visitsState.pendingAlive.has(brandId)) visitsState.pendingAlive.set(brandId, new Set());
    const set = visitsState.pendingAlive.get(brandId);
    alive[brandId].forEach(function (uid) { set.add(uid); });
  });
}

function visitsPost(body, done) {
  let u;
  try { u = new URL(VISITS_INGEST_URL); } catch (eUrl) { done(null, 'bad url'); return; }
  const lib = u.protocol === 'https:' ? https : http;
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  let finished = false;
  const finish = function (res, err) {
    if (finished) return;
    finished = true;
    done(res, err);
  };
  try {
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'LiveChat-Realtime-Visits',
        'X-LC-Signature': sig,
        ...(VISITOR_ACK_HOST ? { Host: VISITOR_ACK_HOST } : {}),
      },
      agent: phpAgentFor(u),
      timeout: 20000,
    }, function (res) {
      let raw = '';
      res.on('data', function (c) { raw += c; });
      res.on('end', function () {
        let json = null;
        try { json = JSON.parse(raw); } catch (e) { /* ignore */ }
        if (res.statusCode !== 200 || !json || !json.success) {
          finish(null, 'http ' + res.statusCode);
          return;
        }
        finish(json, '');
      });
    });
    req.on('error', function (e) { finish(null, e.code || e.message); });
    req.on('timeout', function () { req.destroy(new Error('timeout')); });
    req.write(body);
    req.end();
  } catch (eReq) {
    finish(null, eReq.message);
  }
}

function visitsUpload() {
  if (!VISITS_ENABLED || visitsState.uploading) return;
  if (Date.now() < visitsState.nextUploadAt) return;
  if (!visitsState.queue.length && !visitsState.pendingAlive) return;
  const items = visitsState.queue.slice(0, VISITS_BATCH_MAX);
  const alive = visitsTakeAlive();
  const payload = { events: items.map(function (it) { return it.ev; }) };
  if (alive) {
    payload.alive = alive;
    payload.sweep = true;
  }
  visitsState.uploading = true;
  visitsPost(JSON.stringify(payload), function (res, err) {
    visitsState.uploading = false;
    if (!res) {
      visitsState.stats.uploadFail += 1;
      visitsState.stats.lastError = 'upload ' + err;
      visitsState.backoffMs = Math.min(60000, visitsState.backoffMs ? visitsState.backoffMs * 2 : 1000);
      visitsState.nextUploadAt = Date.now() + visitsState.backoffMs;
      visitsRestoreAlive(alive);
      return;
    }
    visitsState.backoffMs = 0;
    visitsState.nextUploadAt = 0;
    visitsState.stats.lastUploadAt = Date.now();
    const accepted = new Set(Array.isArray(res.accepted) ? res.accepted.map(String) : []);
    const rejected = new Set(Array.isArray(res.rejected) ? res.rejected.map(String) : []);
    // Only this loop removes from the head, and only one upload runs at a time.
    visitsState.queue.splice(0, items.length);
    const retry = [];
    const done = [];
    items.forEach(function (it) {
      if (accepted.has(it.ev.id)) {
        visitsState.stats.uploaded += 1;
        done.push(it);
      } else if (rejected.has(it.ev.id)) {
        visitsState.stats.rejected += 1;
        done.push(it);
      } else if (++it.tries >= VISITS_MAX_TRIES) {
        visitsState.stats.dropped += 1;
        done.push(it);
      } else {
        retry.push(it);
      }
    });
    if (retry.length) visitsState.queue = retry.concat(visitsState.queue);
    visitsAck(done.filter(function (it) { return !it.seg; }));
    const touched = new Set();
    done.forEach(function (it) {
      if (!it.seg) return;
      visitsState.segRemaining.set(it.seg, (visitsState.segRemaining.get(it.seg) || 0) - 1);
      touched.add(it.seg);
    });
    touched.forEach(visitsDropSegmentIfDone);
    // Large backlog (after an outage) drains back to back instead of 1 batch/sec.
    if (visitsState.queue.length >= VISITS_BATCH_MAX) setImmediate(visitsUpload);
  });
}

function visitsCollectAlive() {
  const alive = new Map();
  allSockets.forEach(function (ws) {
    if (!ws._lcAuthed || ws.readyState !== 1) return;
    const c = ws._lcClaims || {};
    if (String(c.role || '') !== 'visitor') return;
    const uid = String(c.visitor_uid || '');
    const brandId = String(parseInt(c.brand_id, 10) || 0);
    if (!uid || brandId === '0') return;
    if (!alive.has(brandId)) alive.set(brandId, new Set());
    alive.get(brandId).add(uid);
  });
  // Sweep runs with the alive report, so send one even when nobody is online.
  visitsState.pendingAlive = alive;
}

/** Last socket for this visitor closed: end the visit unless one comes back within the grace. */
function visitsOnSocketClose(ws) {
  if (!VISITS_ENABLED || !ws || !ws._lcAuthed) return;
  const c = ws._lcClaims || {};
  if (String(c.role || '') !== 'visitor') return;
  const uid = String(c.visitor_uid || '');
  const brandId = parseInt(c.brand_id, 10) || 0;
  if (!uid || brandId < 1) return;
  if (countLiveVisitorSockets(uid, ws) > 0) return;
  const key = uid + '|' + brandId;
  if (visitsState.endTimers.has(key)) clearTimeout(visitsState.endTimers.get(key));
  const ip = ws._lcVisitIp || '';
  const ua = ws._lcUa || '';
  const goneAt = Date.now();
  const timer = setTimeout(function () {
    visitsState.endTimers.delete(key);
    if (countLiveVisitorSockets(uid) > 0) return;
    visitsState.stats.received += 1;
    visitsState.buffer.push({
      ev: {
        id: 'end' + goneAt.toString(36) + crypto.randomBytes(6).toString('hex'),
        type: 'visit_end',
        visitor_uid: uid,
        brand_id: brandId,
        at: goneAt,
        ip: ip,
        ua: ua,
        reason: 'socket_gone',
      },
      ws: null,
    });
  }, VISITS_END_GRACE_MS);
  if (timer.unref) timer.unref();
  visitsState.endTimers.set(key, timer);
}

function visitsOnVisitorAuth(claims) {
  const uid = String((claims && claims.visitor_uid) || '');
  const brandId = parseInt(claims && claims.brand_id, 10) || 0;
  const key = uid + '|' + brandId;
  const timer = visitsState.endTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    visitsState.endTimers.delete(key);
  }
}

/** Load segments left by the previous process; everything in them is re-uploaded (PHP dedupes). */
function visitsBoot() {
  if (!VISITS_ENABLED) return;
  try {
    fs.mkdirSync(VISITS_WAL_DIR, { recursive: true });
    visitsState.walOk = true;
  } catch (e) {
    visitsState.stats.lastError = 'wal dir ' + (e.code || e.message);
    console.warn('[livechat-realtime] visits log dir unavailable, holding events in memory: ' + e.message);
    return;
  }
  let files = [];
  try {
    files = fs.readdirSync(VISITS_WAL_DIR).filter(function (f) { return /^seg-.+\.jsonl$/.test(f); }).sort();
  } catch (e) { files = []; }
  files.forEach(function (f) {
    let text = '';
    try { text = fs.readFileSync(visitsSegPath(f), 'utf8'); } catch (e) { return; }
    let n = 0;
    text.split('\n').forEach(function (line) {
      if (!line.trim()) return;
      let ev = null;
      // A torn last line from a crash mid-write is skipped; the browser still has that event.
      try { ev = JSON.parse(line); } catch (e) { return; }
      if (!ev || !ev.id) return;
      visitsState.queue.push({ ev: ev, seg: f, ws: null, tries: 0 });
      n += 1;
    });
    if (n > 0) visitsState.segRemaining.set(f, n);
    else fs.unlink(visitsSegPath(f), function () {});
    visitsState.stats.replayed += n;
  });
  if (visitsState.stats.replayed) {
    console.log('[livechat-realtime] visits: replaying ' + visitsState.stats.replayed + ' logged events');
  }
}

function visitsHealth() {
  return Object.assign({
    enabled: VISITS_ENABLED,
    walOk: visitsState.walOk,
    buffered: visitsState.buffer.length,
    queued: visitsState.queue.length,
    segments: visitsState.segRemaining.size,
    pendingEnds: visitsState.endTimers.size,
    backoffMs: visitsState.backoffMs,
  }, visitsState.stats);
}

if (VISITS_ENABLED) {
  visitsBoot();
  setInterval(visitsFlushLog, VISITS_FLUSH_MS);
  setInterval(visitsUpload, VISITS_UPLOAD_MS);
  setInterval(visitsCollectAlive, VISITS_ALIVE_MS);
}

/* realtime/server/modules/06-server.js — part 6 of server.js */
const requestHandler = async function (req, res) {
  // Nginx location /lc-realtime + proxy_pass .../ can produce //health — normalize.
  const urlPath = String(req.url || '/').split('?')[0].replace(/\/{2,}/g, '/') || '/';

  if (req.method === 'POST' && urlPath === '/publish') {
    if (req.headers['x-lc-secret'] !== SECRET) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    try {
      const body = await readJson(req);
      const tPub = Date.now();
      const event = String(body.event || '');
      const channels = Array.isArray(body.channels)
        ? body.channels.map(function (c) { return String(c || ''); }).filter(Boolean)
        : [];
      if (body.channel) {
        channels.unshift(String(body.channel));
      }
      if (!channels.length || !event) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid payload' }));
        return;
      }
      const slimData = slimEventData(event, body.data || {});
      // Remember BEFORE fanout so an immediate refresh/replay includes this frame
      if (event === 'message.new') {
        rememberMessageNew(channels, slimData);
      }
      if (event === 'message.new' || event === 'conversation.updated') {
        const pubCid = parseInt(slimData && slimData.conversation_id, 10) || 0;
        if (pubCid > 0) {
          visitorUidsFromChannels(channels).forEach(function (uid) { noteVisitorCid(uid, pubCid, null); });
          if (slimData.visitor_uid) noteVisitorCid(slimData.visitor_uid, pubCid, null);
        }
      }
      const result = publishMany(channels, event, slimData);
      // Backward compatible if an old publishMany returned a bare number
      const delivered = (result && typeof result === 'object')
        ? (result.delivered | 0)
        : (parseInt(result, 10) || 0);
      const visitorDelivered = (result && typeof result === 'object')
        ? (result.visitorDelivered | 0)
        : -1;
      // Diagnose cid / uid / channel mismatch for live debugging
      const visitorTargets = [];
      if (event === 'message.new') {
        const tipUids = visitorUidsFromChannels(channels);
        const dataUid = String((slimData && slimData.visitor_uid) || '');
        if (dataUid && tipUids.indexOf(dataUid) === -1) tipUids.push(dataUid);
        tipUids.forEach(function (uid) {
          socketsForVisitorUid(uid).forEach(function (sock) {
            const claims = sock._lcClaims || {};
            visitorTargets.push({
              uid: uid,
              claimCid: parseInt(claims.conversation_id, 10) || 0,
              channels: Array.from(sock._lcChannels || []).slice(0, 6),
              fresh: isVisitorSocketFresh(sock),
              buffered: typeof sock.bufferedAmount === 'number' ? sock.bufferedAmount : -1,
            });
          });
        });
        const next = {
          at: Date.now(),
          conversation_id: parseInt(slimData.conversation_id, 10) || 0,
          message_id: parseInt(slimData.message_id, 10)
            || parseInt(slimData.message && slimData.message.id, 10)
            || 0,
          delivered: delivered,
          visitorDelivered: visitorDelivered,
          channels: channels.slice(0, 8),
          visitorTargets: visitorTargets.slice(0, 8),
          bytes: Buffer.byteLength(JSON.stringify(slimData)),
        };
        // Same message: keep best visitorDelivered (inbox hop must not wipe visitor: success).
        // New message / stale: always replace.
        if (!lastMessageNew
          || next.message_id !== lastMessageNew.message_id
          || (next.at - (lastMessageNew.at || 0)) > 8000) {
          lastMessageNew = next;
        } else if (next.visitorDelivered >= (lastMessageNew.visitorDelivered || 0)) {
          lastMessageNew = next;
        }
        // Wire hit visitor socket → staff ticks go Delivered now (don't wait on paint ack).
        if (visitorDelivered > 0) {
          try { emitDeliveredReceiptAfterVisitorWire(slimData); } catch (eTick) { /* ignore */ }
        }
      }
      noteSlow('publish', Date.now() - tPub);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        build: REALTIME_BUILD,
        pid: process.pid,
        delivered: delivered,
        visitorDelivered: visitorDelivered,
        visitorSockets: visitorSockets.size,
        visitorSse: visitorSse.size,
        visitorPending: visitorPending.size,
        channels: channels.length,
        visitorTargets: typeof visitorTargets !== 'undefined' ? visitorTargets.slice(0, 8) : [],
        publishCid: parseInt(slimData.conversation_id, 10) || 0,
      }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Bad JSON' }));
    }
    return;
  }

  // Visitor SSE — reliable agent→visitor delivery (avoids WS ghost sockets).
  // Browser: new EventSource(wssHost.replace('wss','https') + '/sse?token=...')
  if (req.method === 'GET' && (urlPath === '/sse' || urlPath === '/sse/')) {
    const q = String(req.url || '').split('?')[1] || '';
    const params = new URLSearchParams(q);
    const claims = verifyToken(String(params.get('token') || ''));
    if (!claims || String(claims.role || '') !== 'visitor') {
      res.writeHead(401, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    const uid = String(claims.visitor_uid || '');
    if (!uid) {
      res.writeHead(400, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify({ ok: false, error: 'No visitor_uid' }));
      return;
    }
    // Do NOT set Connection — forbidden on HTTP/2 and causes
    // net::ERR_HTTP2_PROTOCOL_ERROR in Chrome EventSource.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Access-Control-Allow-Origin': '*',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    res.write('event: hello\ndata: ' + JSON.stringify({
      ok: true,
      uid: uid,
      build: REALTIME_BUILD,
      conversation_id: parseInt(claims.conversation_id, 10) || 0,
    }) + '\n\n');
    registerVisitorSse(uid, res);
    // Replay recent message.new for this visitor / conv
    const convId = parseInt(claims.conversation_id, 10) || 0;
    const replayKeys = ['visitor:' + uid];
    if (convId > 0) replayKeys.push('conv:' + convId);
    replayKeys.forEach(function (key) {
      const list = recentMessageNew.get(key) || [];
      const now = Date.now();
      list.forEach(function (item) {
        if (!item || (now - (item.ts || 0)) > RECENT_TTL_MS) return;
        try {
          const parsed = JSON.parse(item.raw);
          if (parsed && parsed.event && parsed.data) {
            res.write('event: ' + parsed.event + '\ndata: ' + JSON.stringify(parsed.data) + '\n\n');
          }
        } catch (eR) { /* ignore */ }
      });
    });
    const keepAlive = setInterval(function () {
      try { res.write(': ping\n\n'); } catch (eP) {
        clearInterval(keepAlive);
      }
    }, 15000);
    req.on('close', function () {
      clearInterval(keepAlive);
    });
    return;
  }

  if (req.method === 'OPTIONS' && (urlPath === '/sse' || urlPath === '/sse/')) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }

/* realtime/server/modules/07-server.js — part 7 of server.js */
  if ((req.method === 'GET' || req.method === 'HEAD') && urlPath === '/health') {
    const brief = /[?&]brief=1(?:&|$)/.test(String(req.url || ''));
    const channels = [];
    channelSubs.forEach(function (set, name) {
      if (brief) { channels.push(null); return; }
      let live = 0;
      set.forEach(function (client) {
        if (client.readyState === 1) live += 1;
      });
      channels.push({ channel: name, subscribers: set.size, live: live });
    });
    const roles = { visitor: 0, agent: 0, unauthed: 0, other: 0, suspect: 0 };
    allSockets.forEach(function (client) {
      if ((client._lcMissedPongs || 0) >= 1) roles.suspect += 1;
      if (!client._lcAuthed) { roles.unauthed += 1; return; }
      const r = String((client._lcClaims && client._lcClaims.role) || '');
      if (r === 'visitor' || r === 'agent') roles[r] += 1;
      else roles.other += 1;
    });
    const body = JSON.stringify({
      ok: true,
      build: REALTIME_BUILD,
      epoch: RT_EPOCH,
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - rtStats.bootAt) / 1000),
      process: (function () {
        const mem = process.memoryUsage();
        const cpu = process.cpuUsage();
        return {
          rssMb: Math.round(mem.rss / 1048576 * 10) / 10,
          heapUsedMb: Math.round(mem.heapUsed / 1048576 * 10) / 10,
          cpuUserMs: Math.round(cpu.user / 1000),
          cpuSystemMs: Math.round(cpu.system / 1000),
        };
      })(),
      heartbeat: { intervalMs: HEARTBEAT_MS, maxMissed: HEARTBEAT_MAX_MISSED },
      sockets: { total: allSockets.size, roles: roles },
      zombieTerminated: rtStats.zombieTerminated,
      lastZombieAt: rtStats.lastZombieAt || null,
      socketGoneLeft: rtStats.socketGoneLeft,
      presenceDropped: rtStats.presenceDropped,
      presenceTracked: visitorPresenceByCid.size,
      socketErrors: rtStats.socketErrors || 0,
      slowMaxMs: rtStats.slowMax,
      ackLatencyMs: {
        samples: rtStats.ackSamples.length,
        p50: percentile(rtStats.ackSamples, 50),
        p95: percentile(rtStats.ackSamples, 95),
      },
      eventLoopLagMs: {
        p50: Math.round(loopDelay.percentile(50) / 1e5) / 10,
        p99: Math.round(loopDelay.percentile(99) / 1e5) / 10,
        max: Math.round(loopDelay.max / 1e5) / 10,
      },
      visitorSockets: visitorSockets.size,
      visitorSse: visitorSse.size,
      visitorPending: visitorPending.size,
      visitorUnacked: visitorUnacked.size,
      visits: visitsHealth(),
      channels: channels.length,
      lastMessageNew: lastMessageNew,
      detail: brief ? undefined : channels,
    });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
    return;
  }

  res.writeHead(404);
  res.end();
};

/** Round-robin slot so periodic sweeps touch 1/SWEEP_SLICES of sockets per tick. */
let socketSlotSeq = 0;

function wireWebSocket(server) {
  // Client frames are small JSON (largest: 2000-char visitor message). The ws
  // default (100 MiB) lets one socket exhaust memory.
  const wss = new WebSocketServer({ server, maxPayload: envInt('LC_WS_MAX_PAYLOAD', 256 * 1024) });

  wss.on('connection', function (ws, req) {
    ws._lcAuthed = false;
    ws._lcUa = String((req && req.headers && req.headers['user-agent']) || '').slice(0, 400);
    ws._lcIp = visitorIpFromRequest(req);
    ws._lcVisitIp = visitsIpFromRequest(req);
    ws._lcMissedPongs = 0;
    ws._lcSlot = (socketSlotSeq++) % SWEEP_SLICES;
    allSockets.add(ws);

    // Unhandled 'error' on a socket would crash the whole process. ws closes the
    // connection itself (with the right close code), so only count it here.
    ws.on('error', function () {
      rtStats.socketErrors = (rtStats.socketErrors || 0) + 1;
    });

    ws.on('pong', function () {
      ws._lcMissedPongs = 0;
      const claims = ws._lcClaims || {};
      if (ws._lcAuthed && String(claims.role || '') === 'visitor') {
        touchVisitorSocket(ws);
        const uid = String(claims.visitor_uid || '');
        if (uid && visitorPending.has(uid)) flushVisitorPending(uid);
      }
    });

    ws.on('message', function (raw) {
      ws._lcMissedPongs = 0;
      let msg;
      try { msg = JSON.parse(String(raw)); } catch (e) { return; }
      if (!msg || !msg.type) return;

      if (msg.type === 'ping') {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong' }));
        if (ws._lcAuthed && ws._lcClaims && String(ws._lcClaims.role || '') === 'visitor') {
          touchVisitorSocket(ws);
          // Re-register as tip + replay missed message.new (ghost delivery recovery)
          registerVisitorSocket(ws);
          refreshVisitorSocket(ws);
        } else if (ws._lcAuthed && ws._lcClaims && String(ws._lcClaims.role || '') === 'agent') {
          forwardAgentPresenceTouch(ws._lcClaims);
        }
        return;
      }

      if (msg.type === 'pong') {
        if (ws._lcAuthed && ws._lcClaims && String(ws._lcClaims.role || '') === 'visitor') {
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          refreshVisitorSocket(ws);
        } else if (ws._lcAuthed && ws._lcClaims && String(ws._lcClaims.role || '') === 'agent') {
          forwardAgentPresenceTouch(ws._lcClaims);
        }
        return;
      }

      if (msg.type === 'auth') {
        const claims = verifyToken(String(msg.token || ''));
        if (!claims) {
          ws.send(JSON.stringify({ type: 'auth.error', error: 'Invalid token' }));
          ws.close();
          return;
        }
        ws._lcAuthed = true;
        ws._lcClaims = claims;
        indexVisitorSocket(ws);
        touchVisitorSocket(ws);
        registerVisitorSocket(ws);
        if (String(claims.role || '') === 'agent') {
          forwardAgentPresenceTouch(claims);
        } else if (String(claims.role || '') === 'visitor') {
          visitsOnVisitorAuth(claims);
          noteVisitorSocketBack(claims);
        }
        const channels = Array.isArray(claims.channels) ? claims.channels : [];
        channels.forEach(function (ch) { subscribe(ws, String(ch)); });
        ws.send(JSON.stringify({ type: 'auth.ok', channels: Array.from(ws._lcChannels || []), epoch: RT_EPOCH }));
        // Replay recent chat frames for rooms in this token (covers publish-before-join).
        // Agents get agent:/staff:conv: replay too — no HTTP poll catch-up.
        channels.forEach(function (ch) {
          const name = String(ch || '');
          if (/^(conv|visitor|staff:conv|agent):/.test(name)) {
            replayMessageNew(ws, name);
            replayVisitorPresence(ws, name);
          } else if (/^brand:\d+:inbox$/.test(name)) {
            // Supervisor login — catch up Active before they open a chat.
            replayVisitorPresence(ws, name);
          }
        });
        flushVisitorPending(String(claims.visitor_uid || ''));
        if (String(claims.role || '') === 'visitor') resendVisitorUnacked(ws);
        return;
      }

      if (!ws._lcAuthed) {
        ws.close();
        return;
      }

      // Any authenticated visitor traffic flushes queued agent messages
      if (ws._lcClaims && String(ws._lcClaims.role || '') === 'visitor') {
        touchVisitorSocket(ws);
        flushVisitorPending(String(ws._lcClaims.visitor_uid || ''));
      }

      // Dynamic channel join (open chat → conv:ID / staff:conv:ID)
      if (msg.type === 'subscribe') {
        const ch = String(msg.channel || '');
        if (!/^(conv|agent|brand|visitor|staff):/.test(ch)) return;
        const claims = ws._lcClaims || {};
        // staff:* carries internal notes and staff-only frames.
        if (String(claims.role || '') === 'visitor' && /^staff:/.test(ch)) return;
        const allowed = Array.isArray(claims.channels)
          ? claims.channels.map(function (c) { return String(c); })
          : [];
        // conv/staff are joined when a chat is opened. Brand and agent rooms stay inside the login token.
        if (!/^(conv|staff):/.test(ch) && allowed.indexOf(ch) === -1) return;
        const already = !!(ws._lcChannels && ws._lcChannels.has(ch));
        subscribe(ws, ch);
        // Repeat subscribe (admin 1s heartbeat, visitor catch-up) must not
        // replay history. That backlog was delaying typing frames.
        if (already) return;
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ type: 'subscribed', channel: ch }));
          if (/^(conv|visitor|staff:conv|agent):/.test(ch)) {
            replayMessageNew(ws, ch);
            // Supervisor/agent open chat late — catch up live Active (DB often stale).
            replayVisitorPresence(ws, ch);
            nudgeVisitorPresenceRefresh(ch);
          } else if (/^brand:\d+:inbox$/.test(ch)) {
            replayVisitorPresence(ws, ch);
          }
        }
        return;
      }

      if (msg.type === 'unsubscribe') {
        const ch = String(msg.channel || '');
        if (ch && ws._lcChannels && ws._lcChannels.has(ch)) {
          const set = channelSubs.get(ch);
          if (set) {
            set.delete(ws);
            if (!set.size) channelSubs.delete(ch);
          }
          ws._lcChannels.delete(ch);
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'unsubscribed', channel: ch }));
          }
        }
        return;
      }

      // Authenticated client → server events (visitor + agent)
      if (msg.type === 'client_event') {
        const claims = ws._lcClaims || {};
        const event = String(msg.event || '');
        const role = String(claims.role || '');

        // Agent typing → visitor + staff rooms (no HTTP typing.php)
        if (role === 'agent' && event === 'agent.typing') {
          const data = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          let cid = parseInt(data.conversation_id, 10) || 0;
          if (cid < 1) return;
          const agentId = parseInt(claims.agent_id, 10) || 0;
          const convCh = 'conv:' + cid;
          const staffCh = 'staff:conv:' + cid;
          const channels = [convCh, staffCh];
          if (agentId > 0) channels.push('agent:' + agentId);
          const typingOn = !(data.typing === false || data.typing === 0 || data.typing === '0' || data.typing === 'false');
          publishMany(channels, 'typing', {
            conversation_id: cid,
            role: 'agent',
            typing: typingOn,
            name: String(data.name || claims.name || ''),
          });
          return;
        }

/* realtime/server/modules/08-server.js — part 8 of server.js */
        // Agent has the thread open — visitor ticks go to Read without an HTTP poll.
        if (role === 'agent' && event === 'agent.receipt_ack') {
          const data = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          let cid = parseInt(data.conversation_id, 10) || 0;
          const mid = parseInt(data.message_id || data.up_to, 10) || 0;
          if (cid < 1 || mid < 1) return;
          const visitorUid = String(data.visitor_uid || '');
          const receipts = [{
            id: mid,
            delivery_status: 'read',
            is_read: true,
            is_delivered: true,
          }];
          const payload = {
            conversation_id: cid,
            for: 'visitor',
            up_to: mid,
            visitor_uid: visitorUid,
            receipts: receipts,
          };
          const channels = ['conv:' + cid];
          if (visitorUid) channels.push('visitor:' + visitorUid);
          publishMany(channels, 'message.receipts', payload);
          return;
        }

        if (role !== 'visitor') return;

        if (event === 'visit.event') {
          visitsAccept(ws, claims, (msg.data && typeof msg.data === 'object') ? msg.data : {});
          return;
        }

        // Visitor text rides the socket. PHP is only the save behind Node.
        if (event === 'visitor.message') {
          const sendData = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          forwardVisitorMessage(ws, claims, sendData);
          return;
        }

        // Echo proves browser can RECEIVE frames on this socket (no PHP hop)
        if (event === 'visitor.ws_probe') {
          if (ws.readyState === 1) {
            try {
              ws.send(JSON.stringify({
                type: 'event',
                event: 'ws.probe',
                data: {
                  ok: true,
                  ts: Date.now(),
                  channels: Array.from(ws._lcChannels || []),
                  pid: process.pid,
                },
              }));
            } catch (eProbe) { /* ignore */ }
          }
          return;
        }

        // Browser painted message.new — stop retransmit storm for this id
        if (event === 'message.ack') {
          const ackData = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          const mid = parseInt(ackData.message_id, 10) || 0;
          const uidAck = String(claims.visitor_uid || '');
          if (uidAck && mid > 0) clearVisitorMsgAck(uidAck, mid);
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          // Paint ack can also carry viewing → PHP delivered/read + staff ticks
          if (ackData.viewing !== undefined || ackData.conversation_id) {
            forwardVisitorReceiptAck(claims, ackData);
          }
          return;
        }

        // Explicit receipt ack (WS-only path — no HTTP visitor-ack from widget)
        if (event === 'visitor.receipt_ack') {
          const ackData = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          forwardVisitorReceiptAck(claims, ackData);
          return;
        }

        // Visitor typing over WS — no HTTP typing.php / CORS dependency
        if (event === 'visitor.typing') {
          const data = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          const claimCid = parseInt(claims.conversation_id, 10) || 0;
          let cid = parseInt(data.conversation_id, 10) || 0;
          if (cid < 1) cid = claimCid;
          if (cid < 1) return;
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          const convCh = 'conv:' + cid;
          const staffCh = 'staff:conv:' + cid;
          const brandId = parseInt(claims.brand_id, 10) || parseInt(data.brand_id, 10) || 0;
          const agentId = parseInt(claims.agent_id, 10) || parseInt(data.agent_id, 10) || 0;
          if (!(ws._lcChannels && ws._lcChannels.has(convCh))) {
            subscribe(ws, convCh);
          }
          const channels = [convCh, staffCh];
          if (brandId > 0) channels.push('brand:' + brandId + ':inbox');
          if (agentId > 0) channels.push('agent:' + agentId);
          const draft = String(data.draft || data.preview || '').slice(0, 160);
          const cleared = data.cleared === true || data.cleared === 1 || data.cleared === '1';
          const typingOn = !cleared && !(data.typing === false || data.typing === 0 || data.typing === '0' || data.typing === 'false');
          const typingPayload = {
            conversation_id: cid,
            role: 'visitor',
            typing: typingOn,
          };
          if (cleared) typingPayload.cleared = 1;
          if (typingOn && draft) typingPayload.preview = draft;
          const tName = String(data.name || '').slice(0, 80);
          if (tName) typingPayload.name = tName;
          publishMany(channels, 'typing', typingPayload);
          return;
        }

        if (event !== 'visitor.presence') return;
        const claimCid = parseInt(claims.conversation_id, 10) || 0;
        const data = (msg.data && typeof msg.data === 'object') ? msg.data : {};
        let cid = parseInt(data.conversation_id, 10) || 0;
        if (cid > 0) noteVisitorCid(claims.visitor_uid, cid, ws);
        if (cid < 1) cid = visitorSocketCid(ws) || claimCid;
        if (cid < 1) return;
        const convCh = 'conv:' + cid;
        const staffCh = 'staff:conv:' + cid;
        const brandId = parseInt(claims.brand_id, 10) || parseInt(data.brand_id, 10) || 0;
        const agentId = parseInt(claims.agent_id, 10) || parseInt(data.agent_id, 10) || 0;
        const needsConvSub = !(ws._lcChannels && ws._lcChannels.has(convCh));
        if (needsConvSub) {
          subscribe(ws, convCh);
        }
        // Slim + fan out presence FIRST — never block desk ticks behind message replay.
        const presence = slimPresenceFields(data.visitor_presence || data) || {};
        const statusNow = String((presence && presence.status) || '').toLowerCase();
        noteVisitorClock(claims.visitor_uid, presence.presence_ts);
        if (statusNow) {
          ws._lcLastPresenceStatus = statusNow;
          ws._lcLastPresencePayload = { conversation_id: cid, visitor_presence: presence };
        }
        cancelVisitorSocketGoneLeft(String(claims.visitor_uid || ''));
        // Staff rooms only (conv kept for agents still joined there; visitors skipped in publishMany).
        const channels = [staffCh, convCh];
        if (agentId > 0) channels.push('agent:' + agentId);
        if (brandId > 0) channels.push('brand:' + brandId + ':inbox');
        publishMany(channels, 'visitor.presence', {
          conversation_id: cid,
          visitor_presence: presence,
        });
        schedulePresencePersist(claims.visitor_uid, cid, presence);
        if (needsConvSub && ws.readyState === 1) {
          try {
            ws.send(JSON.stringify({ type: 'subscribed', channel: convCh }));
          } catch (eSubAck) { /* ignore */ }
          // Defer history replay so presence/typing stay first on the wire.
          setImmediate(function () {
            try { replayMessageNew(ws, convCh); } catch (eRep) { /* ignore */ }
          });
        }
        return;
      }
    });

    ws.on('close', function () {
      const t0 = Date.now();
      // Snapshot before unsubscribe clears claims from tip maps.
      try { scheduleVisitorSocketGoneLeft(ws); } catch (eLeft) { /* ignore */ }
      allSockets.delete(ws);
      unindexVisitorSocket(ws);
      try { visitsOnSocketClose(ws); } catch (eVisit) { /* ignore */ }
      unsubscribeAll(ws);
      noteSlow('socketClose', Date.now() - t0);
    });
  });

  return wss;
}

// Server-side ping keeps the proxy from closing an idle socket when a
// background tab stops sending its own pings.
// Also replay recent message.new to visitors — same path that makes
// `pm2 restart` suddenly show missed bubbles (auth/subscribe replay).
// Both periodic loops touch every socket. Doing all of them in one tick blocked
// the event loop for hundreds of ms at 2k sockets, so each tick handles one slice.
const SWEEP_SLICES = 10;
let appPingTick = 0;
const APP_PING_JSON = JSON.stringify({ type: 'ping' });
setInterval(function () {
  const t0 = Date.now();
  const slice = appPingTick++ % SWEEP_SLICES;
  allSockets.forEach(function (ws) {
    if ((ws._lcSlot || 0) !== slice) return;
    if (!ws._lcAuthed || ws.readyState !== 1) return;
    try { ws.send(APP_PING_JSON); } catch (e) { /* ignore */ }
    if (String((ws._lcClaims && ws._lcClaims.role) || '') === 'visitor') {
      try { refreshVisitorSocket(ws); } catch (eRef) { /* ignore */ }
    }
  });
  if (slice === 0) {
    visitorPending.forEach(function (_list, uid) {
      flushVisitorPending(uid);
    });
  }
  noteSlow('appPingLoop', Date.now() - t0);
}, Math.round(8000 / SWEEP_SLICES));

// RFC 6455 heartbeat: a peer that cannot answer pings (killed tab, lost network,
// sleeping laptop) is terminated so close → socket-gone Left actually runs.
let heartbeatTick = 0;
setInterval(function () {
  const t0 = Date.now();
  const slice = heartbeatTick++ % SWEEP_SLICES;
  allSockets.forEach(function (ws) {
    if ((ws._lcSlot || 0) !== slice) return;
    if (ws.readyState !== 1) return;
    if ((ws._lcMissedPongs || 0) >= HEARTBEAT_MAX_MISSED) {
      rtStats.zombieTerminated += 1;
      rtStats.lastZombieAt = Date.now();
      try { ws.terminate(); } catch (eT) { /* ignore */ }
      return;
    }
    ws._lcMissedPongs = (ws._lcMissedPongs || 0) + 1;
    try { ws.ping(); } catch (eP) {
      try { ws.terminate(); } catch (eT2) { /* ignore */ }
    }
  });
  // Drop conversation hints for visitors with no socket and no pending Left.
  if (slice === 0 && visitorLatestCid.size > 0) {
    visitorLatestCid.forEach(function (_cid, uid) {
      if (!visitorSocketsByUid.has(uid) && !visitorSocketGoneLeftTimers.has(uid)) visitorLatestCid.delete(uid);
    });
  }
  if (slice === 0 && visitorClock.size > 0) {
    visitorClock.forEach(function (_c, uid) {
      if (!visitorSocketsByUid.has(uid) && !visitorSocketGoneLeftTimers.has(uid)) visitorClock.delete(uid);
    });
  }
  noteSlow('heartbeatSweep', Date.now() - t0);
}, Math.max(10, Math.round(HEARTBEAT_MS / SWEEP_SLICES)));

// /health lag and slow-path maxima cover the last minute, not the whole uptime.
setInterval(function () {
  loopDelay.reset();
  rtStats.slowMax = {};
  prunePresenceStore();
  pruneVisitorUnacked();
  // A Left older than a day is a new visit anyway; the page view handles it.
  visitorGoneMarked.forEach(function (mark, uid) {
    if (Date.now() - mark.at > 86400000) visitorGoneMarked.delete(uid);
  });
}, 60000);

const httpServer = http.createServer(requestHandler);
wireWebSocket(httpServer);
httpServer.listen(PORT, HOST, function () {
  console.log('[livechat-realtime] HTTP listening on ' + HOST + ':' + PORT);
});

if (SSL_CERT && SSL_KEY && fs.existsSync(SSL_CERT) && fs.existsSync(SSL_KEY)) {
  const httpsServer = https.createServer({
    cert: fs.readFileSync(SSL_CERT),
    key: fs.readFileSync(SSL_KEY),
  }, requestHandler);
  wireWebSocket(httpsServer);
  httpsServer.listen(SSL_PORT, SSL_HOST, function () {
    console.log('[livechat-realtime] HTTPS/WSS listening on ' + SSL_HOST + ':' + SSL_PORT);
  });
} else if (SSL_CERT || SSL_KEY) {
  console.warn('[livechat-realtime] SSL_CERT/SSL_KEY set but file missing — WSS disabled');
}

