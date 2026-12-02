/* realtime/server/modules/08-server.js — part 8 of server.js */
        // Agent has the thread open — visitor ticks go to Read without an HTTP poll.
        if (role === 'agent' && event === 'agent.receipt_ack') {
          const data = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          let cid = parseInt(data.conversation_id, 10) || 0;
          const mid = parseInt(data.message_id || data.up_to, 10) || 0;
          if (cid < 1 || mid < 1) return;
          const visitorUid = String(data.visitor_uid || '');
          const receipts = [{
            id: mid,
            delivery_status: 'read',
            is_read: true,
            is_delivered: true,
          }];
          const payload = {
            conversation_id: cid,
            for: 'visitor',
            up_to: mid,
            visitor_uid: visitorUid,
            receipts: receipts,
          };
          const channels = ['conv:' + cid];
          if (visitorUid) channels.push('visitor:' + visitorUid);
          publishMany(channels, 'message.receipts', payload);
          return;
        }

        if (role !== 'visitor') return;

        if (event === 'visit.event') {
          visitsAccept(ws, claims, (msg.data && typeof msg.data === 'object') ? msg.data : {});
          return;
        }

        // Visitor text rides the socket. PHP is only the save behind Node.
        if (event === 'visitor.message') {
          const sendData = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          forwardVisitorMessage(ws, claims, sendData);
          return;
        }

        // Echo proves browser can RECEIVE frames on this socket (no PHP hop)
        if (event === 'visitor.ws_probe') {
          if (ws.readyState === 1) {
            try {
              ws.send(JSON.stringify({
                type: 'event',
                event: 'ws.probe',
                data: {
                  ok: true,
                  ts: Date.now(),
                  channels: Array.from(ws._lcChannels || []),
                  pid: process.pid,
                },
              }));
            } catch (eProbe) { /* ignore */ }
          }
          return;
        }

        // Browser painted message.new — stop retransmit storm for this id
        if (event === 'message.ack') {
          const ackData = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          const mid = parseInt(ackData.message_id, 10) || 0;
          const uidAck = String(claims.visitor_uid || '');
          if (uidAck && mid > 0) clearVisitorMsgAck(uidAck, mid);
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          // Paint ack can also carry viewing → PHP delivered/read + staff ticks
          if (ackData.viewing !== undefined || ackData.conversation_id) {
            forwardVisitorReceiptAck(claims, ackData);
          }
          return;
        }

        // Explicit receipt ack (WS-only path — no HTTP visitor-ack from widget)
        if (event === 'visitor.receipt_ack') {
          const ackData = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          forwardVisitorReceiptAck(claims, ackData);
          return;
        }

        // Visitor typing over WS — no HTTP typing.php / CORS dependency
        if (event === 'visitor.typing') {
          const data = (msg.data && typeof msg.data === 'object') ? msg.data : {};
          const claimCid = parseInt(claims.conversation_id, 10) || 0;
          let cid = parseInt(data.conversation_id, 10) || 0;
          if (cid < 1) cid = claimCid;
          if (cid < 1) return;
          touchVisitorSocket(ws);
          registerVisitorSocket(ws);
          const convCh = 'conv:' + cid;
          const staffCh = 'staff:conv:' + cid;
          const brandId = parseInt(claims.brand_id, 10) || parseInt(data.brand_id, 10) || 0;
          const agentId = parseInt(claims.agent_id, 10) || parseInt(data.agent_id, 10) || 0;
          if (!(ws._lcChannels && ws._lcChannels.has(convCh))) {
            subscribe(ws, convCh);
          }
          const channels = [convCh, staffCh];
          if (brandId > 0) channels.push('brand:' + brandId + ':inbox');
          if (agentId > 0) channels.push('agent:' + agentId);
          const draft = String(data.draft || data.preview || '').slice(0, 160);
          const cleared = data.cleared === true || data.cleared === 1 || data.cleared === '1';
          const typingOn = !cleared && !(data.typing === false || data.typing === 0 || data.typing === '0' || data.typing === 'false');
          const typingPayload = {
            conversation_id: cid,
            role: 'visitor',
            typing: typingOn,
          };
          if (cleared) typingPayload.cleared = 1;
          if (typingOn && draft) typingPayload.preview = draft;
          const tName = String(data.name || '').slice(0, 80);
          if (tName) typingPayload.name = tName;
          publishMany(channels, 'typing', typingPayload);
          return;
        }

        if (event !== 'visitor.presence') return;
        const claimCid = parseInt(claims.conversation_id, 10) || 0;
        const data = (msg.data && typeof msg.data === 'object') ? msg.data : {};
        let cid = parseInt(data.conversation_id, 10) || 0;
        if (cid > 0) noteVisitorCid(claims.visitor_uid, cid, ws);
        if (cid < 1) cid = visitorSocketCid(ws) || claimCid;
        if (cid < 1) return;
        const convCh = 'conv:' + cid;
        const staffCh = 'staff:conv:' + cid;
        const brandId = parseInt(claims.brand_id, 10) || parseInt(data.brand_id, 10) || 0;
        const agentId = parseInt(claims.agent_id, 10) || parseInt(data.agent_id, 10) || 0;
        const needsConvSub = !(ws._lcChannels && ws._lcChannels.has(convCh));
        if (needsConvSub) {
          subscribe(ws, convCh);
        }
        // Slim + fan out presence FIRST — never block desk ticks behind message replay.
        const presence = slimPresenceFields(data.visitor_presence || data) || {};
        const statusNow = String((presence && presence.status) || '').toLowerCase();
        noteVisitorClock(claims.visitor_uid, presence.presence_ts);
        if (statusNow) {
          ws._lcLastPresenceStatus = statusNow;
          ws._lcLastPresencePayload = { conversation_id: cid, visitor_presence: presence };
        }
        cancelVisitorSocketGoneLeft(String(claims.visitor_uid || ''));
        // Staff rooms only (conv kept for agents still joined there; visitors skipped in publishMany).
        const channels = [staffCh, convCh];
        if (agentId > 0) channels.push('agent:' + agentId);
        if (brandId > 0) channels.push('brand:' + brandId + ':inbox');
        publishMany(channels, 'visitor.presence', {
          conversation_id: cid,
          visitor_presence: presence,
        });
        schedulePresencePersist(claims.visitor_uid, cid, presence);
        if (needsConvSub && ws.readyState === 1) {
          try {
            ws.send(JSON.stringify({ type: 'subscribed', channel: convCh }));
          } catch (eSubAck) { /* ignore */ }
          // Defer history replay so presence/typing stay first on the wire.
          setImmediate(function () {
            try { replayMessageNew(ws, convCh); } catch (eRep) { /* ignore */ }
          });
        }
        return;
      }
    });

    ws.on('close', function () {
      const t0 = Date.now();
      // Snapshot before unsubscribe clears claims from tip maps.
      try { scheduleVisitorSocketGoneLeft(ws); } catch (eLeft) { /* ignore */ }
      allSockets.delete(ws);
      unindexVisitorSocket(ws);
      try { visitsOnSocketClose(ws); } catch (eVisit) { /* ignore */ }
      unsubscribeAll(ws);
      noteSlow('socketClose', Date.now() - t0);
    });
  });

  return wss;
}

