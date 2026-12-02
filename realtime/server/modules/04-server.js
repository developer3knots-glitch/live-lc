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
