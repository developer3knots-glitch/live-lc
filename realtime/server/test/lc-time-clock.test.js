'use strict';

/**
 * LCTime clock sync: a server (or device) clock that is off must not make a message
 * sent just now read "1 hr ago" or show the wrong time.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DIR = path.join(__dirname, '..', '..', '..', 'assets', 'js', 'lc-time');
const SRC = fs.readdirSync(DIR).filter(function (f) { return /\.js$/.test(f); }).sort()
  .map(function (f) { return fs.readFileSync(path.join(DIR, f), 'utf8'); }).join('\n');
const HOUR = 3600 * 1000;

function load(opts) {
  opts = opts || {};
  const store = opts.store || {};
  const calls = [];
  const win = {
    localStorage: {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem: function (k, v) { store[k] = String(v); },
    },
  };
  const ctx = {
    window: win,
    Date: Date,
    Math: Math,
    JSON: JSON,
    Number: Number,
    String: String,
    Set: Set,
    setInterval: function () { return 1; },
    document: { currentScript: { src: 'https://chat.example.com/assets/js/lc-time-bundle.php?v=43' } },
    fetch: function (url) {
      calls.push(url);
      if (!opts.serverNowMs) return new Promise(function () {});
      return Promise.resolve({ json: function () { return Promise.resolve({ now_ms: opts.serverNowMs() }); } });
    },
  };
  ctx.window.document = ctx.document;
  vm.createContext(ctx);
  vm.runInContext(SRC.replace(/typeof window !== 'undefined' \? window : this/, 'window'), ctx);
  return { LCTime: win.LCTime, calls: calls, store: store };
}

function settle() { return new Promise(function (r) { setTimeout(r, 0); }); }

test('server clock 1 hour behind: a message stamped just now reads "Just now" at the real time', async function () {
  const t = load({ serverNowMs: function () { return Date.now() - HOUR; } });
  await settle();
  assert.deepEqual(t.calls, ['https://chat.example.com/api/time.php']);
  const stamped = new Date(Date.now() - HOUR).toISOString();
  assert.equal(t.LCTime.formatRelative(stamped), 'Just now');
  const unsynced = load({});
  assert.equal(t.LCTime.formatAbsolute(stamped), unsynced.LCTime.formatAbsolute(new Date()));
  // Locally-made bubbles use the server timeline too, so they don't jump on confirm.
  assert.ok(Math.abs(Date.parse(t.LCTime.nowIso()) - (Date.now() - HOUR)) < 3000);
});

test('device clock 1 hour ahead: fresh messages still read "Just now"', async function () {
  const t = load({ serverNowMs: function () { return Date.now() - HOUR; } });
  await settle();
  const sentByServer = new Date(Date.now() - HOUR - 5 * 60 * 1000).toISOString();
  assert.equal(t.LCTime.formatRelative(sentByServer), '5 min ago');
});

test('clocks in step (within 2 s): nothing is shifted', async function () {
  const t = load({ serverNowMs: function () { return Date.now() + 800; } });
  await settle();
  const iso = new Date(Date.now() - 2 * HOUR).toISOString();
  assert.equal(t.LCTime.formatRelative(iso), '2 hr ago');
  assert.equal(t.LCTime.formatClock(iso), t.LCTime.formatClock(new Date(Date.parse(iso))));
});

test('cached offset is reused without another request', async function () {
  const store = {};
  const first = load({ store: store, serverNowMs: function () { return Date.now() - HOUR; } });
  await settle();
  const cached = JSON.parse(store.lc_clock_offset_v1);
  assert.ok(Math.abs(cached.o + HOUR) < 3000);
  assert.equal(cached.b, 'https://chat.example.com');
  assert.equal(first.calls.length, 1);

  const second = load({ store: store });
  assert.equal(second.calls.length, 0);
  assert.equal(second.LCTime.formatRelative(new Date(Date.now() - HOUR).toISOString()), 'Just now');
});
