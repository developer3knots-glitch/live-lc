'use strict';

/**
 * Inbox "Closed · Still on site". Loads the real inbox/filter.js + inbox/paint.js.
 * The open thread used to sit under that header after the visitor left
 * (selected rows bypass the filter); now it gets its own "Left website" group.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..', 'assets', 'js', 'admin-chat');
const SRC = ['inbox/filter.js', 'inbox/paint.js']
  .map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8'))
  .join('\n');

function load(state) {
  const ctx = Object.assign({
    selectedId: 0,
    myAgentId: 3,
    isAdmin: false,
    currentTab: 'all',
    inboxSearch: '',
    lastPresenceStatusKey: '',
  }, state || {});
  ctx.normalizeVisitorPresence = (p) => (p && p.status ? p : null);
  ctx.presenceMeansLeft = (p) => !!(p && (p.status === 'left' || p.left_site));
  ctx.selectedVisitorPresenceKey = (row) => ctx.lastPresenceStatusKey || ((row && row.visitor_presence && row.visitor_presence.status) || '');
  ctx.renderConversationItem = (c) => '[' + c.id + ']';
  ctx.esc = (s) => String(s);
  ctx.isReturningVisitor = () => false;
  ctx.isTransferredToMe = () => false;
  ctx.activityStamp = () => 0;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return ctx;
}

const closed = (id, status) => ({ id: id, status: 'closed', agent_id: 0, visitor_presence: { status: status } });

test('closed rows: browsing stay, left ones leave All', () => {
  const ctx = load();
  const rows = [closed(1, 'minimized'), closed(2, 'left'), { id: 3, status: 'waiting' }];
  const ids = Array.from(ctx.filterConversations(rows), (c) => c.id);
  assert.deepEqual(ids, [1, 3]);
});

test('closed row with no presence is not Still on site', () => {
  const ctx = load();
  const ghost = { id: 9, status: 'closed', agent_id: 0 };
  const ids = Array.from(ctx.filterConversations([ghost, closed(1, 'away')]), (c) => c.id);
  assert.deepEqual(ids, [1]);
});

test('open thread whose visitor left is not under "Still on site"', () => {
  // Header says Left; All no longer keeps a "Left website" group — row leaves the list.
  const ctx = load({ selectedId: 3295, lastPresenceStatusKey: 'left' });
  const rows = ctx.filterConversations([closed(3295, 'minimized'), closed(7, 'active')]);
  const html = ctx.buildInboxHtml(rows);
  assert.match(html, /Closed \(1\)[\s\S]*Still on site[\s\S]*\[7\]/);
  assert.doesNotMatch(html, /\[3295\]/);
});

test('open thread still browsing sits with the other closed-but-browsing chats', () => {
  const ctx = load({ selectedId: 3295, lastPresenceStatusKey: 'away' });
  const html = ctx.buildInboxHtml(ctx.filterConversations([closed(3295, 'left')]));
  assert.match(html, /Closed \(1\)[\s\S]*\[3295\]/);
  assert.doesNotMatch(html, /Left website/);
});

test('browsing ↔ left flip changes the paint key (row moves), presence hops do not', () => {
  const ctx = load({ selectedId: 3295, lastPresenceStatusKey: 'active' });
  const row = closed(3295, 'active');
  const k1 = ctx.inboxListPaintKey([row]);
  ctx.lastPresenceStatusKey = 'minimized';
  assert.equal(ctx.inboxListPaintKey([row]), k1, 'Active → Minimized must not repaint');
  ctx.lastPresenceStatusKey = 'left';
  assert.notEqual(ctx.inboxListPaintKey([row]), k1);
  // Order key is id-only; browsing→left must still flip the paint signature above.
});

test('search lists every closed match together without the browsing label', () => {
  const ctx = load({ inboxSearch: 'dev' });
  const html = ctx.buildInboxHtml([closed(1, 'left'), closed(2, 'active')]);
  assert.match(html, /Closed \(2\)/);
  assert.doesNotMatch(html, /Left website|Still on site/);
});
