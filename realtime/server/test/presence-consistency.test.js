'use strict';

/**
 * "Visitor left but the desk says Active / flips on refresh / Left here, Minimized there".
 *
 * Presence is stamped by the visitor's browser clock (widget Date.now()), PHP keeps
 * that clock in visitors.presence_ts, and the desk orders frames by it. These tests
 * pin: every Left the server makes is newer than the visitor's last status in that
 * same clock, late/stale frames never resurrect a Left, and a refreshing admin gets
 * one identical answer from every room it joins.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { sleep, waitFor, startServer, presenceFrames, closeAll } = require('./helpers');

const HEARTBEAT_MS = 200;
const LEFT_MS = 300;
const LEFT_SOFT_MS = 600;
const MIN = 60 * 1000;

let srv;
let cidSeq = 20000;
let brandSeq = 700;
let agentSeq = 7000;

before(async function () {
  srv = await startServer({
    LC_HEARTBEAT_MS: String(HEARTBEAT_MS),
    LC_HEARTBEAT_MAX_MISSED: '2',
    LC_SOCKET_GONE_LEFT_MS: String(LEFT_MS),
    LC_SOCKET_GONE_LEFT_SOFT_MS: String(LEFT_SOFT_MS),
  });
});

after(async function () {
  if (srv) await srv.stop();
});

function fixture() {
  const cid = ++cidSeq;
  const brand = ++brandSeq;
  const agentId = ++agentSeq;
  const supervisorId = ++agentSeq;
  const claims = srv.visitorClaims(cid, brand);
  claims.agent_id = agentId;
  return { cid: cid, brand: brand, agentId: agentId, supervisorId: supervisorId, claims: claims };
}

/** Mirrors PHP lc_realtime_staff_channels(): staff room + brand inbox + owner + supervisors. */
function phpPublish(f, presence) {
  return srv.http('POST', '/publish', {
    channels: ['staff:conv:' + f.cid, 'brand:' + f.brand + ':inbox', 'agent:' + f.agentId, 'agent:' + f.supervisorId],
    event: 'visitor.presence',
    data: { conversation_id: f.cid, visitor_presence: presence },
  });
}

/** A supervisor page load: login token rooms, then open the chat. Returns presence frames for cid. */
async function refreshAs(f, agentId) {
  const admin = await srv.connect({
    role: 'agent',
    agent_id: agentId,
    channels: ['brand:' + f.brand + ':inbox', 'agent:' + agentId],
  });
  admin.ws.send(JSON.stringify({ type: 'subscribe', channel: 'staff:conv:' + f.cid }));
  await waitFor(function () {
    return admin.frames.some(function (fr) { return fr.type === 'subscribed' && fr.channel === 'staff:conv:' + f.cid; });
  }, 2000, 'subscribed');
  await sleep(150);
  const frames = presenceFrames(admin, f.cid);
  closeAll([admin]);
  return frames;
}

function statusOf(frame) {
  return frame.data.visitor_presence.status;
}

function tsOf(frame) {
  return frame.data.visitor_presence.presence_ts || 0;
}

async function leaveAbruptly(visitor) {
  visitor.ws.terminate();
}

test('visitor clock 5 min AHEAD: socket-gone Left is still newer than their last status', async function () {
  const f = fixture();
  const desk = await srv.agentOn(f.cid);
  const visitor = await srv.connect(f.claims);
  const activeTs = Date.now() + 5 * MIN;
  srv.sendPresence(visitor, f.cid, 'active', { presence_ts: activeTs });
  await waitFor(function () { return presenceFrames(desk, f.cid, 'active').length; }, 1000, 'active');

  await leaveAbruptly(visitor);
  const left = await waitFor(function () { return presenceFrames(desk, f.cid, 'left')[0]; }, 2000, 'Left');
  assert.ok(tsOf(left) > activeTs, 'desk drops a Left older than Active (left ts ' + tsOf(left) + ' <= active ' + activeTs + ')');

  const post = await waitFor(function () {
    return srv.presencePosts.find(function (p) { return p.visitor_uid === f.claims.visitor_uid && p.status === 'left'; });
  }, 1000, 'Left persisted');
  assert.ok(post.presence_ts > activeTs, 'PHP rejects a Left older than the stored presence_ts');
  closeAll([desk]);
});

