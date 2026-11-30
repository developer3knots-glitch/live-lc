'use strict';

/**
 * Hard cases: hostile frames, storms, mass zombies, bursts, ordering, late joiners.
 *   cd realtime/server && npm test
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { sleep, waitFor, startServer, presenceFrames, closeAll, WebSocket } = require('./helpers');

const HEARTBEAT_MS = 250;
const MAX_MISSED = 2;
const LEFT_MS = 300;
const LEFT_SOFT_MS = 600;

let srv;
let cidSeq = 20000;

before(async function () {
  srv = await startServer({
    LC_HEARTBEAT_MS: String(HEARTBEAT_MS),
    LC_HEARTBEAT_MAX_MISSED: String(MAX_MISSED),
    LC_SOCKET_GONE_LEFT_MS: String(LEFT_MS),
    LC_SOCKET_GONE_LEFT_SOFT_MS: String(LEFT_SOFT_MS),
  });
});

after(async function () {
  if (srv) await srv.stop();
});

async function assertServerAlive() {
  assert.equal(srv.exited, null, 'server process must not exit:\n' + srv.log);
  const h = await srv.http('GET', '/health?brief=1');
  assert.equal(h.ok, true);
  return h;
}

/** Simulate a half-open pipe: stop reading the socket, so pings are never answered. */
function goHalfOpen(client) {
  try { client.ws._socket.pause(); } catch (e) { /* ignore */ }
}

test('malformed WebSocket frame (reserved opcode) does not crash the server', async function () {
  const cid = ++cidSeq;
  const healthy = await srv.connect(srv.visitorClaims(cid));
  const bad = await srv.connect(srv.visitorClaims(++cidSeq));
  // FIN + opcode 0x3 (reserved), masked, zero length, 4-byte mask.
  bad.ws._socket.write(Buffer.from([0x83, 0x80, 0, 0, 0, 0]));
  await waitFor(function () { return bad.closedAt > 0; }, 2000, 'bad socket closed');
  await sleep(200);
  const h = await assertServerAlive();
  assert.ok(h.socketErrors >= 1);
  assert.equal(healthy.ws.readyState, WebSocket.OPEN, 'other clients unaffected');
  closeAll([healthy]);
});

test('oversized frame is rejected (1009) without hurting other clients', async function () {
  const healthy = await srv.connect(srv.visitorClaims(++cidSeq));
  const big = await srv.connect(srv.visitorClaims(++cidSeq));
  big.ws.send('x'.repeat(400 * 1024));
  await waitFor(function () { return big.closedAt > 0; }, 3000, 'big socket closed');
  assert.equal(big.closeCode, 1009);
  await assertServerAlive();
  assert.equal(healthy.ws.readyState, WebSocket.OPEN);
  closeAll([healthy]);
});

test('garbage text, bad JSON and unknown events are ignored safely', async function () {
  const cid = ++cidSeq;
  const v = await srv.connect(srv.visitorClaims(cid));
  ['not json', '{}', '[]', 'null', '{"type":"client_event"}', '{"type":"client_event","event":"x","data":"str"}',
    '{"type":"subscribe","channel":123}', '{"type":"client_event","event":"visitor.presence","data":{"conversation_id":"abc"}}',
  ].forEach(function (s) { v.ws.send(s); });
  await sleep(300);
  await assertServerAlive();
  assert.equal(v.ws.readyState, WebSocket.OPEN);
  closeAll([v]);
});

test('bad signature / expired token / unauthenticated events are refused', async function () {
  const good = srv.token({ role: 'visitor', visitor_uid: 'x', conversation_id: 1, channels: [] });
  const forged = good.slice(0, -2) + (good.slice(-2) === 'AA' ? 'BB' : 'AA');
  const expired = srv.token({ role: 'visitor', visitor_uid: 'x', exp: Math.floor(Date.now() / 1000) - 10, channels: [] });

  for (const tok of [forged, expired]) {
    const ws = new WebSocket('ws://127.0.0.1:' + srv.port);
    const got = [];
    await new Promise(function (resolve) {
      ws.on('open', function () { ws.send(JSON.stringify({ type: 'auth', token: tok })); });
      ws.on('message', function (raw) { got.push(JSON.parse(String(raw))); });
      ws.on('close', resolve);
      ws.on('error', resolve);
    });
    assert.ok(got.some(function (f) { return f.type === 'auth.error'; }));
  }

  const anon = new WebSocket('ws://127.0.0.1:' + srv.port);
  await new Promise(function (resolve) {
    anon.on('open', function () {
      anon.send(JSON.stringify({ type: 'client_event', event: 'visitor.presence', data: { conversation_id: 1 } }));
    });
    anon.on('close', resolve);
    anon.on('error', resolve);
  });
  await assertServerAlive();
});

