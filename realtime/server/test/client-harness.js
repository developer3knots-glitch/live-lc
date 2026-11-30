'use strict';

/**
 * Runs the real browser client (assets/js/lc-realtime/*) in a sandbox against a
 * test server, with phone-like controls:
 *   sleep()      — page hidden + timers frozen (mobile background / screen lock)
 *   wake()       — timers resume, page visible, visibilitychange fires
 *   blackhole()  — current TCP silently dead (Wi-Fi↔4G switch): no reads, writes vanish, no close
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const WebSocket = require('ws');

const CLIENT_DIR = path.join(__dirname, '..', '..', '..', 'assets', 'js', 'lc-realtime');
const CLIENT_SRC = JSON.parse(fs.readFileSync(path.join(CLIENT_DIR, 'modules.json'), 'utf8'))
  .map(function (m) { return fs.readFileSync(path.join(CLIENT_DIR, m.file), 'utf8'); })
  .join('\n');

function createPhone(opts) {
  opts = opts || {};
  const sockets = [];
  const docListeners = {};
  const winListeners = {};
  let frozen = false;
  let frozenQueue = [];
  const timers = new Set();

  class PhoneWebSocket extends WebSocket {
    constructor(url) {
      super(url);
      sockets.push(this);
      this._phoneDead = false;
    }
    send(data) {
      if (this._phoneDead) return;
      super.send(data);
    }
  }

  function deferWhileFrozen(fn) {
    return function () {
      if (frozen) {
        if (frozenQueue.indexOf(fn) === -1) frozenQueue.push(fn);
        return;
      }
      fn();
    };
  }

  const document = {
    visibilityState: 'visible',
    addEventListener: function (name, fn) { (docListeners[name] = docListeners[name] || []).push(fn); },
    removeEventListener: function (name, fn) {
      docListeners[name] = (docListeners[name] || []).filter(function (f) { return f !== fn; });
    },
  };

  const ctx = {
    console: console,
    JSON: JSON,
    Promise: Promise,
    document: document,
    navigator: { onLine: true },
    WebSocket: PhoneWebSocket,
    addEventListener: function (name, fn) { (winListeners[name] = winListeners[name] || []).push(fn); },
    removeEventListener: function () {},
    setTimeout: function (fn, ms) {
      const h = setTimeout(deferWhileFrozen(fn), ms);
      timers.add(h);
      return h;
    },
    clearTimeout: function (h) { clearTimeout(h); timers.delete(h); },
    setInterval: function (fn, ms) {
      const h = setInterval(deferWhileFrozen(fn), ms);
      timers.add(h);
      return h;
    },
    clearInterval: function (h) { clearInterval(h); timers.delete(h); },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(CLIENT_SRC, ctx, { filename: 'lc-realtime.js' });

  const events = [];
  const client = ctx.LCRealtime.create({
    mode: 'ws',
    wsUrl: opts.wsUrl,
    token: opts.token || '',
    getToken: opts.getToken,
  });
  ['connected', 'disconnected', 'message.new', 'resumed'].forEach(function (name) {
    client.on(name, function (data) { events.push({ name: name, data: data, at: Date.now() }); });
  });

  return {
    client: client,
    events: events,
    sockets: sockets,
    messages: function () {
      const ids = [];
      events.forEach(function (e) {
        const id = e.name === 'message.new' && e.data && e.data.message && e.data.message.id;
        if (id && ids.indexOf(id) === -1) ids.push(id);
      });
      return ids;
    },
    connectedCount: function () { return events.filter(function (e) { return e.name === 'connected'; }).length; },
    currentSocket: function () { return sockets[sockets.length - 1]; },
    blackhole: function () {
      const ws = sockets[sockets.length - 1];
      if (!ws) return;
      ws._phoneDead = true;
      try { ws._socket.pause(); } catch (e) { /* ignore */ }
      try { ws._socket.write = function () { return true; }; } catch (e) { /* ignore */ }
    },
    sleep: function () {
      frozen = true;
      document.visibilityState = 'hidden';
      (docListeners.visibilitychange || []).forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
    },
    wake: function () {
      frozen = false;
      const queued = frozenQueue;
      frozenQueue = [];
      queued.forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
      document.visibilityState = 'visible';
      (docListeners.visibilitychange || []).forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
      (winListeners.pageshow || []).forEach(function (fn) { try { fn({ persisted: true }); } catch (e) { /* ignore */ } });
    },
    online: function () {
      (winListeners.online || []).forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
    },
    ackAll: function (cid) {
      client.on('message.new', function (data) {
        const id = data && data.message && data.message.id;
        if (id) client.publishClientEvent('message.ack', { message_id: id, conversation_id: cid });
      });
    },
    stop: function () {
      try { client.disconnect(); } catch (e) { /* ignore */ }
      sockets.forEach(function (ws) { try { ws.terminate(); } catch (e) { /* ignore */ } });
      timers.forEach(function (h) { clearTimeout(h); clearInterval(h); });
    },
  };
}

module.exports = { createPhone };