test('visitor clock 5 min BEHIND: Left stays in their clock so coming back is newer', async function () {
  const f = fixture();
  const desk = await srv.agentOn(f.cid);
  const visitor = await srv.connect(f.claims);
  const skew = -5 * MIN;
  const activeTs = Date.now() + skew;
  srv.sendPresence(visitor, f.cid, 'active', { presence_ts: activeTs });
  await waitFor(function () { return presenceFrames(desk, f.cid, 'active').length; }, 1000, 'active');

  await leaveAbruptly(visitor);
  const left = await waitFor(function () { return presenceFrames(desk, f.cid, 'left')[0]; }, 2000, 'Left');
  assert.ok(tsOf(left) > activeTs, 'Left must be newer than Active');
  assert.ok(tsOf(left) < Date.now() + skew + 2000, 'Left must not jump ahead of the visitor clock');

  // Same browser comes back (new page load, same uid).
  const back = await srv.connect(f.claims);
  const backTs = Date.now() + skew;
  srv.sendPresence(back, f.cid, 'active', { presence_ts: backTs });
  await waitFor(function () {
    return presenceFrames(desk, f.cid).some(function (fr) { return fr.at > left.at && statusOf(fr) === 'active'; });
  }, 1000, 'Active after return');
  assert.ok(backTs > tsOf(left), 'return must sort after Left');

  const seen = await refreshAs(f, f.supervisorId);
  assert.ok(seen.length >= 1, 'refresh must replay current status');
  seen.forEach(function (fr) { assert.equal(statusOf(fr), 'active'); });
  closeAll([desk, back]);
});

test('a late, older status after Left (PHP echo / slow request) does not resurrect the visitor', async function () {
  const f = fixture();
  const desk = await srv.agentOn(f.cid);
  const visitor = await srv.connect(f.claims);
  const t0 = Date.now();
  srv.sendPresence(visitor, f.cid, 'active', { presence_ts: t0 });
  await waitFor(function () { return presenceFrames(desk, f.cid, 'active').length; }, 1000, 'active');
  await leaveAbruptly(visitor);
  const left = await waitFor(function () { return presenceFrames(desk, f.cid, 'left')[0]; }, 2000, 'Left');

  await phpPublish(f, { status: 'active', widget_open: true, page_visible: true, presence_ts: t0 });
  await phpPublish(f, { status: 'minimized', widget_open: false, page_visible: true, presence_ts: t0 - 50 });
  await sleep(150);
  const after = presenceFrames(desk, f.cid).filter(function (fr) { return fr.at > left.at; });
  assert.deepEqual(after.map(statusOf), [], 'older frames after Left must not reach the desk');

  for (let i = 0; i < 5; i++) {
    const seen = await refreshAs(f, f.supervisorId);
    assert.ok(seen.length >= 1, 'refresh ' + i + ' must replay Left');
    seen.forEach(function (fr) { assert.equal(statusOf(fr), 'left', 'refresh ' + i + ' got ' + statusOf(fr)); });
  }
  closeAll([desk]);
});

test('refresh: every room replays the same status (no Left here, Minimized there)', async function () {
  const f = fixture();
  const visitor = await srv.connect(f.claims);
  const t0 = Date.now();
  // PHP early publish reaches the supervisor room; WS frames reach the token owner.
  await phpPublish(f, { status: 'active', widget_open: true, page_visible: true, presence_ts: t0 });
  srv.sendPresence(visitor, f.cid, 'minimized', { presence_ts: t0 + 100, widget_open: false });
  await sleep(100);
  srv.sendPresence(visitor, f.cid, 'away', { presence_ts: t0 + 200, page_visible: false, widget_open: false });
  await sleep(100);
  await leaveAbruptly(visitor);
  await sleep(LEFT_SOFT_MS + 300);

  for (let i = 0; i < 5; i++) {
    for (const who of [f.supervisorId, f.agentId]) {
      const seen = await refreshAs(f, who);
      assert.ok(seen.length >= 1, 'refresh must replay a status');
      const statuses = Array.from(new Set(seen.map(statusOf)));
      assert.deepEqual(statuses, ['left'], 'agent ' + who + ' refresh ' + i + ' saw ' + statuses.join(' + '));
    }
  }
});