test('visitor cannot join staff:* rooms (internal notes, staff frames)', async function () {
  const victimCid = ++cidSeq;
  const attacker = await srv.connect(srv.visitorClaims(++cidSeq));
  attacker.ws.send(JSON.stringify({ type: 'subscribe', channel: 'staff:conv:' + victimCid }));
  await sleep(200);
  await srv.http('POST', '/publish', {
    channels: ['staff:conv:' + victimCid],
    event: 'conversation.note',
    data: { conversation_id: victimCid, note: 'internal' },
  });
  await sleep(200);
  assert.equal(attacker.frames.filter(function (f) { return f.event === 'conversation.note'; }).length, 0);
  assert.equal(attacker.frames.filter(function (f) { return f.type === 'subscribed'; }).length, 0);
  closeAll([attacker]);
});

test('visitor cannot read another visitor\'s conv:* room', { todo: 'needs a trusted visitor→conversation map (next step)' }, async function () {
  const victimCid = ++cidSeq;
  const attacker = await srv.connect(srv.visitorClaims(++cidSeq));
  attacker.ws.send(JSON.stringify({ type: 'subscribe', channel: 'conv:' + victimCid }));
  await sleep(200);
  await srv.http('POST', '/publish', {
    channels: ['conv:' + victimCid],
    event: 'typing',
    data: { conversation_id: victimCid, role: 'agent', typing: true },
  });
  await sleep(200);
  assert.equal(attacker.frames.filter(function (f) { return f.event === 'typing'; }).length, 0);
  closeAll([attacker]);
});

test('presence flap storm: 300 changes arrive complete and in exact order', async function () {
  const cid = ++cidSeq;
  const agent = await srv.agentOn(cid);
  const v = await srv.connect(srv.visitorClaims(cid));
  const statuses = ['active', 'minimized', 'away'];
  const N = 300;
  const base = 1700000000000;
  for (let i = 0; i < N; i++) {
    srv.sendPresence(v, cid, statuses[i % 3], { presence_ts: base + i });
  }
  await waitFor(function () { return presenceFrames(agent, cid).length >= N; }, 5000, 'all presence frames');
  const got = presenceFrames(agent, cid).map(function (f) { return f.data.visitor_presence.presence_ts - base; });
  assert.equal(got.length, N, 'no drops, no duplicates');
  for (let i = 0; i < N; i++) assert.equal(got[i], i, 'order preserved at ' + i);
  const last = presenceFrames(agent, cid).pop().data.visitor_presence.status;
  assert.equal(last, statuses[(N - 1) % 3], 'final state matches last sent');
  closeAll([agent, v]);
});

test('mass half-open: 300 healthy + 30 dead pipes → exactly 30 Left, zero false Left', async function () {
  const brand = 77;
  const supervisor = await srv.connect({ role: 'agent', agent_id: 2, channels: ['brand:' + brand + ':inbox'] });
  const healthy = [];
  const dead = [];
  for (let i = 0; i < 330; i++) {
    const cid = ++cidSeq;
    const c = await srv.connect(srv.visitorClaims(cid, brand), { keepFrames: false });
    c.cid = cid;
    srv.sendPresence(c, cid, 'active');
    (i % 11 === 10 ? dead : healthy).push(c);
  }
  await sleep(300);
  dead.forEach(goHalfOpen);
  const budget = HEARTBEAT_MS * (MAX_MISSED + 2) + LEFT_MS + 1500;
  await sleep(budget);

  const leftCids = new Set(supervisor.frames
    .filter(function (f) {
      return f.event === 'visitor.presence' && f.data && f.data.visitor_presence && f.data.visitor_presence.status === 'left';
    })
    .map(function (f) { return parseInt(f.data.conversation_id, 10); }));
  const deadCids = new Set(dead.map(function (c) { return c.cid; }));
  assert.equal(dead.length, 30);
  dead.forEach(function (c) { assert.ok(leftCids.has(c.cid), 'Left for dead cid ' + c.cid); });
  healthy.forEach(function (c) { assert.ok(!leftCids.has(c.cid), 'false Left for healthy cid ' + c.cid); });
  assert.equal([...leftCids].filter(function (x) { return deadCids.has(x); }).length, 30);
  healthy.forEach(function (c) { assert.equal(c.ws.readyState, WebSocket.OPEN); });
  closeAll(healthy.concat(dead, [supervisor]));
  await sleep(LEFT_MS + 300);
});

