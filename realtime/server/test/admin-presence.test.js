'use strict';

/**
 * Admin chats.php presence logic, loaded from assets/js/admin-chat in a sandbox.
 * The inbox row badge and the header bar must always agree, survive a skewed
 * admin PC clock, and give the same answer whatever order a page refresh
 * receives the DB list and the WebSocket replay in.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ADMIN = path.join(__dirname, '..', '..', '..', 'assets', 'js', 'admin-chat');
const FILES = [
  'presence/normalize-parts/01-normalize.js',
  'presence/normalize-parts/02-normalize.js',
  'presence/inbox.js',
  'presence/badge.js',
  'realtime/bind-presence.js',
];
const SOURCE = FILES.map(function (f) { return fs.readFileSync(path.join(ADMIN, f), 'utf8'); }).join('\n');
const MIN = 60 * 1000;

function makeDesk(opts) {
  opts = opts || {};
  const els = {
    'lc-visitor-presence-bar': { hidden: true, className: '' },
    'lc-visitor-presence-text': { textContent: '' },
  };
  const handlers = {};
  const ctx = {
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    window: {
      LCNotifyLeft: function () {},
      // Server-synced clock (lc-time.js): message times are compared against this, not the admin PC.
      LCTime: {
        parseTimestamp: function (v) { const d = new Date(v); return isNaN(d.getTime()) ? null : d; },
        nowMs: function () { return Date.now() - (opts.adminSkew || 0); },
      },
    },
    document: { getElementById: function (id) { return els[id] || null; }, createElement: function () { return {}; } },
    __hostNow: function () { return Date.now(); },
    __adminSkew: opts.adminSkew || 0,
    realtimeClient: {
      on: function (evt, fn) { handlers[evt] = fn; },
      isConnected: function () { return !opts.gateClosed || !!ctx.__wsUp; },
    },
  };
  vm.createContext(ctx);
  vm.runInContext([
    'Date.now = function () { return __hostNow() + __adminSkew; };',
    'var lastConversations = []; var selectedId = 0; var listEl = null; var messagesEl = null;',
    'var currentTab = "all"; var replyInput = null; var currentIpBlocked = false;',
    'var lastPresenceStatusKey = ""; var agentSawWidgetOpen = null;',
    'function setText() {} function formatTimeOnSite() { return ""; } function esc(s) { return String(s); }',
    'function inboxRowMayPurge() { return false; } function paintConversationList() {} function filterConversations(r) { return r; }',
    'function conversationRowStatus() { return "active"; } function syncOpenAssignBar() {} function setReopenBarVisible() {}',
    'function setUnassignedMode() {} function visitorIsBrowsing() { return true; } function playNotifyEvent() {}',
    'function scrollMessagesToBottom() {}',
    SOURCE,
    'bindAgentRtPresence(realtimeClient);',
    // Most tests model a desk that is already settled; gate tests pass gateClosed.
    opts.gateClosed ? '' : 'openPresenceGate();',
  ].join('\n'), ctx, { filename: 'admin-chat-presence.js' });

  const desk = {
    ctx: ctx,
    /** What chats.php does when the inbox HTTP list lands (inbox/load.js). */
    loadList: function (rows) {
      const previous = ctx.lastConversations;
      ctx.lastConversations = rows.map(function (r) { return Object.assign({}, r); });
      ctx.lastConversations = ctx.mergeFresherVisitorPresence(ctx.lastConversations, previous);
    },
    /** What actions/open.js does when the agent clicks the chat. */
    open: function (cid) {
      ctx.selectedId = cid;
      const seed = ctx.wsPresenceByCid[cid] ? ctx.normalizeVisitorPresence(ctx.wsPresenceByCid[cid]) : null;
      ctx.setVisitorPresenceBadge(null, { force: true });
      vm.runInContext('livePresenceTs = 0; livePresenceSource = ""; lastPresenceStatusKey = ""; agentSawWidgetOpen = null;', ctx);
      if (seed) ctx.setVisitorPresenceBadge(seed, { source: 'ws', force: true });
      const row = ctx.lastConversations.find(function (r) { return r.id === cid; });
      if (row) ctx.applyPolledVisitorPresence(row);
    },
    ws: function (cid, presence) {
      handlers['visitor.presence']({ conversation_id: cid, visitor_presence: presence });
    },
    listStatus: function (cid) {
      const row = ctx.lastConversations.find(function (r) { return r.id === cid; });
      const p = row && ctx.normalizeVisitorPresence(row.visitor_presence);
      return p ? p.status : '';
    },
    headerStatus: function () {
      const m = /is-(\w+)/.exec(els['lc-visitor-presence-bar'].className);
      return m ? m[1] : '';
    },
  };
  return desk;
}

