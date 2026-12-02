'use strict';

/**
 * Agent / supervisor chat view: messages stay in send order and new ones land last.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const src = ['messages/helpers.js', 'realtime/helpers-p2.js']
  .map(function (f) { return fs.readFileSync(path.join(ROOT, 'assets/js/admin-chat', f), 'utf8'); })
  .join('\n');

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

/** Just enough DOM for the ordering helpers: a flat list of message bubbles. */
function fakeThread(specs) {
  const box = { children: [] };
  function node(spec) {
    const n = {
      id: String(spec.id),
      history: !!spec.history,
      parentNode: box,
      getAttribute: function (k) {
        if (k === 'data-id') return n.id;
        if (k === 'data-history') return n.history ? '1' : null;
        return null;
      },
      setAttribute: function (k, v) { if (k === 'data-id') n.id = String(v); },
      insertAdjacentHTML: function (where, html) {
        if (where === 'beforebegin') box.children.splice(box.children.indexOf(n), 0, node(JSON.parse(html)));
      },
    };
    Object.defineProperty(n, 'nextElementSibling', {
      get: function () { return box.children[box.children.indexOf(n) + 1] || null; },
    });
    return n;
  }
  box.children = specs.map(node);
  box.querySelectorAll = function () { return box.children.slice(); };
  box.insertAdjacentHTML = function (where, html) { if (where === 'beforeend') box.children.push(node(JSON.parse(html))); };
  box.insertBefore = function (el, ref) {
    box.children.splice(box.children.indexOf(el), 1);
    box.children.splice(box.children.indexOf(ref), 0, el);
  };
  box.order = function () { return box.children.map(function (c) { return (c.history ? 'h' : '') + c.id; }); };
  return box;
}

function ctxFor(box) {
  const ctx = {
    messagesEl: box,
    renderMessage: function (m) { return JSON.stringify({ id: m.id }); },
    window: {
      LCTime: {
        parseTimestamp: function (s) { const d = new Date(String(s).replace(' ', 'T') + 'Z'); return isNaN(d) ? null : d; },
      },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(['orderThreadFeed', 'messageNodeAfterId', 'placeLiveMessageHtml', 'placeConfirmedMessageEl']
    .map(extractFn).join('\n'), ctx);
  return ctx;
}

test('first paint keeps send order even when several messages share one second', function () {
  const ctx = ctxFor(fakeThread([]));
  const feed = ctx.orderThreadFeed([
    { id: 12, created_at: '2026-12-02 10:15:00' },
    { id: 10, created_at: '2026-12-02 10:15:00' },
    { id: 11, created_at: '2026-12-02 10:15:00' },
    { id: 13, created_at: '2026-12-02 10:20:00' },
  ], [
    { id: 'n1', created_at: '2026-12-02 10:16:00' },
    { id: 'n2', created_at: '2026-12-02 10:30:00' },
  ]);
  assert.deepEqual(Array.from(feed, function (e) { return String(e.item.id); }), ['10', '11', '12', 'n1', '13', 'n2']);
});

test('a new message lands last, never inside the earlier-chat history above', function () {
  // Same-IP history thread painted on top has higher ids than the current chat.
  const box = fakeThread([{ id: 900, history: true }, { id: 901, history: true }, { id: 50 }, { id: 51 }]);
  ctxFor(box).placeLiveMessageHtml({ id: 52 });
  assert.deepEqual(box.order(), ['h900', 'h901', '50', '51', '52']);
});

test('a late frame for an older id goes back into its place', function () {
  const box = fakeThread([{ id: 50 }, { id: 52 }]);
  ctxFor(box).placeLiveMessageHtml({ id: 51 });
  assert.deepEqual(box.order(), ['50', '51', '52']);
});

test('a sent reply moves into id order once the server confirms it', function () {
  // Agent hit send (temp bubble at the end), a visitor line written later arrived first.
  const box = fakeThread([{ id: 50 }, { id: 'temp_1' }, { id: 53 }]);
  const temp = box.children[1];
  temp.setAttribute('data-id', '52');
  ctxFor(box).placeConfirmedMessageEl(temp);
  assert.deepEqual(box.order(), ['50', '52', '53']);

  const box2 = fakeThread([{ id: 50 }, { id: 53 }, { id: 'temp_2' }]);
  const temp2 = box2.children[2];
  temp2.setAttribute('data-id', '51');
  ctxFor(box2).placeConfirmedMessageEl(temp2);
  assert.deepEqual(box2.order(), ['50', '51', '53']);
});
