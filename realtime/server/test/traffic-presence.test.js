'use strict';

/**
 * Traffic presence for visitors without a chat:
 *  - last socket gone (no beacon, e.g. phone killed the tab) → Left after the browse grace
 *  - a page hop that reconnects inside the grace is not a Left
 *  - socket back after Node stamped Left → PHP is told at once (row back to Browsing)
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { sleep, waitFor, startServer, closeAll } = require('./helpers');

let srv;
const clients = [];

before(async function () {
  srv = await startServer({ LC_SOCKET_GONE_LEFT_BROWSE_MS: '300' });
});

after(async function () {
  closeAll(clients);
  if (srv) await srv.stop();
});

function browsingClaims() {
  const claims = srv.visitorClaims(0, 4);
  claims.conversation_id = 0;
  claims.channels = ['visitor:' + claims.visitor_uid];
  return claims;
}

function postsFor(uid) {
  return srv.presencePosts.filter(function (p) { return p.visitor_uid === uid; });
}

test('browsing visitor whose socket dies is marked Left after the grace', async function () {
  const claims = browsingClaims();
  const c = await srv.connect(claims);
  c.ws.terminate();
  await waitFor(function () {
    return postsFor(claims.visitor_uid).some(function (p) { return p.left_site === 1 && p.status === 'left'; });
  }, 3000, 'Left post');
  const left = postsFor(claims.visitor_uid)[0];
  assert.equal(left.conversation_id, undefined, 'no chat id for a browsing visitor');
  assert.equal(left.left_reason, 'socket_gone');
});

test('page hop that reconnects inside the grace is not a Left', async function () {
  const claims = browsingClaims();
  const first = await srv.connect(claims);
  first.ws.terminate();
  await sleep(100);
  const second = await srv.connect(claims);
  clients.push(second);
  await sleep(600);
  assert.equal(postsFor(claims.visitor_uid).length, 0);
});

test('socket back after Left tells PHP the visitor returned', async function () {
  const claims = browsingClaims();
  const c = await srv.connect(claims);
  c.ws.terminate();
  await waitFor(function () { return postsFor(claims.visitor_uid).length === 1; }, 3000, 'Left post');
  const back = await srv.connect(claims);
  clients.push(back);
  await waitFor(function () { return postsFor(claims.visitor_uid).length === 2; }, 3000, 'back post');
  const p = postsFor(claims.visitor_uid)[1];
  assert.equal(p.page_visible, 1);
  assert.equal(p.left_site, undefined);
  assert.ok(p.presence_ts > postsFor(claims.visitor_uid)[0].presence_ts, 'back is newer than the Left');

  // Only once: a second tab for the same visitor is not another "back".
  const tab2 = await srv.connect(claims);
  clients.push(tab2);
  await sleep(300);
  assert.equal(postsFor(claims.visitor_uid).length, 2);
});
