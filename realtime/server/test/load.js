'use strict';

/**
 * Load / soak test. Default: an isolated local server.
 *
 *   cd realtime/server
 *   npm run load                                   # defaults below
 *   $env:VISITORS=5000; $env:DURATION_S=120; npm run load   (PowerShell)
 *
 * LC_LOAD_TARGET=https://host/lc-realtime runs against a running server using
 * LC_REALTIME_SECRET (or .env). Brand/conversation ids sit far above real ones
 * so no real admin sees them and PHP lookups 404 without writing.
 *
 * Measures: presence latency (visitor → supervisors), message latency
 * (publish → visitor), duplicates, delivery accuracy, zombie → Left accuracy,
 * server CPU / memory / event-loop lag. The load generator's own event-loop
 * lag is printed too — if it is high, latency numbers include client-side delay.
 */
const fs = require('fs');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');
const { sleep, percentile, startServer, remoteServer } = require('./helpers');

const TARGET = String(process.env.LC_LOAD_TARGET || '').trim();
const REMOTE = TARGET !== '';
// Per-run ids on a remote target: the server replays recent conv messages and
// presence on subscribe, so reusing ids would leak the previous run into this one.
const RUN_SLOT = Math.floor(Date.now() / 1000) % 86400;
const BRAND_BASE = REMOTE ? 1000000 + RUN_SLOT * 10 : 0;
const CID_BASE = REMOTE ? 1000000000 + RUN_SLOT * 10000 : 100000;
const AGENT_BASE = REMOTE ? 990000 : 1000;
const MSG_BASE = REMOTE ? 1000000000 + RUN_SLOT * 10000 : 1;

function remoteSecret() {
  if (process.env.LC_REALTIME_SECRET) return process.env.LC_REALTIME_SECRET;
  const envFile = path.join(__dirname, '..', '.env');
  const line = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).find(function (l) { return /^\s*LC_REALTIME_SECRET\s*=/.test(l); });
  if (!line) throw new Error('LC_REALTIME_SECRET not set and not in .env');
  return line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '');
}

const VISITORS = parseInt(process.env.VISITORS || '2000', 10);
const BRANDS = parseInt(process.env.BRANDS || '10', 10);
const SUPERVISORS_PER_BRAND = parseInt(process.env.SUPERVISORS_PER_BRAND || '2', 10);
const DURATION_S = parseInt(process.env.DURATION_S || '60', 10);
const MSG_RATE = parseInt(process.env.MSG_RATE || '50', 10);
const ZOMBIE_PCT = parseFloat(process.env.ZOMBIE_PCT || '5');
const PRESENCE_EVERY_MS = parseInt(process.env.PRESENCE_EVERY_MS || '10000', 10);
const HEARTBEAT_MS = parseInt(process.env.HEARTBEAT_MS || '2000', 10);
const LEFT_MS = 1000;

const loaderLag = monitorEventLoopDelay({ resolution: 20 });
loaderLag.enable();

function fmt(n) { return n === null || n === undefined ? '-' : (Math.round(n * 10) / 10); }

