'use strict';

/**
 * Traffic page: chat closed → row leaves "Chatting" from the WS frame alone
 * (no wait for the 30 s reconcile), and only the right rows change.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const src = fs.readFileSync(path.join(ROOT, 'assets/js/admin-traffic/04-admin-traffic.js'), 'utf8')
  + fs.readFileSync(path.join(ROOT, 'assets/js/admin-traffic/03-admin-traffic.js'), 'utf8');

function extractFn(name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing ' + name);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error('unbalanced ' + name);
}

function page(tab, rows) {
  const ctx = {
    activeTab: tab,
    allVisitors: rows,
    allSessionRows: [],
    seenOnSite: {},
    frozenSiteTime: {},
    bodyEl: { dataset: {} },
    paints: 0,
    window: {},
  };
  vm.createContext(ctx);
  vm.runInContext(['visitorKey', 'rowMatchesFrame', 'rowTimeSeconds', 'stampVisitTimer', 'rowHasOpenChat', 'landedFromClock',
    'trafficActivityLabel', 'applyChatEndedLocally', 'applyTrafficChangedLocally'].map(extractFn).join('\n')
    + ';function paintPage() { paints++; } this.apply = applyChatEndedLocally;'
    + 'this.frame = applyTrafficChangedLocally; this.secs = rowTimeSeconds;', ctx);
  return ctx;
}

const chatting = function (extra) {
  return Object.assign({
    visitor_id: 1, visitor_uid: 'u1', name: 'Ali', ip: '1.2.3.4', status: 'chatting',
    activity_label: 'Chatting', conversation_id: 50, chat_url: 'chats.php?id=50', agent_id: 3,
  }, extra || {});
};

test('chat ended flips the row to Browsing and keeps name/IP', function () {
  const ctx = page('all', [chatting()]);
  assert.equal(ctx.apply({ visitor_uid: 'u1', visitor_id: 1, presence: 'browsing', chat_ended: true, ended_conversation_id: 50 }), true);
  const row = ctx.allVisitors[0];
  assert.equal(row.status, 'browsing');
  assert.equal(row.activity_label, 'Browsing');
  assert.equal(row.conversation_id, null);
  assert.equal(row.chat_url, null);
  assert.equal(row.name, 'Ali');
  assert.equal(row.ip, '1.2.3.4');
  assert.equal(ctx.paints, 1);
});

test('visitor already gone → Left website', function () {
  const ctx = page('all', [chatting()]);
  ctx.apply({ visitor_uid: 'u1', presence: 'left', chat_ended: true, ended_conversation_id: 50 });
  assert.equal(ctx.allVisitors[0].status, 'left');
});

test('a newer chat on the row is not undone by the old close', function () {
  const ctx = page('all', [chatting({ conversation_id: 77 })]);
  assert.equal(ctx.apply({ visitor_uid: 'u1', presence: 'browsing', chat_ended: true, ended_conversation_id: 50 }), false);
  assert.equal(ctx.allVisitors[0].status, 'chatting');
});

const browsing = function (extra) {
  return Object.assign({
    visitor_id: 5, visitor_uid: 'u5', name: 'Sara', ip: '5.6.7.8', status: 'browsing',
    activity_label: 'Browsing', conversation_id: null, time_on_pages_seconds: 100,
  }, extra || {});
};

test('page hop of a visitor in chat keeps Chatting and the real name', function () {
  const ctx = page('all', [chatting()]);
  ctx.frame({ visitor_uid: 'u1', visitor_id: 1, presence: 'browsing', page_path: '/pricing', time_on_pages_seconds: 70 });
  const row = ctx.allVisitors[0];
  assert.equal(row.status, 'chatting');
  assert.equal(row.conversation_id, 50);
  assert.equal(row.name, 'Ali');
  assert.equal(row.page_path, '/pricing');
});

test('visitor in chat closes the site → "Chatting (left website)" and the clock stops', async function () {
  const ctx = page('all', [chatting({ time_on_pages_seconds: 30 })]);
  ctx.frame({ visitor_uid: 'u1', presence: 'left', time_on_pages_seconds: 42 });
  const row = ctx.allVisitors[0];
  assert.equal(row.status, 'chatting');
  assert.equal(row.activity_label, 'Chatting (left website)');
  await new Promise(function (r) { setTimeout(r, 1100); });
  assert.equal(ctx.secs(row), 42, 'frozen');
});

test('browsing → left freezes; return as a new visit restarts from 0', async function () {
  const ctx = page('all', [browsing()]);
  ctx.frame({ visitor_uid: 'u5', presence: 'left', time_on_pages_seconds: 130 });
  assert.equal(ctx.allVisitors[0].status, 'left');
  assert.equal(ctx.secs(ctx.allVisitors[0]), 130);
  ctx.frame({ visitor_uid: 'u5', presence: 'browsing', time_on_pages_seconds: 0 });
  const row = ctx.allVisitors[0];
  assert.equal(row.status, 'browsing');
  assert.equal(ctx.secs(row), 0);
  await new Promise(function (r) { setTimeout(r, 1100); });
  assert.ok(ctx.secs(row) >= 1, 'ticking again');
});

test('frame without a clock carries the running time on (no jump back)', async function () {
  const ctx = page('all', [browsing()]);
  ctx.frame({ visitor_uid: 'u5', presence: 'browsing', time_on_pages_seconds: 100 });
  await new Promise(function (r) { setTimeout(r, 1100); });
  ctx.frame({ visitor_uid: 'u5', presence: 'chatting', conversation_id: 9 });
  const row = ctx.allVisitors[0];
  assert.equal(row.status, 'chatting');
  assert.equal(row.conversation_id, 9);
  assert.equal(row.name, 'Sara', 'slim frame keeps the name');
  assert.ok(ctx.secs(row) >= 101, 'kept counting from ' + ctx.secs(row));
});

test('return as a new visit is a new row; the old visit stays Left with its frozen time', async function () {
  const ctx = page('all', [browsing({ visit_key: '5-1000' })]);
  ctx.frame({ visitor_uid: 'u5', visitor_id: 5, visit_key: '5-1000', presence: 'left', time_on_pages_seconds: 130 });
  ctx.frame({ visitor_uid: 'u5', visitor_id: 5, visit_key: '5-2000', presence: 'browsing', time_on_pages_seconds: 0 });
  assert.equal(ctx.allVisitors.length, 2);
  const [fresh, old] = ctx.allVisitors;
  assert.equal(fresh.visit_key, '5-2000');
  assert.equal(fresh.status, 'browsing');
  assert.equal(fresh.name, 'Sara', 'identity carried over from the old row');
  assert.equal(old.visit_key, '5-1000');
  assert.equal(old.status, 'left');
  await new Promise(function (r) { setTimeout(r, 1100); });
  assert.equal(ctx.secs(old), 130, 'old visit stays frozen');
  assert.ok(ctx.secs(fresh) >= 1, 'new visit ticks from 0');
});

test('landed at: a new visit row gets its own landing time, the left visit keeps its own', function () {
  const oldLanded = '2026-12-02T09:00:00.000Z';
  const ctx = page('all', [browsing({ visit_key: '5-1000', landed_at: oldLanded })]);
  ctx.frame({ visitor_uid: 'u5', visitor_id: 5, visit_key: '5-1000', presence: 'left', time_on_pages_seconds: 130 });
  ctx.frame({ visitor_uid: 'u5', visitor_id: 5, visit_key: '5-2000', presence: 'browsing', time_on_pages_seconds: 4 });
  const [fresh, old] = ctx.allVisitors;
  assert.equal(old.landed_at, oldLanded);
  assert.ok(Math.abs(Date.parse(fresh.landed_at) - (Date.now() - 4000)) < 2000);
});

test('landed at: a page hop in the same visit keeps the API landing time', function () {
  const landed = new Date(Date.now() - 140 * 1000).toISOString();
  const ctx = page('all', [browsing({ visit_key: '5-1000', landed_at: landed })]);
  ctx.frame({ visitor_uid: 'u5', visitor_id: 5, visit_key: '5-1000', presence: 'browsing', page_path: '/b', time_on_pages_seconds: 140 });
  assert.equal(ctx.allVisitors[0].landed_at, landed);
});

test('landed at cell shows the full time, or a dash when unknown', function () {
  const escSrc = fs.readFileSync(path.join(ROOT, 'assets/js/admin-traffic/01-admin-traffic.js'), 'utf8');
  const escFn = escSrc.slice(escSrc.indexOf('function esc('), escSrc.indexOf('function countryCodeFromRow('));
  const ctx = {
    window: { LCTime: { toIso: function (s) { return new Date(s).toISOString(); }, formatClock: function () { return '02 Dec 2026, 6:10:05 AM'; } } },
  };
  vm.createContext(ctx);
  vm.runInContext(escFn + extractFn('landedCell') + ';this.cell = landedCell;', ctx);
  assert.match(ctx.cell({ landed_at: '2026-12-02T11:10:05.000Z' }), /data-timestamp="2026-12-02T11:10:05\.000Z">02 Dec 2026, 6:10:05 AM</);
  assert.match(ctx.cell({}), /lc-traffic-muted/);
});

test('same visit (reload) updates the same row', function () {
  const ctx = page('all', [browsing({ visit_key: '5-1000' })]);
  ctx.frame({ visitor_uid: 'u5', visitor_id: 5, visit_key: '5-1000', presence: 'browsing', page_path: '/b', time_on_pages_seconds: 140 });
  assert.equal(ctx.allVisitors.length, 1);
  assert.equal(ctx.allVisitors[0].page_path, '/b');
});

test('chat ended for the new visit leaves the old visit row alone', function () {
  const ctx = page('all', [chatting({ visit_key: '1-2000' }), Object.assign(chatting({ visit_key: '1-1000' }), { status: 'left', conversation_id: null })]);
  ctx.apply({ visitor_uid: 'u1', visitor_id: 1, visit_key: '1-2000', presence: 'browsing', chat_ended: true, ended_conversation_id: 50 });
  assert.equal(ctx.allVisitors[0].status, 'browsing');
  assert.equal(ctx.allVisitors[1].status, 'left');
});

test('Chatting tab drops the row; other visitors untouched', function () {
  const other = chatting({ visitor_id: 2, visitor_uid: 'u2', conversation_id: 60 });
  const ctx = page('chatting', [chatting(), other]);
  ctx.apply({ visitor_uid: 'u1', presence: 'browsing', chat_ended: true, ended_conversation_id: 50 });
  assert.equal(ctx.allVisitors.length, 1);
  assert.equal(ctx.allVisitors[0].visitor_uid, 'u2');
  assert.equal(ctx.allVisitors[0].status, 'chatting');
});

test('supervise click changes the paint key so the button repaints', function () {
  const ctx = { supervisingIds: {}, openMetaId: 0 };
  vm.createContext(ctx);
  vm.runInContext(['visitorKey', 'trafficRowPaintKey'].map(extractFn).join('\n') + ';this.key = trafficRowPaintKey;', ctx);
  const row = chatting();
  const before = ctx.key(row);
  ctx.supervisingIds[50] = true;
  assert.notEqual(ctx.key(row), before);
  assert.notEqual(ctx.key(Object.assign({}, row, { is_supervising: true })), before);
  assert.notEqual(ctx.key(Object.assign({}, row, { agent_id: 9 })), before);
});

test('current page cell shows the path, the site, and links the real URL', function () {
  const escSrc = fs.readFileSync(path.join(ROOT, 'assets/js/admin-traffic/01-admin-traffic.js'), 'utf8');
  const escFn = escSrc.slice(escSrc.indexOf('function esc('), escSrc.indexOf('function countryCodeFromRow('));
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(escFn + extractFn('pageCell') + ';this.cell = pageCell;', ctx);
  const html = ctx.cell({ page_url: 'https://www.marketingandpublishinghousellc.com/lp/book-publishers/?gclid=1"x' });
  assert.match(html, /href="https:\/\/www\.marketingandpublishinghousellc\.com\/lp\/book-publishers\/\?gclid=1&quot;x"/);
  assert.match(html, />\/lp\/book-publishers\/\?gclid=1&quot;x<\/a>/);
  assert.match(html, /<span class="lc-traffic-ip">marketingandpublishinghousellc\.com<\/span>/);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.match(ctx.cell({ page_url: 'https://kdpbookpub.com' }), />\/<\/a>/);
  assert.doesNotMatch(ctx.cell({ page_url: 'javascript:alert(1)' }), /href=/);
  assert.match(ctx.cell({}), /lc-traffic-muted/);
});
