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
/** Also keeps Traffic's last_seen fresh — must stay well under its 120 s online window. */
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
