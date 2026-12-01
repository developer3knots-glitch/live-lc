'use strict';

/**
 * Admin selected-thread state machine. Loads the real assign.js, assign-p2.js,
 * assign-p3.js and thread-ui.js in one vm scope (as the PHP bundle does) and
 * drives the paths that used to paint compose / Open bar on their own.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = path.join(__dirname, '..', '..', '..', 'assets', 'js', 'admin-chat', 'actions');
const SRC = ['assign.js', 'assign-p2.js', 'assign-p3.js', 'thread-ui.js']
  .map((f) => fs.readFileSync(path.join(DIR, f), 'utf8'))
  .join('\n');

function el(extra) {
  const classes = new Set();
  return Object.assign({
    hidden: false,
    disabled: false,
    placeholder: '',
    value: '',
    innerHTML: '',
    dataset: {},
    style: {},
    setAttribute: function () {},
    removeAttribute: function () {},
    addEventListener: function () {},
    focus: function () {},
    classList: {
      add: function (c) { classes.add(c); },
      remove: function (c) { classes.delete(c); },
      toggle: function (c, on) { if (on === undefined) on = !classes.has(c); if (on) classes.add(c); else classes.delete(c); },
      contains: function (c) { return classes.has(c); },
    },
  }, extra || {});
}

function systemLine(text) {
  return { textContent: text };
}

function load(state) {
  const els = {
    'lc-reopen-bar': el({ hidden: true }),
    'lc-chat-compose': el(),
    'lc-send-reply': el(),
    'lc-close-chat': el(),
  };
  const lines = [];
  const ctx = Object.assign({
    selectedId: 3295,
    myAgentId: 3,
    isAdmin: true,
    lastConversations: [],
    lastPresenceStatusKey: '',
    currentIpBlocked: false,
    composeMode: 'reply',
    isSupervising: false,
    chatTransferredAway: false,
    currentAssignedAgentId: 0,
    iAmChatAssignee: false,
    currentTab: 'all',
    replyInput: el(),
    unassignedBar: el({ hidden: true }),
    acceptBtn: el(),
    composeBox: el(),
    superviseBar: el({ hidden: true }),
    takeoverBtn: el(),
    transferWrap: el(),
    modeTabReply: null,
    modeTabNote: null,
    superviseTakeoverBtn: null,
    superviseMenuToggle: null,
    superviseMenuPanel: null,
    superviseMinimizeBtn: null,
    superviseChip: null,
    superviseStartBtn: el({ hidden: true }),
    messagesEl: { querySelectorAll: function () { return lines; }, querySelector: function () { return null; } },
    Promise: Promise,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    console: console,
  }, state || {});
  ctx.window = { localStorage: null };
  ctx.document = {
    body: el(),
    getElementById: function (id) { return els[id] || null; },
    addEventListener: function () {},
    querySelectorAll: function () { return []; },
  };
  ctx.normalizeVisitorPresence = function (p) { return p && p.status ? { status: p.status, left_site: p.status === 'left' } : null; };
  ctx.presenceMeansLeft = function (p) { return !!(p && (p.status === 'left' || p.left_site)); };
  ctx.setContactFieldsReadOnly = function () {};
  ctx.closeTransferPanel = function () {};
  ctx.syncBrowserState = function () {};
  ctx.setSuperviseAgentLabel = function () {};
  ctx.restoreSuperviseBarMinimized = function () {};
  ctx.setSuperviseBarSupervising = function (on) { ctx.superviseStartBtn.hidden = !!on; };
  ctx.resetPollTimers = function () { ctx.__pollResets = (ctx.__pollResets || 0) + 1; };
  ctx.stopOwnTyping = function () { ctx.__typingStops = (ctx.__typingStops || 0) + 1; };
  ctx.closeSuperviseMenu = function () {};
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return { ctx: ctx, els: els, lines: lines };
}

const tick = () => new Promise((r) => setImmediate(r));

function closedRow(extra) {
  return Object.assign({ id: 3295, visitor_id: 77, status: 'closed', agent_id: 0 }, extra || {});
}

test('pure mode decision', () => {
  const { ctx } = load();
  assert.equal(ctx.deriveThreadMode(null, 3, false), 'none');
  assert.equal(ctx.deriveThreadMode({ status: 'closed', ip_blocked: true }, 3, false), 'closed');
  assert.equal(ctx.deriveThreadMode({ status: 'active', agent_id: 3 }, 3, true), 'blocked');
  assert.equal(ctx.deriveThreadMode({ status: 'waiting' }, 3, false), 'unassigned');
  assert.equal(ctx.deriveThreadMode({ status: 'active', agent_id: 0 }, 3, false), 'unassigned');
  assert.equal(ctx.deriveThreadMode({ status: 'active', agent_id: 9 }, 3, false), 'supervise');
  assert.equal(ctx.deriveThreadMode({ status: 'active', agent_id: 3 }, 3, false), 'mine');
});

test('closed + visitor browsing: browsing copy, compose locked, Open shown — via one render', async () => {
  const w = load({ lastPresenceStatusKey: 'minimized' });
  w.ctx.lastConversations = [closedRow()];
  w.lines.push(systemLine('Developer Test closed the live chat.Just now'));
  w.ctx.renderThreadUi('opened');
  await tick();
  assert.equal(w.ctx.replyInput.disabled, true);
  assert.equal(w.ctx.replyInput.placeholder, 'Visitor is browsing — open this chat');
  assert.equal(w.els['lc-reopen-bar'].hidden, false);
  assert.equal(w.ctx.uiLooksClosedForSelected(), true);
});

test('close reason survives the timestamp suffix on transcript lines', async () => {
  const w = load({ lastPresenceStatusKey: 'left' });
  w.ctx.lastConversations = [closedRow()];
  w.lines.push(systemLine('Developer Test closed the live chat.30 min ago'));
  w.lines.push(systemLine('Admin closed the chat.Just now'));
  w.ctx.renderThreadUi('poll');
  assert.equal(w.ctx.replyInput.placeholder, 'Chat closed by agent');
});

test('explicit closed_by from the close event wins over transcript guessing', () => {
  const w = load({ lastPresenceStatusKey: 'left' });
  w.ctx.lastConversations = [closedRow()];
  w.lines.push(systemLine('Admin closed the chat.1 min ago'));
  w.ctx.renderThreadUi('closed by inactivity', { status: 'closed', closed_by: 'inactivity' });
  assert.equal(w.ctx.replyInput.placeholder, 'Chat closed due to inactivity');
  // A later presence/poll render keeps the remembered reason.
  w.ctx.renderThreadUi('visitor presence');
  assert.equal(w.ctx.replyInput.placeholder, 'Chat closed due to inactivity');
});

test('agent reopen → mine: compose enabled with reply copy, Open gone', async () => {
  const w = load({ lastPresenceStatusKey: 'active' });
  w.ctx.lastConversations = [closedRow()];
  w.ctx.renderThreadUi('opened');
  await tick();
  w.ctx.lastConversations = [closedRow({ status: 'active', agent_id: 3 })];
  w.ctx.renderThreadUi('agent reopened', { status: 'active', agent_id: 3 });
  await tick();
  assert.equal(w.ctx.threadUi.mode, 'mine');
  assert.equal(w.ctx.replyInput.disabled, false);
  assert.equal(w.ctx.replyInput.placeholder, 'Type a message...');
  assert.equal(w.els['lc-reopen-bar'].hidden, true);
  assert.equal(w.ctx.uiLooksClosedForSelected(), false);
});

test('visitor requeue → unassigned: Assign bar, compose locked, no Open', async () => {
  const w = load({ lastPresenceStatusKey: 'active' });
  w.ctx.lastConversations = [closedRow()];
  w.ctx.renderThreadUi('opened');
  await tick();
  w.ctx.lastConversations = [closedRow({ status: 'waiting' })];
  w.ctx.renderThreadUi('visitor resumed', { status: 'waiting', agent_id: 0 });
  await tick();
  assert.equal(w.ctx.threadUi.mode, 'unassigned');
  assert.equal(w.ctx.unassignedBar.hidden, false);
  assert.equal(w.ctx.replyInput.placeholder, 'Assign to yourself to reply');
  assert.equal(w.els['lc-reopen-bar'].hidden, true);
});

test('supervise → take over returns compose to Reply; repeated polls do not churn', () => {
  const w = load();
  w.ctx.lastConversations = [{ id: 3295, status: 'active', agent_id: 9, is_supervising: true }];
  w.ctx.renderThreadUi('opened');
  assert.equal(w.ctx.threadUi.mode, 'supervise');
  assert.equal(w.ctx.composeMode, 'note');
  assert.match(w.ctx.replyInput.placeholder, /customer will not see/);
  assert.equal(w.els['lc-close-chat'].innerHTML.indexOf('Stop supervising') >= 0, true);
  const stops = w.ctx.__typingStops;
  for (let i = 0; i < 3; i++) w.ctx.updateChatActions(w.ctx.lastConversations[0], undefined, 'poll');
  assert.equal(w.ctx.__typingStops, stops, 'polls in supervise must not re-run setComposeMode');
  assert.equal(w.ctx.__pollResets, 1);

  w.ctx.lastConversations = [{ id: 3295, status: 'active', agent_id: 3 }];
  w.ctx.renderThreadUi('took over', { status: 'active', agent_id: 3 });
  assert.equal(w.ctx.threadUi.mode, 'mine');
  assert.equal(w.ctx.composeMode, 'reply');
  assert.equal(w.ctx.replyInput.placeholder, 'Type a message...');
  assert.equal(w.els['lc-close-chat'].innerHTML.indexOf('Close chat') >= 0, true);
});

test('opening another agent\'s chat only views it until Supervise is clicked', () => {
  const w = load();
  w.ctx.lastConversations = [{ id: 3295, status: 'active', agent_id: 9 }];
  w.ctx.renderThreadUi('opened');
  assert.equal(w.ctx.threadUi.mode, 'supervise');
  assert.equal(w.ctx.lastConversations[0].is_supervising, undefined, 'viewing must not flag the inbox row');
  assert.equal(w.ctx.superviseStartBtn.hidden, false);
  assert.equal(w.els['lc-close-chat'].innerHTML.indexOf('Stop supervising'), -1);

  w.ctx.lastConversations = [{ id: 3295, status: 'active', agent_id: 9, is_supervising: true }];
  w.ctx.renderThreadUi('supervise started', { is_supervising: true });
  assert.equal(w.ctx.superviseStartBtn.hidden, true);
  assert.equal(w.els['lc-close-chat'].innerHTML.indexOf('Stop supervising') >= 0, true);
});

test('supervise label is restored when the supervised chat closes', () => {
  const w = load({ lastPresenceStatusKey: 'left' });
  w.ctx.lastConversations = [{ id: 3295, status: 'active', agent_id: 9, is_supervising: true }];
  w.ctx.renderThreadUi('opened');
  w.ctx.lastConversations = [closedRow()];
  w.ctx.renderThreadUi('closed by agent', { status: 'closed', agent_id: 0, closed_by: 'agent' });
  assert.equal(w.ctx.threadUi.mode, 'closed');
  assert.equal(w.ctx.superviseBar.hidden, true);
  assert.equal(w.els['lc-close-chat'].innerHTML.indexOf('Close chat') >= 0, true);
});

test('closed + IP blocked shows the blocked copy and no Open', async () => {
  const w = load({ lastPresenceStatusKey: 'active', currentIpBlocked: true });
  w.ctx.lastConversations = [closedRow()];
  w.ctx.renderThreadUi('ip blocked', { ip_blocked: true });
  await tick();
  assert.equal(w.ctx.replyInput.placeholder, 'IP blocked — messaging disabled');
  assert.equal(w.els['lc-reopen-bar'].hidden, true);
});

test('mode changes are logged with their reason', () => {
  const w = load({ lastPresenceStatusKey: 'left' });
  w.ctx.lastConversations = [closedRow()];
  w.ctx.renderThreadUi('opened');
  w.ctx.renderThreadUi('visitor presence');
  w.ctx.renderThreadUi('agent reopened', { status: 'active', agent_id: 3 });
  const log = Array.from(w.ctx.window.__lcThreadUi.log, (e) => e.from + '>' + e.to + ':' + e.reason);
  assert.deepEqual(log, ['>closed:opened', 'closed>mine:agent reopened']);
});
