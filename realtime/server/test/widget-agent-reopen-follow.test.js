'use strict';

/**
 * Admin "Open" on the visitor's newer chat while their widget sits on an older
 * ticket's Thanks screen. The reopen frame (other cid) must switch the widget to
 * that chat instead of being dropped by the cid-isolation guards.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'widget', 'src', 'chat', 'agent-reopen', '02-follow.js'), 'utf8');

function load(state) {
  const calls = { init: [], maximize: 0 };
  const ctx = Object.assign({
    conversationId: 3294,
    chatClosed: true,
    chatInitInFlight: false,
    proactiveInviteInFlight: false,
    visitorCloseEpoch: 0,
    forceNewChat: false,
    resumeDraft: false,
    pendingResumeConvId: null,
    realtimeClient: { opts: { token: 'token-for-3294' } },
    draft: false,
  }, state || {});
  ctx.composerHasDraft = function () { return !!ctx.draft; };
  ctx.ensureChatMaximized = function () { calls.maximize++; };
  ctx.initChat = function (o) { calls.init.push(o); };
  vm.createContext(ctx);
  vm.runInContext(SRC + '\n;this.__follow = followAgentReopenedChat;', ctx);
  return { follow: ctx.__follow, ctx: ctx, calls: calls };
}

const REOPEN_3295 = {
  conversation_id: 3295,
  status: 'active',
  reopened_by: 'agent',
  message_id: 45690,
  message: { id: 45690, sender_type: 'system', message: 'Admin rejoined the chat.' },
};

test('Thanks on older ticket follows agent reopen of the newer chat', () => {
  const w = load();
  assert.equal(w.follow(REOPEN_3295), true);
  assert.deepEqual(w.calls.init.map((o) => o.resumeConversationId), [3295]);
  assert.equal(w.calls.maximize, 1);
  assert.equal(w.ctx.realtimeClient.opts.token, '', 'old cid token must not be reused');
  assert.equal(w.ctx.visitorCloseEpoch, 1, 'late visitor-close response must not repaint Thanks');
  assert.equal(w.ctx.forceNewChat, false);
});

test('same reopen frame replayed twice resumes once', () => {
  const w = load();
  w.follow(REOPEN_3295);
  assert.equal(w.follow(REOPEN_3295), true);
  assert.equal(w.calls.init.length, 1);
});

test('frames for the current chat are left to the normal handlers', () => {
  const w = load({ conversationId: 3295 });
  assert.equal(w.follow(REOPEN_3295), false);
  assert.equal(w.calls.init.length, 0);
});

test('visitor in a live chat is never pulled to another ticket', () => {
  const w = load({ chatClosed: false });
  assert.equal(w.follow(REOPEN_3295), false);
  assert.equal(w.calls.init.length, 0);
});

test('fresh composer with a typed draft is not interrupted', () => {
  const w = load({ conversationId: null, chatClosed: false, forceNewChat: true, draft: true });
  assert.equal(w.follow(REOPEN_3295), false);
});

test('fresh composer without a draft follows the reopen', () => {
  const w = load({ conversationId: null, chatClosed: false, forceNewChat: true });
  assert.equal(w.follow(REOPEN_3295), true);
  assert.equal(w.ctx.forceNewChat, false);
});

test('close frames and plain status updates for another chat are ignored', () => {
  const w = load();
  assert.equal(w.follow({ conversation_id: 3295, status: 'closed', closed_by: 'agent' }), false);
  assert.equal(w.follow({ conversation_id: 3295, status: 'active', agent_id: 3 }), false);
  assert.equal(w.calls.init.length, 0);
});

test('busy init defers to the in-flight request', () => {
  const w = load({ chatInitInFlight: true });
  assert.equal(w.follow(REOPEN_3295), false);
  assert.equal(w.calls.init.length, 0);
});