function row(cid, presence) {
  return { id: cid, status: 'active', visitor_presence: presence, visitor_left_site_at: presence.status === 'left' ? '2026-12-01 00:00:00' : null };
}

const active = function (ts) { return { status: 'active', widget_open: true, page_visible: true, presence_ts: ts }; };
const minimized = function (ts) { return { status: 'minimized', widget_open: false, page_visible: true, presence_ts: ts }; };
const left = function (ts) { return { status: 'left', widget_open: false, page_visible: false, left_site: true, presence_ts: ts }; };

function assertBoth(desk, cid, want, label) {
  assert.equal(desk.listStatus(cid), want, label + ': inbox row');
  assert.equal(desk.headerStatus(), want, label + ': header bar');
}

for (const skew of [0, 2 * MIN, -2 * MIN]) {
  test('admin clock ' + (skew / MIN) + ' min: visitor sends a message, then leaves → Left everywhere', function () {
    const desk = makeDesk({ adminSkew: skew });
    const cid = 501;
    const v0 = Date.now();
    desk.loadList([row(cid, active(v0))]);
    desk.open(cid);
    desk.ws(cid, active(v0 + 100));
    desk.ctx.noteVisitorMessaging(cid);
    desk.ws(cid, left(v0 + 5000));
    assertBoth(desk, cid, 'left', 'after Left');
  });

  test('admin clock ' + (skew / MIN) + ' min: minimize transcript line, then leaves → Left everywhere', function () {
    const desk = makeDesk({ adminSkew: skew });
    const cid = 502;
    const v0 = Date.now();
    desk.loadList([row(cid, active(v0))]);
    desk.open(cid);
    desk.ws(cid, minimized(v0 + 100));
    desk.ctx.syncBadgeFromPresenceLog('Visitor minimized the chat (still on website)', cid);
    desk.ws(cid, left(v0 + 5000));
    assertBoth(desk, cid, 'left', 'after Left');
  });
}

test('refresh, WS replay first then DB list still says on-site → Left in list and header', function () {
  const desk = makeDesk();
  const cid = 503;
  const t = Date.now();
  desk.ws(cid, left(t));
  desk.loadList([row(cid, active(t - 2000))]);
  desk.open(cid);
  assertBoth(desk, cid, 'left', 'replay then list');
});

test('refresh, WS replay first then DB list, chat not opened → inbox row says Left', function () {
  const desk = makeDesk();
  const cid = 510;
  const t = Date.now();
  desk.ws(cid, left(t));
  desk.loadList([row(cid, minimized(t - 2000))]);
  assert.equal(desk.listStatus(cid), 'left');
});

test('refresh, DB list first then WS replay Left → Left in list and header', function () {
  const desk = makeDesk();
  const cid = 504;
  const t = Date.now();
  desk.loadList([row(cid, active(t - 2000))]);
  desk.open(cid);
  desk.ws(cid, left(t));
  assertBoth(desk, cid, 'left', 'list then replay');
});

test('refresh after the visitor really came back → Active in list and header', function () {
  const desk = makeDesk();
  const cid = 505;
  const t = Date.now();
  desk.ws(cid, left(t));
  desk.loadList([row(cid, active(t + 3000))]);
  desk.open(cid);
  desk.ws(cid, active(t + 3000));
  assertBoth(desk, cid, 'active', 'returned');
});

test('20 refreshes with random arrival order always agree', function () {
  const t = Date.now();
  const outcomes = new Set();
  for (let i = 0; i < 20; i++) {
    const desk = makeDesk({ adminSkew: (i % 3 - 1) * MIN });
    const cid = 600 + i;
    const steps = [
      function () { desk.loadList([row(cid, minimized(t - 1500))]); },
      function () { desk.ws(cid, left(t)); },
    ];
    if (i % 2) steps.reverse();
    steps.forEach(function (s) { s(); });
    desk.open(cid);
    outcomes.add(desk.listStatus(cid) + '/' + desk.headerStatus());
  }
  assert.deepEqual(Array.from(outcomes), ['left/left']);
});

