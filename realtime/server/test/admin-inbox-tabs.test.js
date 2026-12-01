'use strict';

/**
 * Tab membership (All / Unassigned / My chats). Loads the real inbox/filter.js,
 * inbox/paint.js and inbox/order.js.
 *
 * All:        waiting + mine + explicitly supervised + (admin) other agents' active
 *             + closed while the visitor is still on the site.
 * Unassigned: status waiting only.
 * My chats:   my active chats only.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..', 'assets', 'js', 'admin-chat');
const SRC = ['inbox/filter.js', 'inbox/paint.js', 'inbox/order.js']
  .map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8'))
  .join('\n');

function load(state) {
  const ctx = Object.assign({
    selectedId: 0,
    myAgentId: 3,
    isAdmin: false,
    currentTab: 'all',
    inboxSearch: '',
    inboxStableIds: [],
    lastPresenceStatusKey: '',
  }, state || {});
  const browsing = (p) => !!(p && ['active', 'minimized', 'away'].indexOf(p.status) !== -1);
  ctx.visitorIsBrowsing = (c) => browsing(c && c.visitor_presence);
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

const rows = () => [
  { id: 1, status: 'waiting', agent_id: 0 },
  { id: 2, status: 'active', agent_id: 3 },
  { id: 3, status: 'active', agent_id: 9 },
  { id: 4, status: 'active', agent_id: 9, is_supervising: true },
  { id: 5, status: 'active', agent_id: 0 },
  { id: 6, status: 'closed', agent_id: 0, visitor_presence: { status: 'active' } },
  { id: 7, status: 'closed', agent_id: 0, visitor_presence: { status: 'left' } },
];

const ids = (ctx, tab) => {
  ctx.currentTab = tab;
  return Array.from(ctx.filterConversations(rows()), (c) => c.id);
};

test('agent: All = waiting, mine, supervised, closed still on site', () => {
  assert.deepEqual(ids(load(), 'all'), [1, 2, 4, 6]);
});

test('admin: All also lists every other active chat (incl. orphaned)', () => {
  assert.deepEqual(ids(load({ isAdmin: true }), 'all'), [1, 2, 3, 4, 5, 6]);
});

test('Unassigned = waiting only; My chats = mine only', () => {
  for (const isAdmin of [false, true]) {
    const ctx = load({ isAdmin });
    assert.deepEqual(ids(ctx, 'waiting'), [1]);
    assert.deepEqual(ids(ctx, 'active'), [2]);
  }
});

test('viewing another agent\'s chat keeps it listed but not under Supervising', () => {
  const ctx = load({ selectedId: 3 });
  const list = ctx.filterConversations(rows());
  assert.ok(Array.from(list, (c) => c.id).includes(3));
  const html = ctx.buildInboxHtml(list);
  assert.match(html, /Supervising \(1\)[\s\S]*\[4\]/);
  assert.doesNotMatch(html.split('My chats')[0], /\[3\]/);
  assert.match(html, /Active \(1\)[\s\S]*Other agents[\s\S]*\[3\]/);
});

test('open closed chat is not listed under Unassigned or My chats (screenshot), still on All', () => {
  const ctx = load({ selectedId: 7 });
  assert.deepEqual(ids(ctx, 'waiting'), [1]);
  assert.deepEqual(ids(ctx, 'active'), [2]);
  assert.ok(ids(ctx, 'all').includes(7));
});

test('open chat owned by another agent is not listed under Unassigned', () => {
  const ctx = load({ selectedId: 3 });
  assert.deepEqual(ids(ctx, 'waiting'), [1]);
});

test('active with no agent is not in the Unassigned section', () => {
  const ctx = load({ isAdmin: true });
  const html = ctx.buildInboxHtml(ctx.filterConversations(rows()));
  assert.match(html, /Unassigned \(1\)/);
  assert.match(html, /Active \(2\)[\s\S]*\[3\][\s\S]*\[5\]/);
});

test('two visitors on one IP: both still-on-site closed chats stay', () => {
  const ctx = load();
  const a = { id: 10, status: 'closed', visitor_uid: 'a', visitor_ip: '1.2.3.4' };
  const b = { id: 11, status: 'closed', visitor_uid: 'b', visitor_ip: '1.2.3.4' };
  const out = Array.from(ctx.collapseInboxConversations([a, b]), (c) => c.id).sort();
  assert.deepEqual(out, [10, 11]);
});

test('same visitor: closed row folds into their live chat', () => {
  const ctx = load();
  const live = { id: 21, status: 'waiting', visitor_uid: 'a' };
  const old = { id: 20, status: 'closed', visitor_uid: 'a' };
  assert.deepEqual(Array.from(ctx.collapseInboxConversations([old, live]), (c) => c.id), [21]);
});
