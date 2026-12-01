'use strict';

/**
 * Visit events: browser → socket → local log → ack → signed batch upload.
 * A fake PHP ingest stands in for api/visit-ingest.php (dedupes by id like the real one).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { sleep, waitFor, startServer, closeAll } = require('./helpers');

const walDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-visits-wal-'));
const ingest = { up: true, events: new Map(), posts: [], badSig: 0 };
let ingestServer;
let ingestUrl;
let srv;
const clients = [];

function timings() {
  return {
    LC_VISITS_INGEST_URL: ingestUrl,
    LC_VISITS_WAL_DIR: walDir,
    LC_VISITS_FLUSH_MS: '50',
    LC_VISITS_UPLOAD_MS: '100',
    LC_VISITS_ALIVE_MS: '300',
    LC_VISITS_END_GRACE_MS: '400',
    LC_VISITS_SEGMENT_MS: '200',
  };
}

before(async function () {
  ingestServer = http.createServer(function (req, res) {
    let raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
      const want = crypto.createHmac('sha256', srv.secret).update(raw).digest('hex');
      if (req.headers['x-lc-signature'] !== want) {
        ingest.badSig += 1;
        res.writeHead(401);
        res.end('{"success":false}');
        return;
      }
      if (!ingest.up) {
        res.writeHead(500);
        res.end('{"success":false}');
        return;
      }
      const body = JSON.parse(raw);
      ingest.posts.push(body);
      const accepted = [];
      (body.events || []).forEach(function (e) {
        if (!ingest.events.has(e.id)) ingest.events.set(e.id, e);
        accepted.push(e.id);
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, accepted: accepted, rejected: [] }));
    });
  });
  await new Promise(function (r) { ingestServer.listen(0, '127.0.0.1', r); });
  ingestUrl = 'http://127.0.0.1:' + ingestServer.address().port + '/api/visit-ingest.php';
  srv = await startServer(timings());
});

after(async function () {
  closeAll(clients);
  if (srv) await srv.stop();
  await new Promise(function (r) { ingestServer.close(r); });
  fs.rmSync(walDir, { recursive: true, force: true });
});

async function visitor(brandId) {
  const claims = srv.visitorClaims(0, brandId);
  const c = await srv.connect(claims);
  clients.push(c);
  return c;
}

function sendEvents(c, events) {
  c.ws.send(JSON.stringify({
    type: 'client_event',
    event: 'visit.event',
    data: { sent_at: Date.now(), events: events },
  }));
}

function ackedIds(c) {
  const ids = new Set();
  c.frames.forEach(function (f) {
    if (f.type === 'event' && f.event === 'visit.ack') f.data.ids.forEach(function (id) { ids.add(id); });
  });
  return ids;
}

function evId() {
  return 'e' + crypto.randomBytes(8).toString('hex');
}

function segments() {
  return fs.readdirSync(walDir).filter(function (f) { return /^seg-/.test(f); });
}

test('page views are acked after logging and uploaded signed, with identity from the token', async function () {
  const c = await visitor(7);
  const view = evId();
  const leave = evId();
  sendEvents(c, [
    { id: view, type: 'page_view', at: Date.now(), url: 'https://shop.test/a', title: 'A', visitor_uid: 'forged', brand_id: 99 },
    { id: leave, type: 'page_leave', at: Date.now(), page_event_id: view, duration: 12 },
  ]);
  await waitFor(function () { return ackedIds(c).has(view) && ackedIds(c).has(leave); }, 3000, 'ack');
  await waitFor(function () { return ingest.events.has(view) && ingest.events.has(leave); }, 3000, 'upload');
  const e = ingest.events.get(view);
  assert.equal(e.visitor_uid, c.claims.visitor_uid);
  assert.equal(e.brand_id, 7);
  assert.equal(e.ip, '127.0.0.1');
  assert.equal(e.url, 'https://shop.test/a');
  assert.equal(ingest.events.get(leave).page_event_id, view);
  assert.equal(ingest.badSig, 0);
});

test('events that cannot be stored are not acked (browser keeps them for the HTTP fallback)', async function () {
  const c = await visitor(0);
  const id = evId();
  sendEvents(c, [{ id: id, type: 'page_view', at: Date.now(), url: 'https://shop.test/x' }]);
  const c2 = await visitor(7);
  const bad = evId();
  sendEvents(c2, [{ id: bad, type: 'bogus' }, { id: '', type: 'page_view' }]);
  await sleep(500);
  assert.equal(ackedIds(c).has(id), false);
  assert.equal(ackedIds(c2).has(bad), false);
  assert.equal(ingest.events.has(id), false);
});

test('PHP down + Node restart: logged events survive and upload once PHP is back', async function () {
  const c = await visitor(7);
  ingest.up = false;
  const ids = [evId(), evId(), evId()];
  sendEvents(c, ids.map(function (id, i) {
    return { id: id, type: 'page_view', at: Date.now() - i, url: 'https://shop.test/p' + i };
  }));
  await waitFor(function () { return ids.every(function (id) { return ackedIds(c).has(id); }); }, 3000, 'ack while PHP down');
  await sleep(300);
  ids.forEach(function (id) { assert.equal(ingest.events.has(id), false); });
  assert.ok(segments().length >= 1, 'log segment on disk');

  const port = srv.port;
  const secret = srv.secret;
  await srv.stop();
  await waitFor(function () { return srv.exited; }, 3000, 'old server exit');
  ingest.up = true;
  srv = await startServer(timings(), { port: port, secret: secret });
  await waitFor(function () { return ids.every(function (id) { return ingest.events.has(id); }); }, 5000, 'replayed upload');
  await waitFor(function () { return segments().length === 0; }, 3000, 'segments removed after upload');
});

test('visit_end after the last socket stays gone; a quick reconnect cancels it', async function () {
  const claims = srv.visitorClaims(0, 7);
  const first = await srv.connect(claims);
  first.ws.terminate();
  await sleep(100);
  const again = await srv.connect(claims);
  clients.push(again);
  await sleep(700);
  const ends = function () {
    return Array.from(ingest.events.values()).filter(function (e) {
      return e.type === 'visit_end' && e.visitor_uid === claims.visitor_uid;
    });
  };
  assert.equal(ends().length, 0, 'reconnect inside grace keeps the visit open');

  again.ws.terminate();
  await waitFor(function () { return ends().length === 1; }, 3000, 'visit_end');
  assert.equal(ends()[0].brand_id, 7);
  assert.equal(ends()[0].reason, 'socket_gone');
});

function fakeStorage(map) {
  return {
    get length() { return map.size; },
    key: function (i) { return Array.from(map.keys())[i] || null; },
    getItem: function (k) { return map.has(k) ? map.get(k) : null; },
    setItem: function (k, v) { map.set(k, String(v)); },
    removeItem: function (k) { map.delete(k); },
  };
}

/** Real widget outbox code; `client` mimics lc-realtime on a real socket. */
function loadOutbox(opts) {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'widget', 'src', 'presence', 'visits-outbox.js'), 'utf8');
  const ctx = {
    window: { crypto: crypto.webcrypto, addEventListener: function () {} },
    navigator: {},
    localStorage: fakeStorage(opts.storage),
    brandKey: 'bk',
    siteUrl: 'https://lc.test',
    visitorUid: opts.uid,
    realtimeClient: opts.client || null,
    presenceClient: null,
    fetch: opts.fetch || function () { return new Promise(function () {}); },
    Blob: Blob,
    setInterval: setInterval,
    clearInterval: clearInterval,
  };
  require('vm').createContext(ctx);
  require('vm').runInContext(src + ';this.api = { queue: queueVisitEvent, flush: flushVisitOutbox, '
    + 'stop: function () { clearInterval(visitOutboxTimer); } };', ctx);
  return ctx;
}

