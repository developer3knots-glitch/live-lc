'use strict';

/**
 * "Sometimes on mobile the widget stops getting messages until refresh."
 * Real browser client (lc-realtime) + real server, phone behaviour simulated:
 * frozen timers while locked, silently dead TCP after a network switch.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { sleep, waitFor, startServer } = require('./helpers');
const { createPhone } = require('./client-harness');

const RECENT_TTL_MS = 3000;
let srv;
let cidSeq = 30000;
let msgSeq = 500000;
const phones = [];

before(async function () {
  srv = await startServer({
    LC_HEARTBEAT_MS: '300',
    LC_HEARTBEAT_MAX_MISSED: '2',
    LC_SOCKET_GONE_LEFT_MS: '300',
    LC_SOCKET_GONE_LEFT_SOFT_MS: '600',
    LC_RECENT_TTL_MS: String(RECENT_TTL_MS),
  });
});

after(async function () {
  phones.forEach(function (p) { p.stop(); });
  if (srv) await srv.stop();
});

async function openPhone(extra) {
  const cid = ++cidSeq;
  const claims = srv.visitorClaims(cid);
  const phone = createPhone(Object.assign({
    wsUrl: 'ws://127.0.0.1:' + srv.port,
    token: srv.token(claims),
    getToken: function () { return Promise.resolve(srv.token(claims)); },
  }, extra || {}));
  phones.push(phone);
  phone.ackAll(cid);
  phone.client.connect();
  await waitFor(function () { return phone.connectedCount() >= 1; }, 3000, 'first connect');
  return { phone: phone, cid: cid, claims: claims };
}

async function agentSends(v, count) {
  const ids = [];
  for (let i = 0; i < (count || 1); i++) {
    const id = ++msgSeq;
    ids.push(id);
    await srv.publishToVisitor(v.claims, v.cid, id);
  }
  return ids;
}

function hasAll(phone, ids) {
  const got = phone.messages();
  return ids.every(function (id) { return got.indexOf(id) !== -1; });
}

test('baseline: awake phone gets an agent message at once', async function () {
  const v = await openPhone();
  const ids = await agentSends(v, 1);
  await waitFor(function () { return hasAll(v.phone, ids); }, 1000, 'message');
});

test('screen locked, network switched; reply sent; unlock → message within 3s', async function () {
  const v = await openPhone();
  v.phone.sleep();
  v.phone.blackhole();
  await sleep(1500);
  const ids = await agentSends(v, 1);
  await sleep(500);
  const wokeAt = Date.now();
  v.phone.wake();
  await waitFor(function () { return hasAll(v.phone, ids); }, 3000, 'message after unlock');
  assert.ok(Date.now() - wokeAt <= 3000);
});

test('locked longer than the server remembers (3 replies) → all arrive after unlock', async function () {
  const v = await openPhone();
  v.phone.sleep();
  v.phone.blackhole();
  await sleep(1000);
  const ids = await agentSends(v, 3);
  await sleep(RECENT_TTL_MS + 1500);
  v.phone.wake();
  await waitFor(function () { return hasAll(v.phone, ids); }, 4000, 'all replies after long lock');
});

test('reply sent into a socket that still looked alive is not lost', async function () {
  const v = await openPhone();
  v.phone.blackhole();
  const ids = await agentSends(v, 1);
  await sleep(RECENT_TTL_MS + 1500);
  v.phone.online();
  await waitFor(function () { return hasAll(v.phone, ids); }, 3000, 'message after dead-but-fresh send');
});

test('network comes back while page is open (online event) → reconnect within 3s', async function () {
  const v = await openPhone();
  const before = v.phone.connectedCount();
  v.phone.blackhole();
  await sleep(300);
  const ids = await agentSends(v, 1);
  v.phone.online();
  await waitFor(function () { return v.phone.connectedCount() > before; }, 3000, 'reconnect on online');
  await waitFor(function () { return hasAll(v.phone, ids); }, 2000, 'message after online');
});

test('acked reply is not re-sent on the next connect', async function () {
  const v = await openPhone();
  const ids = await agentSends(v, 1);
  await waitFor(function () { return hasAll(v.phone, ids); }, 1000, 'message');
  // Past the short recent-replay window, so only the unacked store could re-send it.
  await sleep(RECENT_TTL_MS + 500);
  v.phone.blackhole();
  v.phone.online();
  const before = v.phone.connectedCount();
  await waitFor(function () { return v.phone.connectedCount() > before; }, 3000, 'reconnect');
  await sleep(500);
  const copies = v.phone.events.filter(function (e) {
    return e.name === 'message.new' && e.data && e.data.message && e.data.message.id === ids[0];
  }).length;
  assert.equal(copies, 1);
});

test('server restarted while phone asleep → client reports resumed + epochChanged', async function () {
  const a = await startServer({ LC_HEARTBEAT_MS: '300', LC_HEARTBEAT_MAX_MISSED: '2' });
  const cid = ++cidSeq;
  const claims = a.visitorClaims(cid);
  const phone = createPhone({
    wsUrl: 'ws://127.0.0.1:' + a.port,
    token: a.token(claims),
    getToken: function () { return Promise.resolve(a.token(claims)); },
  });
  phones.push(phone);
  phone.client.connect();
  await waitFor(function () { return phone.connectedCount() >= 1; }, 3000, 'first connect');
  phone.sleep();
  await a.stop();
  const b = await startServer({ LC_HEARTBEAT_MS: '300' }, { port: a.port, secret: a.secret });
  try {
    phone.wake();
    await waitFor(function () {
      return phone.events.some(function (e) { return e.name === 'resumed' && e.data && e.data.epochChanged; });
    }, 6000, 'resumed with epochChanged');
  } finally {
    await b.stop();
  }
});

test('token expired while asleep → reconnects with a fresh token', async function () {
  const cid = ++cidSeq;
  const claims = srv.visitorClaims(cid);
  const expired = srv.token(Object.assign({}, claims, { exp: Math.floor(Date.now() / 1000) - 60 }));
  let calls = 0;
  const phone = createPhone({
    wsUrl: 'ws://127.0.0.1:' + srv.port,
    token: expired,
    getToken: function () {
      calls += 1;
      return Promise.resolve(calls === 1 ? '' : srv.token(claims));
    },
  });
  phones.push(phone);
  phone.client.connect();
  await waitFor(function () { return phone.connectedCount() >= 1; }, 4000, 'connect after expired token');
});
