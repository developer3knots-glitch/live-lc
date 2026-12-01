'use strict';

/**
 * Widget entry screen: "sometimes Let's chat, sometimes composer".
 * Loads widget/src/chat/screen.js in a vm and checks the decision rules and the
 * single screen-switch point (setScreen).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'widget', 'src', 'chat', 'screen.js'), 'utf8');

function load(opts) {
  opts = opts || {};
  const classes = new Set();
  const attrs = {};
  const panel = {
    classList: {
      add: function (c) { classes.add(c); },
      remove: function (c) { classes.delete(c); },
      contains: function (c) { return classes.has(c); },
    },
    setAttribute: function (k, v) { attrs[k] = v; },
    offsetWidth: 1,
  };
  const enters = [];
  const origAdd = panel.classList.add;
  panel.classList.add = function (c) {
    if (c === 'lcw-screen-enter') enters.push(Date.now());
    origAdd(c);
  };
  const input = { value: opts.draft || '' };
  const logs = [];
  const ctx = {
    window: {
      location: { search: opts.debug ? '?lc_debug=1' : '' },
      localStorage: null,
      requestAnimationFrame: function (fn) { return setTimeout(fn, 0); },
    },
    document: {
      getElementById: function (id) {
        if (id === 'lc-panel') return panel;
        if (id === 'lc-input') return input;
        return null;
      },
    },
    console: { info: function (m) { logs.push(m); } },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    Promise: Promise,
    widgetRevealed: opts.revealed !== false,
  };
  ctx.window.console = ctx.console;
  vm.createContext(ctx);
  vm.runInContext(SRC + '\n;this.__api = { decideEntryScreen, setScreen, isEntry: function () { return entryComposerShowing; }, current: function () { return currentScreen; }, log: function () { return screenLog; }, composerHasDraft };', ctx);
  return { api: ctx.__api, attrs: attrs, enters: enters, logs: logs, input: input, ctx: ctx };
}

const tick = function () { return new Promise(function (r) { setTimeout(r, 20); }); };

function base(extra) {
  return Object.assign({
    agentsOnline: 2,
    forceNew: false,
    routed: false,
    composerActive: false,
    bootHold: false,
    initInFlight: false,
    openConvId: 0,
    storedConvId: 0,
    pendingResumeId: 0,
    serverLiveId: 0,
    serverLiveStatus: '',
    uidRotated: false,
    awayThanksId: 0,
    prechatEnabled: false,
    identityKnown: false,
  }, extra || {});
}

const { api: decideApi } = load();
const decide = function (extra) { return decideApi.decideEntryScreen(base(extra)); };

test('new visitor → composer (no Let\'s chat step)', function () {
  assert.equal(decide().screen, 'composer');
});

test('incognito / new IP (rotated identity) → same screen as any new visitor', function () {
  const normal = decide();
  const rotated = decide({ uidRotated: true });
  assert.equal(rotated.screen, normal.screen);
  assert.equal(rotated.dropIdentity, true);
});

test('rotated identity never resumes the previous identity\'s thread', function () {
  const d = decide({ uidRotated: true, serverLiveId: 77, serverLiveStatus: 'closed' });
  assert.equal(d.screen, 'composer');
  assert.equal(d.dropIdentity, true);
});

test('pre-chat form: unknown visitor → prechat, known visitor → composer (rotated or not)', function () {
  assert.equal(decide({ prechatEnabled: true }).screen, 'prechat');
  assert.equal(decide({ prechatEnabled: true, uidRotated: true }).screen, 'prechat');
  assert.equal(decide({ prechatEnabled: true, identityKnown: true }).screen, 'composer');
  assert.equal(decide({ prechatEnabled: true, identityKnown: true, uidRotated: true }).screen, 'composer');
});

test('nobody online → away form; offline message already sent → thanks', function () {
  assert.equal(decide({ agentsOnline: 0 }).screen, 'away');
  assert.equal(decide({ agentsOnline: 0, uidRotated: true }).screen, 'away');
  assert.equal(decide({ agentsOnline: 0, awayThanksId: 9, serverLiveId: 9, serverLiveStatus: 'waiting' }).screen, 'away-thanks');
  // Agents back online: thanks no longer applies.
  assert.equal(decide({ awayThanksId: 9, serverLiveId: 9, serverLiveStatus: 'waiting' }).screen, 'chat');
});

test('offline but a waiting/active thread exists → open it so the agent can join', function () {
  const d = decide({ agentsOnline: 0, serverLiveId: 5, serverLiveStatus: 'waiting' });
  assert.equal(d.screen, 'chat');
  assert.equal(d.resumeId, 5);
});

test('reload with this tab\'s chat → resume it', function () {
  const d = decide({ storedConvId: 41 });
  assert.equal(d.screen, 'chat');
  assert.equal(d.resumeId, 41);
  assert.ok(!d.quiet);
});

test('server thread: active/waiting/closed open the thread; other status reopens quietly', function () {
  ['active', 'waiting', 'closed'].forEach(function (st) {
    const d = decide({ serverLiveId: 8, serverLiveStatus: st });
    assert.equal(d.screen, 'chat', st);
    assert.equal(d.fromServer, true, st);
  });
  const q = decide({ serverLiveId: 8, serverLiveStatus: 'missed' });
  assert.equal(q.screen, 'chat');
  assert.equal(q.quiet, true);
});

test('late settings / page-view responses never re-route an engaged visitor', function () {
  assert.equal(decide({ routed: true, uidRotated: true }).screen, 'keep');
  assert.equal(decide({ composerActive: true, uidRotated: true }).screen, 'keep');
  assert.equal(decide({ bootHold: true }).screen, 'keep');
  assert.equal(decide({ initInFlight: true }).screen, 'keep');
  assert.equal(decide({ pendingResumeId: 3 }).screen, 'keep');
});

test('Start a new chat → fresh composer (or form when identity unknown / offline)', function () {
  assert.equal(decide({ forceNew: true }).screen, 'composer-new');
  assert.equal(decide({ forceNew: true, prechatEnabled: true }).screen, 'prechat');
  assert.equal(decide({ forceNew: true, agentsOnline: 0 }).screen, 'away');
});

test('same inputs → same screen every time', function () {
  const s = { uidRotated: true, serverLiveId: 3, serverLiveStatus: 'active' };
  const first = decide(s).screen;
  for (let i = 0; i < 20; i++) assert.equal(decide(s).screen, first);
});

test('setScreen: passing through a screen in one tick logs only where it lands', async function () {
  const w = load({ debug: true });
  w.api.setScreen('prechat', 'pre-chat form');
  w.api.setScreen('away', 'no agent online');
  await tick();
  const log = w.api.log();
  assert.equal(log.length, 1);
  assert.equal(log[0].from, '');
  assert.equal(log[0].to, 'away');
  assert.equal(w.attrs['data-lc-screen'], 'away');
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0], /\[lc-screen\] - -> away \(no agent online\)/);
});

test('setScreen: same screen again is a no-op', async function () {
  const w = load();
  w.api.setScreen('composer', 'new visitor');
  await tick();
  assert.equal(w.api.setScreen('composer', 'again'), false);
  await tick();
  assert.equal(w.api.log().length, 1);
});

test('entry composer counts as a replaceable landing only while it is showing', function () {
  const w = load();
  w.api.setScreen('composer', 'new visitor');
  assert.equal(w.api.isEntry(), true);
  w.api.setScreen('chat', 'first message sent');
  assert.equal(w.api.isEntry(), false);
  w.api.setScreen('composer-new', 'start a new chat');
  assert.equal(w.api.isEntry(), false);
});

test('fade plays once per family change, not between composer and chat', async function () {
  const w = load();
  w.api.setScreen('composer', 'new visitor');
  await tick();
  assert.equal(w.enters.length, 0, 'first paint does not animate');
  w.api.setScreen('chat', 'first message sent');
  await tick();
  assert.equal(w.enters.length, 0, 'composer → chat is the same screen family');
  w.api.setScreen('prechat', 'x');
  w.api.setScreen('away', 'y');
  await tick();
  assert.equal(w.enters.length, 1, 'chat → away: one fade');
  w.api.setScreen('ended', 'visitor closed the chat');
  await tick();
  assert.equal(w.enters.length, 2);
});

test('no animation before the widget is revealed (boot shield)', async function () {
  const w = load({ revealed: false });
  w.api.setScreen('composer', 'boot placeholder');
  await tick();
  w.api.setScreen('away', 'no agent online');
  await tick();
  assert.equal(w.enters.length, 0);
});