async function main() {
  const srv = REMOTE
    ? remoteServer(TARGET, TARGET.replace(/^http/, 'ws'), remoteSecret())
    : await startServer({
      LC_HEARTBEAT_MS: String(HEARTBEAT_MS),
      LC_HEARTBEAT_MAX_MISSED: '2',
      LC_SOCKET_GONE_LEFT_MS: String(LEFT_MS),
      LC_SOCKET_GONE_LEFT_SOFT_MS: String(LEFT_MS * 2),
    });
  const baseline = await srv.http('GET', '/health?brief=1');
  if (REMOTE) console.log('target ' + TARGET + ' build=' + baseline.build + ' existing sockets=' + baseline.sockets.total);
  const pubErrors = { count: 0, last: '' };
  const sentTo = new Map();
  const deliveredIds = new Set();

  const stats = {
    presenceLat: [],
    presenceFrames: 0,
    msgLat: [],
    msgSent: 0,
    msgSentHealthy: 0,
    msgFirstDelivery: 0,
    msgFrames: 0,
    leftByCid: new Map(),
    health: [],
    slow: {},
  };

  console.log('booting ' + VISITORS + ' visitors, ' + (BRANDS * SUPERVISORS_PER_BRAND) + ' supervisors, '
    + MSG_RATE + ' msg/s for ' + DURATION_S + 's, ' + ZOMBIE_PCT + '% go half-open mid-run');

  // Supervisors (brand inbox) — every presence change fans out to them.
  const supervisors = [];
  for (let b = 1; b <= BRANDS; b++) {
    for (let s = 0; s < SUPERVISORS_PER_BRAND; s++) {
      supervisors.push(await srv.connect({ role: 'agent', agent_id: AGENT_BASE + b * 100 + s, channels: ['brand:' + (BRAND_BASE + b) + ':inbox'] }, {
        keepFrames: false,
        onFrame: function (msg) {
          if (msg.event !== 'visitor.presence' || !msg.data || !msg.data.visitor_presence) return;
          const p = msg.data.visitor_presence;
          stats.presenceFrames += 1;
          if (p.status === 'left') {
            const cid = parseInt(msg.data.conversation_id, 10);
            stats.leftByCid.set(cid, (stats.leftByCid.get(cid) || 0) + 1);
          } else if (p.presence_ts) {
            stats.presenceLat.push(Date.now() - p.presence_ts);
          }
        },
      }));
    }
  }

  const visitors = [];
  const connectStarted = Date.now();
  const BATCH = 100;
  for (let i = 0; i < VISITORS; i += BATCH) {
    const batch = [];
    for (let j = i; j < Math.min(VISITORS, i + BATCH); j++) {
      const cid = CID_BASE + j;
      const brand = BRAND_BASE + (j % BRANDS) + 1;
      const claims = srv.visitorClaims(cid, brand);
      const seen = new Map();
      batch.push(srv.connect(claims, {
        keepFrames: false,
        onFrame: function (msg, client) {
          if (msg.event !== 'message.new') return;
          const m = msg.data && msg.data.message;
          if (!m || !m.id) return;
          // A paused (half-open) socket drains its buffer on close; those are not live deliveries.
          if (client.zombie) return;
          stats.msgFrames += 1;
          const n = (seen.get(m.id) || 0) + 1;
          seen.set(m.id, n);
          if (n === 1) {
            stats.msgFirstDelivery += 1;
            deliveredIds.add(m.id);
            if (m.sent_at) stats.msgLat.push(Date.now() - m.sent_at);
            client.ws.send(JSON.stringify({ type: 'client_event', event: 'message.ack', data: { message_id: m.id, conversation_id: cid } }));
          }
        },
      }).then(function (c) { c.cid = cid; c.zombie = false; return c; }));
    }
    visitors.push.apply(visitors, await Promise.all(batch));
  }
  const connectMs = Date.now() - connectStarted;
  console.log('connected in ' + connectMs + 'ms');

  const statuses = ['active', 'minimized', 'away'];
  visitors.forEach(function (v, idx) {
    srv.sendPresence(v, v.cid, 'active');
    v.timer = setInterval(function () {
      if (v.zombie || v.ws.readyState !== 1) return;
      srv.sendPresence(v, v.cid, statuses[Math.floor(Math.random() * 3)]);
    }, PRESENCE_EVERY_MS / 2 + Math.floor(Math.random() * PRESENCE_EVERY_MS) + (idx % 50));
  });

  let msgId = MSG_BASE;
  let msgCarry = 0;
  const pubTimer = setInterval(function () {
    msgCarry += MSG_RATE / 10;
    for (; msgCarry >= 1; msgCarry -= 1) {
      const v = visitors[Math.floor(Math.random() * visitors.length)];
      const id = msgId++;
      sentTo.set(id, v);
      stats.msgSent += 1;
      if (!v.zombie) stats.msgSentHealthy += 1;
      srv.http('POST', '/publish', {
        channels: ['visitor:' + v.claims.visitor_uid, 'conv:' + v.cid],
        event: 'message.new',
        data: { conversation_id: v.cid, message: { id: id, sender_type: 'agent', message: 'load ' + id, sent_at: Date.now() } },
      }).then(function (r) {
        if (!r || r.ok === false) { pubErrors.count += 1; pubErrors.last = JSON.stringify(r).slice(0, 120); }
      }).catch(function (e) { pubErrors.count += 1; pubErrors.last = e.message; });
    }
  }, 100);

  let lastCpu = null;
  const healthTimer = setInterval(async function () {
    try {
      const h = await srv.http('GET', '/health?brief=1');
      stats.lastHealth = h;
      const cpuMs = h.process.cpuUserMs + h.process.cpuSystemMs;
      const now = Date.now();
      const cpuPct = lastCpu ? ((cpuMs - lastCpu.ms) / (now - lastCpu.at)) * 100 : null;
      lastCpu = { ms: cpuMs, at: now };
      stats.health.push({ cpuPct: cpuPct, rss: h.process.rssMb, heap: h.process.heapUsedMb, lagP99: h.eventLoopLagMs.p99, sockets: h.sockets.total });
      Object.keys(h.slowMaxMs || {}).forEach(function (k) {
        stats.slow[k] = Math.max(stats.slow[k] || 0, h.slowMaxMs[k]);
      });
    } catch (e) { /* ignore */ }
  }, 2000);

  const zombieAt = Math.floor(DURATION_S / 3) * 1000;
  await sleep(zombieAt);
  const zombieCount = Math.round(VISITORS * ZOMBIE_PCT / 100);
  const zombies = visitors.slice().sort(function () { return Math.random() - 0.5; }).slice(0, zombieCount);
  zombies.forEach(function (v) {
    v.zombie = true;
    try { v.ws._socket.pause(); } catch (e) { /* ignore */ }
  });
  console.log('t=' + (zombieAt / 1000) + 's: ' + zombieCount + ' visitors went half-open');
  await sleep(DURATION_S * 1000 - zombieAt);

  clearInterval(pubTimer);
  await sleep(1500);
  clearInterval(healthTimer);
  visitors.forEach(function (v) { clearInterval(v.timer); });
  // Profiling runs let the server exit on its own; fall back to the last sample.
  const finalHealth = await srv.http('GET', '/health?brief=1').catch(function () { return stats.lastHealth; });

  const zombieCids = new Set(zombies.map(function (v) { return v.cid; }));
  const byCid = new Map(visitors.map(function (v) { return [v.cid, v]; }));
  let zombieLeft = 0;
  let falseLeft = 0;
  let droppedLeft = 0;
  const leftDetail = [];
  stats.leftByCid.forEach(function (_n, cid) {
    if (zombieCids.has(cid)) { zombieLeft += 1; return; }
    const v = byCid.get(cid);
    if (v && v.closedAt) {
      droppedLeft += 1;
      leftDetail.push('cid ' + cid + ' socket closed code=' + v.closeCode + ' at t=' + Math.round((v.closedAt - connectStarted) / 1000) + 's');
    } else {
      falseLeft += 1;
      leftDetail.push('cid ' + cid + ' socket still open (false Left)');
    }
  });
  const cpu = stats.health.map(function (h) { return h.cpuPct; }).filter(function (x) { return x !== null; });
  const rss = stats.health.map(function (h) { return h.rss; });
  const lag = stats.health.map(function (h) { return h.lagP99; });

  console.log('\n===== RESULTS =====');
  console.log('sockets               ' + finalHealth.sockets.total + ' (visitors ' + finalHealth.sockets.roles.visitor + ', agents ' + finalHealth.sockets.roles.agent + ')');
  console.log('connect               ' + VISITORS + ' visitors in ' + connectMs + 'ms');
  console.log('presence frames       ' + stats.presenceFrames + ' delivered to supervisors');
  console.log('presence latency ms   p50=' + fmt(percentile(stats.presenceLat, 50)) + ' p95=' + fmt(percentile(stats.presenceLat, 95)) + ' p99=' + fmt(percentile(stats.presenceLat, 99)) + ' max=' + fmt(percentile(stats.presenceLat, 100)));
  console.log('messages              sent=' + stats.msgSent + ' to healthy=' + stats.msgSentHealthy + ' delivered=' + stats.msgFirstDelivery
    + ' (' + fmt(stats.msgFirstDelivery / Math.max(1, stats.msgSentHealthy) * 100) + '% of healthy)');
  console.log('message latency ms    p50=' + fmt(percentile(stats.msgLat, 50)) + ' p95=' + fmt(percentile(stats.msgLat, 95)) + ' p99=' + fmt(percentile(stats.msgLat, 99)) + ' max=' + fmt(percentile(stats.msgLat, 100)));
  console.log('frames per message    ' + fmt(stats.msgFrames / Math.max(1, stats.msgFirstDelivery)) + ' (1.0 = no duplicates)');
  console.log('half-open → Left      ' + zombieLeft + '/' + zombieCount + ' detected, false Left=' + falseLeft
    + ', Left after real socket drop=' + droppedLeft + ', server zombieTerminated=' + finalHealth.zombieTerminated);
  leftDetail.forEach(function (d) { console.log('                      ' + d); });
  console.log('server CPU %          avg=' + fmt(cpu.reduce(function (a, b) { return a + b; }, 0) / Math.max(1, cpu.length)) + ' max=' + fmt(Math.max.apply(null, cpu.concat([0]))));
  console.log('server RSS MB         start=' + fmt(rss[0]) + ' end=' + fmt(rss[rss.length - 1]) + ' max=' + fmt(Math.max.apply(null, rss.concat([0]))));
  console.log('server loop lag p99   max=' + fmt(Math.max.apply(null, lag.concat([0]))) + 'ms');
  console.log('server ack latency    p50=' + fmt(finalHealth.ackLatencyMs.p50) + ' p95=' + fmt(finalHealth.ackLatencyMs.p95) + 'ms');
  console.log('server slow paths ms  ' + JSON.stringify(stats.slow));
  let cleanSent = 0;
  let cleanDelivered = 0;
  sentTo.forEach(function (v, id) {
    if (v.zombie) return;
    cleanSent += 1;
    if (deliveredIds.has(id)) cleanDelivered += 1;
  });
  console.log('never-dead visitors   ' + cleanDelivered + '/' + cleanSent + ' messages delivered (' + fmt(cleanDelivered / Math.max(1, cleanSent) * 100) + '%)');
  console.log('loader loop lag p99   ' + fmt(loaderLag.percentile(99) / 1e6) + 'ms (high = client-side numbers inflated)');
  console.log('publish errors        ' + pubErrors.count + (pubErrors.last ? ' (last: ' + pubErrors.last + ')' : ''));
  if (REMOTE) {
    console.log('server sockets        before=' + baseline.sockets.total + ' during=' + finalHealth.sockets.total
      + ' (includes real users) socketErrors=' + finalHealth.socketErrors);
  }

  visitors.concat(supervisors).forEach(function (c) { try { c.ws.terminate(); } catch (e) { /* ignore */ } });
  await srv.stop();
  process.exit(0);
}

main().catch(function (e) {
  console.error(e);
  process.exit(1);
});