// Server-side ping keeps the proxy from closing an idle socket when a
// background tab stops sending its own pings.
// Also replay recent message.new to visitors — same path that makes
// `pm2 restart` suddenly show missed bubbles (auth/subscribe replay).
// Both periodic loops touch every socket. Doing all of them in one tick blocked
// the event loop for hundreds of ms at 2k sockets, so each tick handles one slice.
const SWEEP_SLICES = 10;
let appPingTick = 0;
const APP_PING_JSON = JSON.stringify({ type: 'ping' });
setInterval(function () {
  const t0 = Date.now();
  const slice = appPingTick++ % SWEEP_SLICES;
  allSockets.forEach(function (ws) {
    if ((ws._lcSlot || 0) !== slice) return;
    if (!ws._lcAuthed || ws.readyState !== 1) return;
    try { ws.send(APP_PING_JSON); } catch (e) { /* ignore */ }
    if (String((ws._lcClaims && ws._lcClaims.role) || '') === 'visitor') {
      try { refreshVisitorSocket(ws); } catch (eRef) { /* ignore */ }
    }
  });
  if (slice === 0) {
    visitorPending.forEach(function (_list, uid) {
      flushVisitorPending(uid);
    });
  }
  noteSlow('appPingLoop', Date.now() - t0);
}, Math.round(8000 / SWEEP_SLICES));