function socketClient(c) {
  const handlers = {};
  c.ws.on('message', function (raw) {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'event') (handlers[msg.event] || []).forEach(function (fn) { fn(msg.data); });
  });
  return {
    on: function (name, fn) { (handlers[name] = handlers[name] || []).push(fn); },
    isConnected: function () { return c.ws.readyState === 1; },
    publishClientEvent: function (event, data) {
      c.ws.send(JSON.stringify({ type: 'client_event', event: event, data: data }));
      return true;
    },
  };
}

test('widget outbox: page view leaves storage only after the server acks it', async function () {
  const c = await visitor(7);
  const storage = new Map();
  const ctx = loadOutbox({ storage: storage, uid: c.claims.visitor_uid, client: socketClient(c) });
  try {
    const view = ctx.api.queue('page_view', { url: 'https://shop.test/home', title: 'Home' });
    const leave = ctx.api.queue('page_leave', { page_event_id: view, duration: 5 });
    assert.ok(storage.size >= 1);
    await waitFor(function () { return storage.size === 0; }, 3000, 'outbox emptied by ack');
    await waitFor(function () { return ingest.events.has(view) && ingest.events.has(leave); }, 3000, 'uploaded');
    assert.equal(ingest.events.get(view).visitor_uid, c.claims.visitor_uid);
    assert.equal(ingest.events.get(leave).duration, 5);
  } finally {
    ctx.api.stop();
  }
});