const away = function (ts) { return { status: 'away', widget_open: false, page_visible: false, presence_ts: ts }; };

for (const skew of [0, 5 * MIN, -5 * MIN]) {
  test('admin clock ' + (skew / MIN) + ' min: reload replays an old visitor message → stays Tab, no Active flash', function () {
    const desk = makeDesk({ adminSkew: skew });
    const cid = 701;
    const t = Date.now();
    desk.loadList([row(cid, away(t))]);
    desk.open(cid);
    const seen = [];
    const oldMsg = new Date(Date.now() - skew - 2 * MIN).toISOString();
    desk.ctx.noteVisitorMessaging(cid, null, oldMsg);
    seen.push(desk.listStatus(cid) + '/' + desk.headerStatus());
    desk.ctx.syncBadgeFromPresenceLog('Visitor returned to the tab', cid, oldMsg);
    seen.push(desk.listStatus(cid) + '/' + desk.headerStatus());
    desk.ws(cid, away(t));
    seen.push(desk.listStatus(cid) + '/' + desk.headerStatus());
    // Header stays blank until the first WS frame (WS owns live status); never Active.
    assert.ok(seen.every(function (s) { return s.indexOf('active') === -1; }), JSON.stringify(seen));
    assert.equal(seen[seen.length - 1], 'away/away');
  });

  test('admin clock ' + (skew / MIN) + ' min: page load with a stale DB status shows nothing until the live one, then only that', function () {
    const desk = makeDesk({ adminSkew: skew, gateClosed: true });
    const cid = 703;
    const t = Date.now();
    const seen = [];
    desk.loadList([row(cid, active(t - 60000))]);
    desk.open(cid);
    seen.push(desk.headerStatus());
    // First poll lands before the socket is up — the old code painted this stale Active.
    desk.ctx.applyPolledVisitorPresence(desk.ctx.lastConversations[0]);
    seen.push(desk.headerStatus());
    desk.ctx.__wsUp = true;
    desk.ws(cid, away(t));
    seen.push(desk.headerStatus());
    desk.ctx.openPresenceGate();
    seen.push(desk.headerStatus());
    assert.deepEqual(seen, ['', '', 'away', 'away']);
    assert.equal(desk.listStatus(cid), 'away');
  });

  test('admin clock ' + (skew / MIN) + ' min: no live frame at all → the stored status shows once the gate opens', function () {
    const desk = makeDesk({ adminSkew: skew, gateClosed: true });
    const cid = 704;
    desk.loadList([row(cid, minimized(Date.now()))]);
    desk.open(cid);
    assert.equal(desk.headerStatus(), '');
    desk.ctx.openPresenceGate();
    assertBoth(desk, cid, 'minimized', 'after gate');
  });

  test('admin clock ' + (skew / MIN) + ' min: live minimize line only for Active → Minimized (matches the saved one)', function () {
    const desk = makeDesk({ adminSkew: skew });
    const cid = 705;
    const t = Date.now();
    const lines = [];
    vm.runInContext('appendPresenceSystemMessage = function (p, from) { __lines.push(from + ">" + p.status); };', Object.assign(desk.ctx, { __lines: lines }));
    desk.loadList([row(cid, active(t))]);
    desk.open(cid);
    desk.ws(cid, active(t + 1));
    desk.ws(cid, minimized(t + 2));
    desk.ws(cid, away(t + 3));
    desk.ws(cid, minimized(t + 4));
    desk.ws(cid, minimized(t + 5));
    desk.ws(cid, active(t + 6));
    desk.ws(cid, minimized(t + 7));
    assert.deepEqual(lines, ['active>minimized', 'active>minimized']);
  });

  test('admin clock ' + (skew / MIN) + ' min: a fresh visitor message still clears Left', function () {
    const desk = makeDesk({ adminSkew: skew });
    const cid = 702;
    const t = Date.now();
    desk.loadList([row(cid, left(t))]);
    desk.open(cid);
    desk.ctx.noteVisitorMessaging(cid, null, new Date(Date.now() - skew - 2000).toISOString());
    assertBoth(desk, cid, 'active', 'fresh message');
  });
}