// RFC 6455 heartbeat: a peer that cannot answer pings (killed tab, lost network,
// sleeping laptop) is terminated so close → socket-gone Left actually runs.
let heartbeatTick = 0;
setInterval(function () {
  const t0 = Date.now();
  const slice = heartbeatTick++ % SWEEP_SLICES;
  allSockets.forEach(function (ws) {
    if ((ws._lcSlot || 0) !== slice) return;
    if (ws.readyState !== 1) return;
    if ((ws._lcMissedPongs || 0) >= HEARTBEAT_MAX_MISSED) {
      rtStats.zombieTerminated += 1;
      rtStats.lastZombieAt = Date.now();
      try { ws.terminate(); } catch (eT) { /* ignore */ }
      return;
    }
    ws._lcMissedPongs = (ws._lcMissedPongs || 0) + 1;
    try { ws.ping(); } catch (eP) {
      try { ws.terminate(); } catch (eT2) { /* ignore */ }
    }
  });
  // Drop conversation hints for visitors with no socket and no pending Left.
  if (slice === 0 && visitorLatestCid.size > 0) {
    visitorLatestCid.forEach(function (_cid, uid) {
      if (!visitorSocketsByUid.has(uid) && !visitorSocketGoneLeftTimers.has(uid)) visitorLatestCid.delete(uid);
    });
  }
  if (slice === 0 && visitorClock.size > 0) {
    visitorClock.forEach(function (_c, uid) {
      if (!visitorSocketsByUid.has(uid) && !visitorSocketGoneLeftTimers.has(uid)) visitorClock.delete(uid);
    });
  }
  noteSlow('heartbeatSweep', Date.now() - t0);
}, Math.max(10, Math.round(HEARTBEAT_MS / SWEEP_SLICES)));

// /health lag and slow-path maxima cover the last minute, not the whole uptime.
setInterval(function () {
  loopDelay.reset();
  rtStats.slowMax = {};
  prunePresenceStore();
  pruneVisitorUnacked();
  // A Left older than a day is a new visit anyway; the page view handles it.
  visitorGoneMarked.forEach(function (mark, uid) {
    if (Date.now() - mark.at > 86400000) visitorGoneMarked.delete(uid);
  });
}, 60000);

const httpServer = http.createServer(requestHandler);
wireWebSocket(httpServer);
httpServer.listen(PORT, HOST, function () {
  console.log('[livechat-realtime] HTTP listening on ' + HOST + ':' + PORT);
});

if (SSL_CERT && SSL_KEY && fs.existsSync(SSL_CERT) && fs.existsSync(SSL_KEY)) {
  const httpsServer = https.createServer({
    cert: fs.readFileSync(SSL_CERT),
    key: fs.readFileSync(SSL_KEY),
  }, requestHandler);
  wireWebSocket(httpsServer);
  httpsServer.listen(SSL_PORT, SSL_HOST, function () {
    console.log('[livechat-realtime] HTTPS/WSS listening on ' + SSL_HOST + ':' + SSL_PORT);
  });
} else if (SSL_CERT || SSL_KEY) {
  console.warn('[livechat-realtime] SSL_CERT/SSL_KEY set but file missing — WSS disabled');
}
