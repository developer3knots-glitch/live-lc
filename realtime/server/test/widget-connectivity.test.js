'use strict';

/**
 * New / mobile visitor connectivity:
 *  - realtime lib loader waits for window.LCRealtime (thin loader onload race)
 *  - CGNAT / host STUN candidates are not a public IPv4
 *  - socket down → HTTP send + HTTP catch-up instead of silently losing messages
 *  - server identity IP prefers the IPv4 the server saw
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..', '..');
const read = function (rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); };

/** Source of `function name(...) {...}` by brace matching. */
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing ' + name);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced ' + name);
}

const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

test('loadRealtimeScript waits for window.LCRealtime, not the thin loader onload', async function () {
  const src = read('widget/src/realtime/connection/01-connection.js');
  const block = src.slice(src.indexOf('var realtimeLibWaiters'), src.indexOf('function onVisitorRealtimeConnected'));
  const appended = [];
  const ctx = {
    window: {},
    siteUrl: 'https://lc.test',
    setInterval: setInterval,
    clearInterval: clearInterval,
    setTimeout: setTimeout,
    document: {
      querySelector: function () { return appended.length ? appended[appended.length - 1] : null; },
      createElement: function () { return { setAttribute: function () {}, parentNode: null }; },
      head: { appendChild: function (el) { appended.push(el); } },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(block + '\n;this.load = loadRealtimeScript;', ctx);

  const calls = [];
  ctx.load(function () { calls.push(['a', !!ctx.window.LCRealtime]); });
  ctx.load(function () { calls.push(['b', !!ctx.window.LCRealtime]); });
  assert.equal(appended.length, 1, 'one script tag for concurrent callers');
  // Thin loader "loaded" — bundle not executed yet.
  if (typeof appended[0].onload === 'function') appended[0].onload();
  await sleep(120);
  assert.deepEqual(calls, [], 'no callback before the library exists');

  ctx.window.LCRealtime = { create: function () {} };
  await sleep(120);
  assert.deepEqual(calls, [['a', true], ['b', true]]);

  ctx.load(function () { calls.push(['c', true]); });
  assert.equal(calls.length, 3, 'already loaded → immediate');
  assert.equal(appended.length, 1);
});

test('isPublicIpv4 rejects carrier NAT and special ranges', function () {
  const src = read('widget/src/chat/ui/01-ui.js');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(extractFn(src, 'isPublicIpv4') + ';this.f = isPublicIpv4;', ctx);
  for (const ip of ['100.64.0.1', '100.100.5.5', '100.127.255.254', '10.1.1.1', '192.168.0.2', '172.20.1.1', '169.254.1.1', '198.18.0.1', '224.0.0.1']) {
    assert.equal(ctx.f(ip), false, ip);
  }
  for (const ip of ['100.63.1.1', '100.128.0.1', '8.8.8.8', '39.45.1.2']) {
    assert.equal(ctx.f(ip), true, ip);
  }
});

test('STUN only trusts srflx candidates', async function () {
  const src = read('widget/src/chat/ui/02-ui.js');
  let pc = null;
  function FakePC() { pc = this; }
  FakePC.prototype.createDataChannel = function () {};
  FakePC.prototype.createOffer = function () { return Promise.resolve({}); };
  FakePC.prototype.setLocalDescription = function () { return Promise.resolve(); };
  FakePC.prototype.close = function () {};
  const ctx = { window: { RTCPeerConnection: FakePC }, setTimeout: setTimeout, Promise: Promise };
  vm.createContext(ctx);
  vm.runInContext(
    extractFn(read('widget/src/chat/ui/01-ui.js'), 'isPublicIpv4') + ';' +
    extractFn(src, 'captureIpv4ByStun') + ';this.stun = captureIpv4ByStun;', ctx);
  const found = [];
  ctx.stun(function (ip) { found.push(ip); });
  pc.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 2122260223 39.45.10.20 50000 typ host generation 0' } });
  assert.deepEqual(found, [], 'host candidate ignored even if it looks public');
  pc.onicecandidate({ candidate: { candidate: 'candidate:2 1 udp 1686052607 111.88.1.2 40000 typ srflx raddr 100.70.1.1 rport 50000' } });
  assert.deepEqual(found, ['111.88.1.2']);
});

test('HTTP message sync is only blocked while the visitor socket is live', function () {
  const src = read('widget/src/boot/01-boot.js');
  const ctx = { LC_WS_ONLY: true, live: false };
  vm.createContext(ctx);
  vm.runInContext('function isVisitorWsLive() { return live; }\n' + extractFn(src, 'blockHttpMessageSync') + ';this.f = blockHttpMessageSync;', ctx);
  assert.equal(ctx.f(), false, 'socket down → HTTP catch-up allowed');
  ctx.live = true;
  assert.equal(ctx.f(), true, 'socket live → WS owns delivery');
});

test('safety sync polls on an interval while disconnected and stops once live', async function () {
  const src = read('widget/src/screens/05-screens.js');
  const ctx = {
    conversationId: 12, chatClosed: false, realtimeClient: null, safetySyncTimer: null,
    live: false, catchups: 0,
    document: { hidden: false },
    setInterval: function (fn) { return setInterval(fn, 10); },
    clearInterval: clearInterval,
  };
  vm.createContext(ctx);
  vm.runInContext(
    'function isVisitorWsLive() { return live; }\n' +
    'function scheduleCatchupSync() { catchups += 1; }\n' +
    extractFn(src, 'stopSafetySync') + '\n' +
    extractFn(src, 'startSafetySyncWhileDisconnected') + ';this.start = startSafetySyncWhileDisconnected;', ctx);
  ctx.start();
  await sleep(60);
  assert.ok(ctx.catchups >= 2, 'repeated catch-up while down, got ' + ctx.catchups);
  ctx.live = true;
  await sleep(30);
  const after = ctx.catchups;
  await sleep(40);
  assert.equal(ctx.catchups, after, 'stopped once live');
  assert.equal(ctx.safetySyncTimer, null);
});

function loadSend(opts) {
  const src = read('widget/src/chat/send/01-send.js');
  const fetches = [];
  const ctx = {
    conversationId: 77, visitorUid: 'v_1', chatToken: 'tok', brandKey: 'bk', publicIpv4: '',
    siteUrl: 'https://lc.test', visitorSendPending: {}, finished: [], failed: [],
    wsOpenAfter: opts.wsOpenAfter, attempts: 0,
    realtimeClient: {
      publishClientEvent: function () {
        ctx.attempts += 1;
        return ctx.wsOpenAfter > 0 && ctx.attempts >= ctx.wsOpenAfter;
      },
    },
    getStoredChatToken: function () { return ''; },
    readHoneypotField: function () { return ''; },
    apiHeaders: function (h) { return h || {}; },
    loadRealtimeScript: function (cb) { cb(); },
    initVisitorRealtime: function () {},
    refreshChatToken: function () { return Promise.resolve(); },
    finishVisitorSend: function (data, tempId) { ctx.finished.push([tempId, data]); },
    failVisitorSendLocal: function (tempId) { ctx.failed.push(tempId); },
    fetch: function (url, init) {
      fetches.push({ url: url, body: JSON.parse(init.body) });
      return Promise.resolve({ json: function () { return Promise.resolve({ success: true, message_id: 501, status: 'waiting' }); } });
    },
    setInterval: function (fn) { return setInterval(fn, 1); },
    clearInterval: clearInterval,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    JSON: JSON,
    Promise: Promise,
  };
  vm.createContext(ctx);
  vm.runInContext(
    extractFn(src, 'publishVisitorMessage') + '\n' +
    extractFn(src, 'handleVisitorMessageResult') + '\n' +
    extractFn(src, 'postVisitorMessage') + ';this.post = postVisitorMessage;', ctx);
  return { ctx: ctx, fetches: fetches };
}

test('send falls back to HTTP when the socket never opens', async function () {
  const h = loadSend({ wsOpenAfter: 0 });
  h.ctx.post('hello', 't1', false, null, false);
  await sleep(800);
  assert.equal(h.fetches.length, 1);
  assert.match(h.fetches[0].url, /\/api\/visitor-send\.php$/);
  assert.equal(h.fetches[0].body.message, 'hello');
  assert.equal(h.fetches[0].body.conversation_id, 77);
  assert.equal(h.fetches[0].body.chat_token, 'tok');
  assert.equal(h.ctx.finished.length, 1);
  assert.equal(h.ctx.finished[0][0], 't1');
  assert.equal(h.ctx.finished[0][1].message_id, 501);
  assert.deepEqual(h.ctx.failed, []);
});

test('send never double-posts when the socket opens late', async function () {
  const h = loadSend({ wsOpenAfter: 5 });
  h.ctx.post('hi', 't2', false, null, false);
  await sleep(800);
  assert.equal(h.fetches.length, 0, 'published on WS → no HTTP copy');
  assert.ok(h.ctx.visitorSendPending.t2, 'awaiting WS result');
  clearTimeout(h.ctx.visitorSendPending.t2.timer);
});

function php(code) {
  return execFileSync('php', ['-r', code], { cwd: ROOT, encoding: 'utf8' }).trim();
}

const PHP_BOOT = "require 'includes/security/01-part.php'; require 'includes/security/04-part.php';";

test('server identity IP prefers the IPv4 it saw over the browser report', function () {
  const out = php(PHP_BOOT + `
    $_SERVER['HTTP_CF_CONNECTING_IP'] = '39.45.10.20';
    $a = lc_identity_visitor_ip(['public_ipv4' => '111.88.1.2']);
    $_SERVER['HTTP_CF_CONNECTING_IP'] = '2400:adc5:1:2::5';
    $b = lc_identity_visitor_ip(['public_ipv4' => '111.88.1.2']);
    $c = lc_identity_visitor_ip([]);
    $d = lc_identity_visitor_ip(['public_ipv4' => '100.70.1.1']);
    echo json_encode([$a, $b, $c, $d]);
  `);
  const [a, b, c, d] = JSON.parse(out);
  assert.deepEqual(a, { ip: '39.45.10.20', authoritative: true, from_browser: false });
  assert.deepEqual(b, { ip: '111.88.1.2', authoritative: true, from_browser: true });
  assert.deepEqual(c, { ip: '2400:adc5:1:2::5', authoritative: false, from_browser: false });
  assert.equal(d.authoritative, false, 'CGNAT report is not an identity');
});

test('IP rotation uid is deterministic per (old uid, new IP) so parallel requests share one row', function () {
  const out = php(PHP_BOOT + ` require 'includes/ip-resume/01-part.php';
    $v = ['id' => 0, 'ip_address' => '39.45.10.20'];
    $a = lc_visitor_for_current_ip($v, 'v_old_1', '111.88.1.2', true);
    $b = lc_visitor_for_current_ip($v, 'v_old_1', '111.88.1.2', true);
    $c = lc_visitor_for_current_ip($v, 'v_old_1', '111.88.9.9', true);
    $d = lc_visitor_for_current_ip($v, 'v_old_2', '111.88.1.2', true);
    $same = lc_visitor_for_current_ip($v, 'v_old_1', '39.45.10.20', true);
    $v6 = lc_visitor_for_current_ip($v, 'v_old_1', '2400:adc5:1:2::5', false);
    echo json_encode([$a, $b, $c, $d, $same, $v6]);
  `);
  const [a, b, c, d, same, v6] = JSON.parse(out);
  assert.equal(a.rotated, true);
  assert.equal(a.visitor_uid, b.visitor_uid, 'same browser + same new IP → same uid');
  assert.notEqual(a.visitor_uid, c.visitor_uid, 'different IP → different visit');
  assert.notEqual(a.visitor_uid, d.visitor_uid, 'different browser → different visit');
  assert.match(a.visitor_uid, /^v_[0-9a-f]{16}_[0-9a-f]{6}$/);
  assert.equal(same.rotated, false);
  assert.equal(v6.rotated, false, 'non-authoritative IPv6 view never rotates');
});

test('widget boots and keeps one uid when localStorage throws (cookie fallback)', function () {
  const src = read('widget/src/boot/01-boot.js');
  const start = src.indexOf("var STORAGE_KEY = 'lc_visitor_uid_'");
  const end = src.indexOf('storeVisitorUid(visitorUid);', start) + 'storeVisitorUid(visitorUid);'.length;
  const block = src.slice(start, end);
  const throwing = { getItem: function () { throw new Error('SecurityError'); }, setItem: function () { throw new Error('SecurityError'); } };
  const doc = { cookie: '' };
  function boot() {
    const ctx = { brandKey: 'bk', localStorage: throwing, document: doc, Date: Date, Math: Math, RegExp: RegExp, encodeURIComponent: encodeURIComponent, decodeURIComponent: decodeURIComponent };
    vm.createContext(ctx);
    vm.runInContext(block + ';this.uid = visitorUid;', ctx);
    return ctx.uid;
  }
  const first = boot();
  assert.match(first, /^v_\d+_[a-z0-9]+$/);
  // emulate the browser cookie jar keeping only name=value
  doc.cookie = doc.cookie.split(';')[0];
  assert.equal(boot(), first, 'next page load reuses the same uid');
});

test('chatStore falls back to memory when sessionStorage is blocked', function () {
  const src = read('widget/src/dom/03-dom.js');
  const ctx = { window: {} };
  Object.defineProperty(ctx.window, 'sessionStorage', { get: function () { throw new Error('SecurityError'); } });
  vm.createContext(ctx);
  vm.runInContext('var chatStoreSafe = null;\n' + extractFn(src, 'chatStore') + ';this.s = chatStore();', ctx);
  ctx.s.setItem('k', 5);
  assert.equal(ctx.s.getItem('k'), '5');
  ctx.s.removeItem('k');
  assert.equal(ctx.s.getItem('k'), null);
});

test('visitor endpoints rate-limit per browser, not a shared NAT IP', function () {
  const pv = read('api/visitor-pageview.php');
  assert.match(pv, /'uid:' \. substr\(\$visitorUid, 0, 80\) \. ':pageview', 120, 60/);
  assert.match(pv, /'ip:' \. \$ip \. ':pageview', 3000, 60/);
  assert.match(read('api/visitor-presence.php'), /'uid:' \. substr\(\$visitorUid, 0, 80\) \. ':presence', 240, 60/);
  assert.doesNotMatch(pv, /lc_reuse_recent_same_browser\(/, 'no cross-device merge by IP + user agent');
  assert.doesNotMatch(read('api/widget-init.php'), /lc_reuse_recent_same_browser\(/);
});

test('lc_valid_public_ipv4 rejects carrier NAT', function () {
  const out = php(PHP_BOOT + `echo json_encode([lc_valid_public_ipv4('100.64.0.1'), lc_valid_public_ipv4('100.127.9.9'), lc_valid_public_ipv4('100.63.0.1'), lc_valid_public_ipv4('8.8.8.8')]);`);
  assert.deepEqual(JSON.parse(out), [null, null, '100.63.0.1', '8.8.8.8']);
});
