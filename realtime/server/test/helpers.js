'use strict';

/**
 * Shared harness: boots the real server.js isolated from .env (random port,
 * stub PHP presence endpoint) and provides signed-token WebSocket clients.
 */
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

function waitFor(fn, timeoutMs, label) {
  const started = Date.now();
  return new Promise(function (resolve, reject) {
    (function poll() {
      let v;
      try { v = fn(); } catch (e) { v = null; }
      if (v) return resolve(v);
      if (Date.now() - started > timeoutMs) {
        return reject(new Error('timeout waiting for ' + (label || 'condition') + ' after ' + timeoutMs + 'ms'));
      }
      setTimeout(poll, 20);
    })();
  });
}

function freePort() {
  return new Promise(function (resolve, reject) {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', function () {
      const p = srv.address().port;
      srv.close(function () { resolve(p); });
    });
    srv.on('error', reject);
  });
}

function percentile(list, p) {
  if (!list.length) return null;
  const sorted = list.slice().sort(function (a, b) { return a - b; });
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/**
 * @param {object} timings env overrides (LC_HEARTBEAT_MS etc.)
 */
/** reuse: { port, secret } to boot a replacement server for an already-running one (restart tests). */
async function startServer(timings, reuse) {
  const secret = (reuse && reuse.secret) || 'test-secret-' + crypto.randomBytes(4).toString('hex');
  const presencePosts = [];
  const stub = http.createServer(function (req, res) {
    let raw = '';
    req.on('data', function (c) { raw += c; });
    req.on('end', function () {
      try { presencePosts.push(JSON.parse(raw)); } catch (e) { /* ignore */ }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"success":true}');
    });
  });
  await new Promise(function (r) { stub.listen(0, '127.0.0.1', r); });
  const stubPort = stub.address().port;
  const port = (reuse && reuse.port) || await freePort();
  const serverFile = process.env.LC_TEST_SERVER || path.join(__dirname, '..', 'server.js');
  // LC_TEST_PROFILE_MS: write a .cpuprofile to test/profiles after N ms (needs a clean exit).
  const profileMs = parseInt(process.env.LC_TEST_PROFILE_MS || '0', 10);
  const args = profileMs > 0
    ? ['--cpu-prof', '--cpu-prof-dir=' + path.join(__dirname, 'profiles'), '-e',
      'require(' + JSON.stringify(serverFile) + '); setTimeout(function () { process.exit(0); }, ' + profileMs + ');']
    : [serverFile];
  const proc = spawn(process.execPath, args, {
    env: Object.assign({}, process.env, {
      LC_SKIP_DOTENV: '1',
      LC_REALTIME_SECRET: secret,
      PORT: String(port),
      HOST: '127.0.0.1',
      SSL_CERT: '',
      SSL_KEY: '',
      LC_VISITOR_ACK_URL: '',
      LC_VISITOR_SEND_URL: '',
      LC_AGENT_TOUCH_URL: '',
      LC_VISITOR_PRESENCE_URL: 'http://127.0.0.1:' + stubPort + '/api/visitor-presence.php',
    }, timings || {}),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ctx = {
    port: port,
    secret: secret,
    proc: proc,
    log: '',
    exited: null,
    presencePosts: presencePosts,
    uidSeq: 0,
  };
  proc.stdout.on('data', function (c) { ctx.log += c; });
  proc.stderr.on('data', function (c) { ctx.log += c; });
  proc.on('exit', function (code, signal) { ctx.exited = { code: code, signal: signal }; });
  await waitFor(function () { return /HTTP listening/i.test(ctx.log); }, 5000, 'server boot').catch(function (e) {
    throw new Error(e.message + '\n' + ctx.log);
  });

  attachClients(ctx, 'ws://127.0.0.1:' + port, 'test-v-' + process.pid + '-');

  ctx.http = function (method, urlPath, body) {
    return new Promise(function (resolve, reject) {
      const data = body ? JSON.stringify(body) : '';
      const req = http.request({
        host: '127.0.0.1',
        port: port,
        path: urlPath,
        method: method,
        headers: Object.assign(
          { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
          method === 'POST' ? { 'X-LC-Secret': secret } : {}
        ),
      }, function (res) {
        let raw = '';
        res.on('data', function (c) { raw += c; });
        res.on('end', function () {
          try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
        });
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  };

  ctx.publishToVisitor = function (claims, cid, messageId, extra) {
    return ctx.http('POST', '/publish', {
      channels: ['visitor:' + claims.visitor_uid, 'conv:' + cid],
      event: 'message.new',
      data: {
        conversation_id: cid,
        message: Object.assign({ id: messageId, sender_type: 'agent', message: 'm' + messageId }, extra || {}),
      },
    });
  };

  ctx.stop = async function () {
    try { proc.kill(); } catch (e) { /* ignore */ }
    await new Promise(function (r) { stub.close(r); });
  };

  return ctx;
}

/**
 * Talks to an already-running server (e.g. live). baseUrl is the HTTPS base that
 * serves /health and /publish; wsUrl the matching WebSocket URL.
 */
function remoteServer(baseUrl, wsUrl, secret) {
  const base = new URL(baseUrl.replace(/\/+$/, '') + '/');
  const lib = base.protocol === 'https:' ? https : http;
  const agent = new lib.Agent({ keepAlive: true, maxSockets: 16 });
  const ctx = { secret: secret, uidSeq: 0, remote: true };
  attachClients(ctx, wsUrl, 'loadtest-' + process.pid + '-');

  ctx.http = function (method, urlPath, body) {
    return new Promise(function (resolve, reject) {
      const data = body ? JSON.stringify(body) : '';
      const u = new URL(urlPath.replace(/^\//, ''), base);
      const req = lib.request(u, {
        method: method,
        agent: agent,
        timeout: 15000,
        headers: Object.assign(
          { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
          method === 'POST' ? { 'X-LC-Secret': secret } : {}
        ),
      }, function (res) {
        let raw = '';
        res.on('data', function (c) { raw += c; });
        res.on('end', function () {
          try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('HTTP ' + res.statusCode)); }
        });
      });
      req.on('timeout', function () { req.destroy(new Error('timeout')); });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  };

  ctx.stop = async function () { agent.destroy(); };
  return ctx;
}

function attachClients(ctx, wsUrl, uidPrefix) {
  ctx.token = function (claims) {
    const b64url = function (buf) {
      return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };
    const body = b64url(JSON.stringify(Object.assign({ exp: Math.floor(Date.now() / 1000) + 3600 }, claims)));
    const sig = crypto.createHmac('sha256', ctx.secret).update(body).digest('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return body + '.' + sig;
  };

  /** opts.autoPong=false → zombie that never answers pings. opts.onFrame(msg, client). */
  ctx.connect = function (claims, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      const ws = new WebSocket(wsUrl, { autoPong: opts.autoPong !== false });
      const client = { ws: ws, frames: [], closedAt: 0, closeCode: 0, claims: claims };
      const keep = opts.keepFrames !== false;
      ws.on('message', function (raw) {
        let msg;
        try { msg = JSON.parse(String(raw)); } catch (e) { return; }
        msg.at = Date.now();
        if (keep) client.frames.push(msg);
        if (opts.onFrame) opts.onFrame(msg, client);
        if (msg.type === 'auth.ok') resolve(client);
        if (msg.type === 'auth.error') reject(new Error('auth failed'));
      });
      ws.on('close', function (code) { client.closedAt = Date.now(); client.closeCode = code; });
      ws.on('error', function (e) { if (!client.closedAt && opts.rejectOnError) reject(e); });
      ws.on('open', function () {
        ws.send(JSON.stringify({ type: 'auth', token: ctx.token(claims) }));
      });
    });
  };

  ctx.visitorClaims = function (cid, brandId) {
    ctx.uidSeq += 1;
    const uid = uidPrefix + ctx.uidSeq;
    return {
      role: 'visitor',
      visitor_uid: uid,
      conversation_id: cid,
      brand_id: brandId === undefined ? 1 : brandId,
      channels: ['visitor:' + uid, 'conv:' + cid],
    };
  };

  ctx.agentOn = async function (cid, opts) {
    const agent = await ctx.connect({ role: 'agent', agent_id: 1, channels: ['agent:1'] }, opts);
    agent.ws.send(JSON.stringify({ type: 'subscribe', channel: 'staff:conv:' + cid }));
    await waitFor(function () {
      return agent.frames.some(function (f) { return f.type === 'subscribed' && f.channel === 'staff:conv:' + cid; });
    }, 3000, 'agent subscribe');
    return agent;
  };

  ctx.sendPresence = function (client, cid, status, extra) {
    client.ws.send(JSON.stringify({
      type: 'client_event',
      event: 'visitor.presence',
      data: {
        conversation_id: cid,
        visitor_presence: Object.assign({
          status: status,
          widget_open: status === 'active',
          page_visible: status !== 'away',
          presence_ts: Date.now(),
        }, extra || {}),
      },
    }));
  };
}

function presenceFrames(client, cid, status) {
  return client.frames.filter(function (f) {
    return f.type === 'event'
      && f.event === 'visitor.presence'
      && f.data && (parseInt(f.data.conversation_id, 10) || 0) === cid
      && f.data.visitor_presence
      && (!status || f.data.visitor_presence.status === status);
  });
}

function closeAll(list) {
  list.forEach(function (c) {
    try { c.ws.terminate(); } catch (e) { /* ignore */ }
  });
}

module.exports = {
  sleep,
  waitFor,
  percentile,
  startServer,
  remoteServer,
  presenceFrames,
  closeAll,
  WebSocket,
};
