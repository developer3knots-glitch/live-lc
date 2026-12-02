'use strict';

/**
 * Active / Minimized / Tab only travel over WS. Node writes the latest one to PHP
 * (persist_only) so a desk loading the inbox paints the real status from the DB
 * instead of a stale one that flips when the WS replay arrives.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { sleep, waitFor, startServer, closeAll } = require('./helpers');

const PERSIST_MS = 150;

let srv;
let cidSeq = 41000;

before(async function () {
  srv = await startServer({ LC_PRESENCE_PERSIST_MS: String(PERSIST_MS) });
});

after(async function () {
  if (srv) await srv.stop();
});

function persistPosts(uid) {
  return srv.presencePosts.filter(function (p) {
    return p && p.visitor_uid === uid && p.persist_only === 1;
  });
}

test('a burst of status frames is written once, with the newest status', async function () {
  const cid = ++cidSeq;
  const claims = srv.visitorClaims(cid);
  const v = await srv.connect(claims);
  try {
    srv.sendPresence(v, cid, 'minimized');
    srv.sendPresence(v, cid, 'active');
    srv.sendPresence(v, cid, 'away', { widget_open: false });
    await waitFor(function () { return persistPosts(claims.visitor_uid).length > 0; }, 3000, 'persist post');
    await sleep(PERSIST_MS * 3);
    const posts = persistPosts(claims.visitor_uid);
    assert.equal(posts.length, 1, JSON.stringify(posts));
    assert.equal(posts[0].status, 'away');
    assert.equal(posts[0].page_visible, 0);
    assert.equal(posts[0].chat_open, 0);
    assert.ok(!posts[0].log_minimize);
    assert.equal(posts[0].conversation_id, cid);
    assert.ok(posts[0].presence_ts > 0);
  } finally {
    closeAll([v]);
  }
});

test('the same status again is not rewritten; a change is', async function () {
  const cid = ++cidSeq;
  const claims = srv.visitorClaims(cid);
  const v = await srv.connect(claims);
  try {
    srv.sendPresence(v, cid, 'active');
    await waitFor(function () { return persistPosts(claims.visitor_uid).length === 1; }, 3000, 'first persist');
    srv.sendPresence(v, cid, 'active');
    await sleep(PERSIST_MS * 3);
    assert.equal(persistPosts(claims.visitor_uid).length, 1);
    srv.sendPresence(v, cid, 'minimized');
    await waitFor(function () { return persistPosts(claims.visitor_uid).length === 2; }, 3000, 'second persist');
    assert.equal(persistPosts(claims.visitor_uid)[1].status, 'minimized');
  } finally {
    closeAll([v]);
  }
});

test('Active → Minimized is sent at once with log_minimize; Tab → Minimized and repeats are not', async function () {
  const cid = ++cidSeq;
  const claims = srv.visitorClaims(cid);
  const v = await srv.connect(claims);
  const logs = function () { return persistPosts(claims.visitor_uid).filter(function (p) { return p.log_minimize === 1; }); };
  try {
    srv.sendPresence(v, cid, 'active');
    srv.sendPresence(v, cid, 'minimized');
    // Faster than the debounce: the minimize line is a transcript event.
    await waitFor(function () { return logs().length === 1; }, PERSIST_MS - 50, 'immediate minimize log');
    assert.equal(logs()[0].from_status, 'active');
    assert.equal(logs()[0].conversation_id, cid);
    srv.sendPresence(v, cid, 'minimized');
    srv.sendPresence(v, cid, 'away', { widget_open: false });
    srv.sendPresence(v, cid, 'minimized');
    await sleep(PERSIST_MS * 3);
    assert.equal(logs().length, 1, 'repeat and Tab → Minimized must not log');
    srv.sendPresence(v, cid, 'active');
    srv.sendPresence(v, cid, 'minimized');
    await waitFor(function () { return logs().length === 2; }, 3000, 'second minimize log');
  } finally {
    closeAll([v]);
  }
});

test('Left is never written by persist; the status after Left is, even if it repeats', async function () {
  const cid = ++cidSeq;
  const claims = srv.visitorClaims(cid);
  const v = await srv.connect(claims);
  try {
    srv.sendPresence(v, cid, 'active');
    await waitFor(function () { return persistPosts(claims.visitor_uid).length === 1; }, 3000, 'first persist');
    srv.sendPresence(v, cid, 'left', { widget_open: false, page_visible: false, left_site: true });
    await sleep(PERSIST_MS * 3);
    assert.equal(persistPosts(claims.visitor_uid).length, 1, 'Left must not be persisted here');
    srv.sendPresence(v, cid, 'active');
    await waitFor(function () { return persistPosts(claims.visitor_uid).length === 2; }, 3000, 'persist after Left');
    assert.equal(persistPosts(claims.visitor_uid)[1].status, 'active');
  } finally {
    closeAll([v]);
  }
});
