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
