'use strict';

/**
 * Tab membership (All / Unassigned / My chats). Loads the real inbox/filter.js,
 * inbox/paint.js and inbox/order.js.
 *
 * All:        waiting (on-site) + mine/supervised/admin active (even LEFT SITE)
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

test('All keeps my active chat after visitor LEFT SITE', () => {
  const ctx = load({ currentTab: 'all' });
  const leftMine = {
    id: 22,
    status: 'active',
    agent_id: 3,
    visitor_presence: { status: 'left', left_site: true },
  };
  const closedLeft = {
    id: 23,
    status: 'closed',
    agent_id: 0,
    visitor_presence: { status: 'left', left_site: true },
  };
  const out = Array.from(ctx.filterConversations([leftMine, closedLeft]), (c) => c.id);
  assert.deepEqual(out, [22]);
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

test('viewing another agent\'s chat: Supervise stays listed; plain peer is All-only for admins', () => {
  const agent = load({ selectedId: 3 });
  const agentList = agent.filterConversations(rows());
  assert.ok(Array.from(agentList, (c) => c.id).includes(4));
  assert.equal(Array.from(agentList, (c) => c.id).includes(3), false);
  assert.match(agent.buildInboxHtml(agentList), /Supervising \(1\)[\s\S]*\[4\]/);

  const admin = load({ selectedId: 3, isAdmin: true });
  const adminList = admin.filterConversations(rows());
  assert.ok(Array.from(adminList, (c) => c.id).includes(3));
  assert.match(admin.buildInboxHtml(adminList), /Active [\s\S]*Other agents[\s\S]*\[3\]/);
});

test('open closed chat is not listed under Unassigned or My chats (screenshot)', () => {
  const ctx = load({ selectedId: 7 });
  assert.deepEqual(ids(ctx, 'waiting'), [1]);
  assert.deepEqual(ids(ctx, 'active'), [2]);
  // Left-site closed chats leave All; open pane can stay mounted without a list row.
  assert.equal(ids(ctx, 'all').includes(7), false);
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

test('newcomer chats prepend above existing stable rows', () => {
  const ctx = load({ inboxStableIds: [2, 1] });
  const existing = [
    { id: 1, status: 'waiting', started_at: '2026-12-01T10:00:00Z' },
    { id: 2, status: 'active', agent_id: 3, started_at: '2026-12-01T11:00:00Z' },
  ];
  const newer = { id: 99, status: 'waiting', started_at: '2026-12-02T12:00:00Z' };
  const out = Array.from(ctx.applyStableInboxOrder([newer].concat(existing)), (c) => c.id);
  assert.deepEqual(out, [99, 2, 1]);
});