test('brand inbox login replays every visitor, not just the last one to change', async function () {
  const brand = ++brandSeq;
  const visitors = [];
  const want = ['active', 'minimized', 'away'];
  for (let i = 0; i < want.length; i++) {
    const cid = ++cidSeq;
    const v = await srv.connect(srv.visitorClaims(cid, brand));
    v.cid = cid;
    srv.sendPresence(v, cid, want[i]);
    visitors.push(v);
  }
  await sleep(150);
  const admin = await srv.connect({ role: 'agent', agent_id: ++agentSeq, channels: ['brand:' + brand + ':inbox'] });
  await sleep(150);
  visitors.forEach(function (v, i) {
    const frames = presenceFrames(admin, v.cid);
    assert.equal(frames.length, 1, 'cid ' + v.cid + ' replayed ' + frames.length + ' times');
    assert.equal(statusOf(frames[0]), want[i]);
  });
  closeAll(visitors.concat([admin]));
});

test('two tabs: closing one tab never shows Left; refresh shows the live tab', async function () {
  const f = fixture();
  const desk = await srv.agentOn(f.cid);
  const tabA = await srv.connect(f.claims);
  const tabB = await srv.connect(f.claims);
  srv.sendPresence(tabA, f.cid, 'away', { page_visible: false });
  await sleep(50);
  srv.sendPresence(tabB, f.cid, 'active');
  await waitFor(function () { return presenceFrames(desk, f.cid, 'active').length; }, 1000, 'active');
  tabA.ws.terminate();
  await sleep(LEFT_SOFT_MS + 300);
  assert.equal(presenceFrames(desk, f.cid, 'left').length, 0, 'one tab closing is not Left');
  const seen = await refreshAs(f, f.supervisorId);
  assert.ok(seen.length >= 1);
  seen.forEach(function (fr) { assert.equal(statusOf(fr), 'active'); });
  closeAll([desk, tabB]);
});

test('reload inside the grace window: no Left, and refresh shows Active', async function () {
  const f = fixture();
  const desk = await srv.agentOn(f.cid);
  const v1 = await srv.connect(f.claims);
  srv.sendPresence(v1, f.cid, 'active');
  await waitFor(function () { return presenceFrames(desk, f.cid, 'active').length; }, 1000, 'active');
  v1.ws.terminate();
  await sleep(100);
  const v2 = await srv.connect(f.claims);
  srv.sendPresence(v2, f.cid, 'active');
  await sleep(LEFT_MS + 400);
  assert.equal(presenceFrames(desk, f.cid, 'left').length, 0, 'reload must not flash Left');
  const seen = await refreshAs(f, f.agentId);
  seen.forEach(function (fr) { assert.equal(statusOf(fr), 'active'); });
  closeAll([desk, v2]);
});

test('status flips stay in order for a desk that watches the whole time', async function () {
  const f = fixture();
  const desk = await srv.agentOn(f.cid);
  const v = await srv.connect(f.claims);
  const seq = ['active', 'minimized', 'active', 'away', 'active', 'minimized'];
  const base = Date.now() + 3 * MIN;
  seq.forEach(function (s, i) { srv.sendPresence(v, f.cid, s, { presence_ts: base + i * 10 }); });
  await waitFor(function () { return presenceFrames(desk, f.cid).length >= seq.length; }, 1000, 'all frames');
  v.ws.terminate();
  await waitFor(function () { return presenceFrames(desk, f.cid, 'left').length; }, 2000, 'Left');
  const frames = presenceFrames(desk, f.cid);
  const stamps = frames.map(tsOf);
  for (let i = 1; i < stamps.length; i++) {
    assert.ok(stamps[i] > stamps[i - 1], 'presence_ts must strictly increase: ' + stamps.join(','));
  }
  assert.equal(statusOf(frames[frames.length - 1]), 'left');
  closeAll([desk]);
});