test('widget outbox: no socket keeps events stored; next page with a socket delivers them', async function () {
  const c = await visitor(7);
  const storage = new Map();
  const offline = loadOutbox({ storage: storage, uid: c.claims.visitor_uid });
  const id = offline.api.queue('page_view', { url: 'https://shop.test/offline' });
  offline.api.stop();
  await sleep(200);
  assert.equal(storage.size, 1, 'kept while unacked');

  const next = loadOutbox({ storage: storage, uid: c.claims.visitor_uid, client: socketClient(c) });
  try {
    next.api.flush();
    await waitFor(function () { return storage.size === 0 && ingest.events.has(id); }, 3000, 'delivered by next page');
  } finally {
    next.api.stop();
  }
});

test('widget outbox: old events of a previous uid go over HTTP and are removed on success', async function () {
  const storage = new Map();
  const posts = [];
  const old = { id: 'oldev1', type: 'page_view', at: Date.now() - 60000, q: Date.now() - 60000, uid: 'old-uid', url: 'https://shop.test/o' };
  storage.set('lc_vo_bk_oldev1', JSON.stringify(old));
  const ctx = loadOutbox({
    storage: storage,
    uid: 'new-uid',
    fetch: function (url, init) {
      posts.push({ url: url, body: JSON.parse(init.body), headers: init.headers });
      return Promise.resolve({ json: function () { return Promise.resolve({ success: true, accepted: ['oldev1'], rejected: [] }); } });
    },
  });
  try {
    ctx.api.flush();
    await waitFor(function () { return storage.size === 0; }, 2000, 'removed after HTTP accept');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, 'https://lc.test/api/visit-events.php');
    assert.equal(posts[0].body.visitor_uid, 'old-uid');
    assert.equal(posts[0].body.brand_key, 'bk');
    assert.equal(posts[0].headers['Content-Type'], 'text/plain');
  } finally {
    ctx.api.stop();
  }
});

test('alive report lists connected visitors per brand and asks for a sweep', async function () {
  const c = await visitor(9);
  await waitFor(function () {
    return ingest.posts.some(function (p) {
      return p.sweep === true && p.alive && Array.isArray(p.alive['9']) && p.alive['9'].indexOf(c.claims.visitor_uid) !== -1;
    });
  }, 3000, 'alive report');
  const health = await srv.http('GET', '/health?brief=1');
  assert.equal(health.visits.enabled, true);
  assert.equal(health.visits.walOk, true);
});
