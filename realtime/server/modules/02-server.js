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
