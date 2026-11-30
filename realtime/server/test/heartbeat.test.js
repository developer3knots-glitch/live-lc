'use strict';

/**
 * Dead-socket detection and socket-gone Left.
 *   cd realtime/server && npm test
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { sleep, waitFor, startServer, presenceFrames, closeAll, WebSocket } = require('./helpers');

const HEARTBEAT_MS = 200;
const MAX_MISSED = 2;
const LEFT_MS = 300;
const LEFT_SOFT_MS = 600;
const FRESH_MS = 1000;
/** Worst case: one sweep to arm + MAX_MISSED sweeps + grace + scheduling slack. */
const ZOMBIE_LEFT_BUDGET_MS = HEARTBEAT_MS * (MAX_MISSED + 2) + LEFT_MS + 700;

let srv;
let cidSeq = 9000;

before(async function () {
  srv = await startServer({
    LC_HEARTBEAT_MS: String(HEARTBEAT_MS),
    LC_HEARTBEAT_MAX_MISSED: String(MAX_MISSED),
    LC_SOCKET_GONE_LEFT_MS: String(LEFT_MS),
    LC_SOCKET_GONE_LEFT_SOFT_MS: String(LEFT_SOFT_MS),
    LC_VISITOR_FRESH_MS: String(FRESH_MS),
  });
});

after(async function () {
  if (srv) await srv.stop();
});

function leftFrames(agent, cid) {
  return presenceFrames(agent, cid, 'left');
}

test('zombie visitor (never answers pings) is terminated and Left is published', async function () {
  const cid = ++cidSeq;
  const agent = await srv.agentOn(cid);
  const claims = srv.visitorClaims(cid);
  const zombie = await srv.connect(claims, { autoPong: false });
  srv.sendPresence(zombie, cid, 'active');
  await waitFor(function () { return presenceFrames(agent, cid, 'active').length; }, 1000, 'active');
  const silentFrom = Date.now();

  const left = await waitFor(function () { return leftFrames(agent, cid)[0]; }, ZOMBIE_LEFT_BUDGET_MS, 'Left');
  assert.equal(left.data.visitor_presence.left_reason, 'socket_gone');
  assert.ok(zombie.closedAt > 0, 'server should have terminated the zombie');
  assert.ok(left.at - silentFrom <= ZOMBIE_LEFT_BUDGET_MS);

  await waitFor(function () {
    return srv.presencePosts.some(function (p) { return p.visitor_uid === claims.visitor_uid && p.status === 'left'; });
  }, 1000, 'Left persisted to PHP');

  const health = await srv.http('GET', '/health?brief=1');
  assert.equal(health.build, 46);
  assert.ok(health.zombieTerminated >= 1);
  assert.ok(health.epoch);
  closeAll([agent, zombie]);
});

test('idle but healthy visitor (pongs only) stays connected, fresh, and receives messages', async function () {
  const cid = ++cidSeq;
  const agent = await srv.agentOn(cid);
  const claims = srv.visitorClaims(cid);
  const visitor = await srv.connect(claims);
  srv.sendPresence(visitor, cid, 'away');

  // Far longer than FRESH_MS and many heartbeats, with zero app frames from the client.
  await sleep(Math.max(FRESH_MS * 2.5, HEARTBEAT_MS * 10));
  assert.equal(visitor.ws.readyState, WebSocket.OPEN, 'healthy socket must not be terminated');
  assert.equal(leftFrames(agent, cid).length, 0, 'no Left for a live background tab');

  const pub = await srv.publishToVisitor(claims, cid, 1000 + cid);
  assert.ok(pub.visitorDelivered >= 1, 'pong-only socket must count as fresh');
  await waitFor(function () {
    return visitor.frames.some(function (f) { return f.event === 'message.new'; });
  }, 1000, 'message.new on visitor');
  closeAll([agent, visitor]);
});

