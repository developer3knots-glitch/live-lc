'use strict';

/**
 * Admin "Visitor is browsing — Open" bar. Five writers used to decide it with
 * different rules (poll row, WS presence, close handler, updateChatActions with a
 * hide-first reset), so the bar flashed. Loads the real assign-p2.js in a vm and
 * records every DOM visibility change.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'assets', 'js', 'admin-chat', 'actions', 'assign-p2.js'), 'utf8');

function el() {
  const classes = new Set();
  return {
    hidden: true,
    style: {},
    setAttribute: function () {},
    classList: {
      add: function (c) { classes.add(c); },
      remove: function (c) { classes.delete(c); },
      toggle: function (c, on) { if (on) classes.add(c); else classes.delete(c); },
      contains: function (c) { return classes.has(c); },
    },
  };
}

function load(state) {
  const bar = el();
  const history = [];
  let hidden = true;
  Object.defineProperty(bar, 'hidden', {
    get: function () { return hidden; },
    set: function (v) { if (v !== hidden) history.push(v ? 'hide' : 'show'); hidden = v; },
  });
  const ctx = Object.assign({
    selectedId: 3295,
    lastConversations: [{ id: 3295, visitor_id: 77, status: 'closed', visitor_presence: { status: 'minimized' } }],
    lastPresenceStatusKey: '',
    currentIpBlocked: false,
    unassignedBar: el(),
    acceptBtn: el(),
    composeBox: el(),
    Promise: Promise,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
  }, state || {});
  ctx.document = {
    body: el(),
    getElementById: function (id) {
      if (id === 'lc-reopen-bar') return bar;
      if (id === 'lc-chat-compose') return el();
      return null;
    },
  };
  ctx.normalizeVisitorPresence = function (p) { return p && p.status ? { status: p.status, left_site: p.status === 'left' } : null; };
  ctx.presenceMeansLeft = function (p) { return !!(p && (p.status === 'left' || p.left_site)); };
  ctx.uiLooksClosedForSelected = function () { return false; };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return { ctx: ctx, history: history, isShown: function () { return !hidden; } };
}

const tick = () => new Promise((r) => setImmediate(r));

test('updateChatActions-style hide-then-recheck paints once, no flash', async () => {
  const w = load({ lastPresenceStatusKey: 'minimized' });
  w.ctx.syncReopenBar();
  await tick();
  assert.deepEqual(w.history, ['show']);
  // Poll / WS presence / close handler all re-run the same sequence.
  for (let i = 0; i < 5; i++) {
    w.ctx.setReopenBarVisible(false);
    w.ctx.syncReopenBar();
  }
  await tick();
  assert.deepEqual(w.history, ['show'], 'bar must not toggle while nothing changed');
});

test('visitor self-close still shows Open while they browse (one rule for every writer)', async () => {
  const w = load({ lastPresenceStatusKey: 'active' });
  w.ctx.syncReopenBar();
  await tick();
  assert.equal(w.isShown(), true);
});

test('stale poll row presence does not override the live header status', async () => {
  const w = load({
    lastPresenceStatusKey: 'minimized',
    lastConversations: [{ id: 3295, visitor_id: 77, status: 'closed', visitor_presence: { status: 'left' } }],
  });
  w.ctx.syncReopenBar();
  await tick();
  assert.equal(w.isShown(), true);
});

test('navigation Left→Active blip keeps Open up; a real Left hides after the grace', async () => {
  const w = load({ lastPresenceStatusKey: 'active' });
  w.ctx.REOPEN_LEFT_GRACE_MS = 40;
  w.ctx.syncReopenBar();
  await tick();
  w.ctx.lastPresenceStatusKey = 'left';
  w.ctx.syncReopenBar();
  await tick();
  w.ctx.lastPresenceStatusKey = 'active';
  w.ctx.syncReopenBar();
  await tick();
  assert.deepEqual(w.history, ['show']);

  w.ctx.lastPresenceStatusKey = 'left';
  w.ctx.syncReopenBar();
  await tick();
  assert.equal(w.isShown(), true, 'still inside grace');
  await new Promise((r) => setTimeout(r, 80));
  await tick();
  assert.equal(w.isShown(), false);
  assert.deepEqual(w.history, ['show', 'hide']);
});

test('state changes hide immediately (reopened / not closed / blocked / newer chat)', async () => {
  const w = load({ lastPresenceStatusKey: 'active' });
  w.ctx.syncReopenBar();
  await tick();
  w.ctx.lastConversations[0].status = 'active';
  w.ctx.syncReopenBar();
  await tick();
  assert.equal(w.isShown(), false);

  const b = load({ lastPresenceStatusKey: 'active', currentIpBlocked: true });
  b.ctx.syncReopenBar();
  await tick();
  assert.equal(b.isShown(), false);

  const n = load({
    lastPresenceStatusKey: 'active',
    lastConversations: [
      { id: 3294, visitor_id: 77, status: 'closed' },
      { id: 3295, visitor_id: 77, status: 'waiting' },
    ],
    selectedId: 3294,
  });
  n.ctx.syncReopenBar();
  await tick();
  assert.equal(n.isShown(), false);
});

test('switching chats never carries the grace to another thread', async () => {
  const w = load({ lastPresenceStatusKey: 'active' });
  w.ctx.REOPEN_LEFT_GRACE_MS = 5000;
  w.ctx.syncReopenBar();
  await tick();
  w.ctx.lastConversations.push({ id: 3300, visitor_id: 88, status: 'closed' });
  w.ctx.selectedId = 3300;
  w.ctx.lastPresenceStatusKey = 'left';
  w.ctx.setReopenBarVisible(false);
  w.ctx.syncReopenBar();
  await tick();
  assert.equal(w.isShown(), false);
});