test('reconnect storm: 300 visitors drop and return → Left only past grace, everyone ends Active', async function (t) {
  // Production grace (2.5s): a mass reconnect (pm2 restart, proxy blip) must not flash Left.
  const PROD_LEFT_MS = 2500;
  const storm = await startServer({
    LC_HEARTBEAT_MS: String(HEARTBEAT_MS),
    LC_SOCKET_GONE_LEFT_MS: String(PROD_LEFT_MS),
  });
  t.after(function () { return storm.stop(); });
  const brand = 78;
  const supervisor = await storm.connect({ role: 'agent', agent_id: 3, channels: ['brand:' + brand + ':inbox'] });
  const first = [];
  for (let i = 0; i < 300; i++) {
    const cid = ++cidSeq;
    const claims = storm.visitorClaims(cid, brand);
    const c = await storm.connect(claims, { keepFrames: false });
    c.cid = cid;
    storm.sendPresence(c, cid, 'active');
    first.push(c);
  }
  await sleep(200);
  const dropAt = Date.now();
  closeAll(first);
  const second = await Promise.all(first.map(function (c) {
    return storm.connect(c.claims, { keepFrames: false }).then(function (n) {
      c.gap = Date.now() - dropAt;
      storm.sendPresence(n, c.cid, 'active');
      return n;
    });
  }));
  await sleep(PROD_LEFT_MS + 800);

  const byCid = new Map();
  supervisor.frames.forEach(function (f) {
    if (f.event !== 'visitor.presence') return;
    const cid = parseInt(f.data.conversation_id, 10);
    if (!byCid.has(cid)) byCid.set(cid, []);
    byCid.get(cid).push(f.data.visitor_presence.status);
  });
  let fastReturns = 0;
  let falseLeft = 0;
  let lefts = 0;
  first.forEach(function (c) {
    const seq = byCid.get(c.cid) || [];
    assert.equal(seq[seq.length - 1], 'active', 'cid ' + c.cid + ' must end Active, got ' + seq.join('>'));
    const hadLeft = seq.indexOf('left') !== -1;
    if (hadLeft) lefts += 1;
    // Server must never call Left for a visitor that was back well inside grace.
    if (c.gap < PROD_LEFT_MS - 100) {
      fastReturns += 1;
      if (hadLeft) falseLeft += 1;
    }
  });
  const gaps = first.map(function (c) { return c.gap; }).sort(function (a, b) { return a - b; });
  t.diagnostic('reconnect gap ms p50=' + gaps[150] + ' max=' + gaps[299]
    + ' | returned inside grace=' + fastReturns + ' | Left published=' + lefts);
  assert.ok(fastReturns > 0, 'storm must actually return inside grace to prove anything');
  assert.equal(falseLeft, 0, 'no Left for visitors back inside grace');
  closeAll(second.concat([supervisor]));
});

test('message burst: 100 agent messages reach the visitor complete and in order', async function (t) {
  const cid = ++cidSeq;
  const claims = srv.visitorClaims(cid);
  const seen = new Map();
  const order = [];
  const v = await srv.connect(claims, {
    onFrame: function (msg, client) {
      if (msg.event !== 'message.new') return;
      const id = msg.data && msg.data.message && msg.data.message.id;
      if (!id) return;
      seen.set(id, (seen.get(id) || 0) + 1);
      if (seen.get(id) === 1) {
        order.push(id);
        client.ws.send(JSON.stringify({ type: 'client_event', event: 'message.ack', data: { message_id: id } }));
      }
    },
  });
  srv.sendPresence(v, cid, 'active');
  const N = 100;
  const base = cid * 1000;
  await Promise.all(Array.from({ length: N }, function (_, i) { return srv.publishToVisitor(claims, cid, base + i); }));
  await waitFor(function () { return order.length >= N; }, 5000, 'all messages');
  await sleep(2000);
  assert.equal(order.length, N, 'every message delivered');
  const sortedIds = order.slice().sort(function (a, b) { return a - b; });
  assert.deepEqual(order, sortedIds, 'first arrival order matches publish order');
  let frames = 0;
  seen.forEach(function (n) { frames += n; });
  t.diagnostic('message.new frames per message: ' + (frames / N).toFixed(2) + ' (1.00 = no duplicates)');
  closeAll([v]);
});

test('late joiner gets the current presence, and Left (not Active) after the visitor left', async function () {
  const cid = ++cidSeq;
  const v = await srv.connect(srv.visitorClaims(cid));
  srv.sendPresence(v, cid, 'minimized');
  await sleep(150);
  const late = await srv.agentOn(cid);
  await waitFor(function () { return presenceFrames(late, cid, 'minimized').length; }, 1000, 'replayed minimized');

  v.ws.terminate();
  await sleep(LEFT_SOFT_MS + 400);
  const later = await srv.agentOn(cid);
  await sleep(200);
  const states = presenceFrames(later, cid).map(function (f) { return f.data.visitor_presence.status; });
  assert.ok(states.length >= 1, 'late joiner must get a snapshot');
  assert.equal(states[states.length - 1], 'left');
  closeAll([late, later]);
});