test('abrupt disconnect publishes Left once after the grace window', async function () {
  const cid = ++cidSeq;
  const agent = await srv.agentOn(cid);
  const visitor = await srv.connect(srv.visitorClaims(cid));
  srv.sendPresence(visitor, cid, 'active');
  await waitFor(function () { return presenceFrames(agent, cid, 'active').length; }, 1000, 'active');

  const cutAt = Date.now();
  visitor.ws.terminate();
  const left = await waitFor(function () { return leftFrames(agent, cid)[0]; }, LEFT_MS + 1000, 'Left');
  assert.ok(left.at - cutAt >= LEFT_MS - 50, 'Left must wait for the grace window');
  await sleep(LEFT_MS + 300);
  assert.equal(leftFrames(agent, cid).length, 1, 'exactly one Left');
  closeAll([agent]);
});

test('two tabs: closing one keeps the visitor, closing both publishes one Left', async function () {
  const cid = ++cidSeq;
  const agent = await srv.agentOn(cid);
  const claims = srv.visitorClaims(cid);
  const tabA = await srv.connect(claims);
  const tabB = await srv.connect(claims);
  srv.sendPresence(tabA, cid, 'active');
  srv.sendPresence(tabB, cid, 'active');

  tabA.ws.terminate();
  await sleep(LEFT_MS + 400);
  assert.equal(leftFrames(agent, cid).length, 0, 'second tab still open');

  tabB.ws.terminate();
  await waitFor(function () { return leftFrames(agent, cid)[0]; }, LEFT_MS + 1000, 'Left');
  await sleep(LEFT_MS + 300);
  assert.equal(leftFrames(agent, cid).length, 1);
  closeAll([agent]);
});

test('reconnect inside the grace window (reload / same-site hop) cancels Left', async function () {
  const cid = ++cidSeq;
  const agent = await srv.agentOn(cid);
  const claims = srv.visitorClaims(cid);
  const first = await srv.connect(claims);
  srv.sendPresence(first, cid, 'active');
  first.ws.terminate();
  await sleep(Math.floor(LEFT_MS / 3));
  const second = await srv.connect(claims);
  srv.sendPresence(second, cid, 'active');
  await sleep(LEFT_MS + 500);
  assert.equal(leftFrames(agent, cid).length, 0);
  closeAll([agent, second]);
});

test('away visitor uses the soft grace before Left', async function () {
  const cid = ++cidSeq;
  const agent = await srv.agentOn(cid);
  const visitor = await srv.connect(srv.visitorClaims(cid));
  srv.sendPresence(visitor, cid, 'away');
  await waitFor(function () { return presenceFrames(agent, cid, 'away').length; }, 1000, 'away');
  const cutAt = Date.now();
  visitor.ws.terminate();
  const left = await waitFor(function () { return leftFrames(agent, cid)[0]; }, LEFT_SOFT_MS + 1000, 'Left');
  assert.ok(left.at - cutAt >= LEFT_SOFT_MS - 50);
  closeAll([agent]);
});

test('reopened chat: Left goes to the newest conversation, not the token one', async function () {
  const tokenCid = ++cidSeq;
  const newCid = ++cidSeq;
  const agent = await srv.agentOn(newCid);
  const visitor = await srv.connect(srv.visitorClaims(tokenCid));
  srv.sendPresence(visitor, newCid, 'active');
  await waitFor(function () { return presenceFrames(agent, newCid, 'active').length; }, 1000, 'active on new chat');
  visitor.ws.terminate();
  const left = await waitFor(function () { return leftFrames(agent, newCid)[0]; }, LEFT_MS + 1000, 'Left on new chat');
  assert.equal(parseInt(left.data.conversation_id, 10), newCid);
  closeAll([agent]);
});

test('missing paint ack never force-closes a healthy visitor socket', async function () {
  const cid = ++cidSeq;
  const agent = await srv.agentOn(cid);
  const claims = srv.visitorClaims(cid);
  const visitor = await srv.connect(claims);
  srv.sendPresence(visitor, cid, 'active');
  await srv.publishToVisitor(claims, cid, 2000 + cid);
  // Old code terminated after ~750ms of missing message.ack.
  await sleep(3000);
  assert.equal(visitor.ws.readyState, WebSocket.OPEN);
  assert.equal(visitor.closedAt, 0);
  assert.equal(leftFrames(agent, cid).length, 0);
  closeAll([agent, visitor]);
});
