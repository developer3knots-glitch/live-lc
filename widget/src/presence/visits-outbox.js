/* widget/src/presence/visits-outbox.js — visit events that survive reloads and dead sockets */
    /*
     * Every page view / page leave gets an id and stays in localStorage until the
     * server confirms it: visit.ack on the socket (Node has it on disk), or the
     * HTTP fallback reply (PHP stored it). Resends are harmless — the store dedupes
     * by id. Events from a page that closed before the ack are sent by the next page.
     */
    var VISIT_OUTBOX_MAX = 200;
    var VISIT_OUTBOX_WS_RESEND_MS = 3000;
    /** Unacked this long → also POST over HTTP (socket missing, blocked or slow). */
    var VISIT_OUTBOX_HTTP_AFTER_MS = 10000;
    var VISIT_OUTBOX_HTTP_RETRY_MS = 15000;
    var VISIT_OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
    /** A uid rotation right after load (IP check) still owns that page view. */
    var VISIT_OUTBOX_ADOPT_UID_MS = 15000;
    var visitOutboxMem = {};
    var visitOutboxWsSentAt = {};
    var visitOutboxHttpSentAt = {};
    var visitOutboxTimer = null;
    var visitOutboxHttpBusy = false;
    var visitOutboxStorageOk = true;

    function visitOutboxPrefix() {
        return 'lc_vo_' + String(brandKey || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) + '_';
    }

    function visitNewEventId() {
        try {
            if (window.crypto && typeof window.crypto.randomUUID === 'function') {
                return window.crypto.randomUUID().replace(/-/g, '');
            }
            if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
                var buf = new Uint8Array(16);
                window.crypto.getRandomValues(buf);
                var hex = '';
                for (var i = 0; i < buf.length; i++) hex += (buf[i] < 16 ? '0' : '') + buf[i].toString(16);
                return hex;
            }
        } catch (eId) {}
        return Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    }

    function visitOutboxLoad() {
        if (!visitOutboxStorageOk) return;
        var prefix = visitOutboxPrefix();
        try {
            for (var i = 0; i < localStorage.length; i++) {
                var key = localStorage.key(i);
                if (!key || key.indexOf(prefix) !== 0) continue;
                var id = key.slice(prefix.length);
                if (visitOutboxMem[id]) continue;
                var ev = null;
                try { ev = JSON.parse(localStorage.getItem(key) || 'null'); } catch (eParse) { ev = null; }
                if (ev && ev.id === id) visitOutboxMem[id] = ev;
                else localStorage.removeItem(key);
            }
        } catch (eLs) {
            visitOutboxStorageOk = false;
        }
    }

    function visitOutboxRemove(id) {
        delete visitOutboxMem[id];
        delete visitOutboxWsSentAt[id];
        delete visitOutboxHttpSentAt[id];
        if (!visitOutboxStorageOk) return;
        try { localStorage.removeItem(visitOutboxPrefix() + id); } catch (eLs) {}
    }

    function visitOutboxPending() {
        visitOutboxLoad();
        var now = Date.now();
        var list = [];
        for (var id in visitOutboxMem) {
            if (!Object.prototype.hasOwnProperty.call(visitOutboxMem, id)) continue;
            var ev = visitOutboxMem[id];
            if (!ev || now - (ev.q || 0) > VISIT_OUTBOX_MAX_AGE_MS) {
                visitOutboxRemove(id);
                continue;
            }
            list.push(ev);
        }
        list.sort(function (a, b) { return (a.q || 0) - (b.q || 0); });
        while (list.length > VISIT_OUTBOX_MAX) visitOutboxRemove(list.shift().id);
        return list;
    }

    /** type: page_view | page_leave. Returns the event id. */
    function queueVisitEvent(type, fields) {
        var now = Date.now();
        var ev = {
            id: visitNewEventId(),
            type: type,
            at: now,
            q: now,
            uid: visitorUid || '',
            url: String((fields && fields.url) || '').slice(0, 500),
            title: String((fields && fields.title) || '').slice(0, 255),
            referrer: String((fields && fields.referrer) || '').slice(0, 500),
            page_event_id: String((fields && fields.page_event_id) || ''),
            duration: parseInt(fields && fields.duration, 10) || 0
        };
        visitOutboxMem[ev.id] = ev;
        if (visitOutboxStorageOk) {
            try {
                localStorage.setItem(visitOutboxPrefix() + ev.id, JSON.stringify(ev));
            } catch (eLs) {
                visitOutboxStorageOk = false;
            }
        }
        startVisitOutbox();
        flushVisitOutbox();
        return ev.id;
    }

    function visitWireEvent(ev) {
        return {
            id: ev.id,
            type: ev.type,
            at: ev.at,
            url: ev.url,
            title: ev.title,
            referrer: ev.referrer,
            page_event_id: ev.page_event_id,
            duration: ev.duration
        };
    }

    function bindVisitOutboxClient(client) {
        if (!client || client.__lcVisitOutboxBound || typeof client.on !== 'function') return;
        client.__lcVisitOutboxBound = true;
        client.on('visit.ack', function (data) {
            var ids = (data && data.ids) || [];
            for (var i = 0; i < ids.length; i++) visitOutboxRemove(String(ids[i]));
        });
        client.on('connected', function () {
            visitOutboxWsSentAt = {};
            flushVisitOutbox();
        });
    }

    /** Only an authenticated socket — Node closes sockets that send before auth. */
    function visitOutboxSocket() {
        var clients = [realtimeClient, presenceClient];
        for (var i = 0; i < clients.length; i++) {
            var c = clients[i];
            if (!c) continue;
            bindVisitOutboxClient(c);
            if (typeof c.isConnected === 'function' && c.isConnected() && typeof c.publishClientEvent === 'function') {
                return c;
            }
        }
        return null;
    }

    function postVisitEventsHttp(uid, events, useBeacon) {
        var body = JSON.stringify({
            visitor_uid: uid,
            brand_key: brandKey,
            sent_at: Date.now(),
            events: events.map(visitWireEvent)
        });
        var endpoint = siteUrl + '/api/visit-events.php';
        if (useBeacon) {
            try {
                if (navigator.sendBeacon && navigator.sendBeacon(endpoint, new Blob([body], { type: 'text/plain' }))) return;
            } catch (eB) {}
        }
        if (visitOutboxHttpBusy && !useBeacon) return;
        visitOutboxHttpBusy = true;
        try {
            // text/plain keeps this a simple CORS request (no preflight).
            fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'text/plain' },
                body: body,
                keepalive: body.length < 60000
            }).then(function (r) { return r.json(); }).then(function (data) {
                visitOutboxHttpBusy = false;
                if (!data || !data.success) return;
                var done = (data.accepted || []).concat(data.rejected || []);
                for (var i = 0; i < done.length; i++) visitOutboxRemove(String(done[i]));
            }).catch(function () {
                visitOutboxHttpBusy = false;
            });
        } catch (eF) {
            visitOutboxHttpBusy = false;
        }
    }

    function flushVisitOutbox(pageHiding) {
        var pending = visitOutboxPending();
        if (!pending.length) return;
        var now = Date.now();
        var client = visitOutboxSocket();
        var wsBatch = [];
        var httpByUid = {};
        for (var i = 0; i < pending.length; i++) {
            var ev = pending[i];
            if (visitorUid && ev.uid !== visitorUid && now - (ev.q || 0) < VISIT_OUTBOX_ADOPT_UID_MS) {
                ev.uid = visitorUid;
                if (visitOutboxStorageOk) {
                    try { localStorage.setItem(visitOutboxPrefix() + ev.id, JSON.stringify(ev)); } catch (eLs) {}
                }
            }
            var mine = !!ev.uid && ev.uid === visitorUid;
            if (client && mine && (!visitOutboxWsSentAt[ev.id] || now - visitOutboxWsSentAt[ev.id] >= VISIT_OUTBOX_WS_RESEND_MS)) {
                wsBatch.push(ev);
            }
            var age = now - (ev.q || 0);
            var httpDue = age >= VISIT_OUTBOX_HTTP_AFTER_MS || !mine || (pageHiding && !client);
            if (ev.uid && httpDue && (!visitOutboxHttpSentAt[ev.id] || now - visitOutboxHttpSentAt[ev.id] >= VISIT_OUTBOX_HTTP_RETRY_MS)) {
                if (!httpByUid[ev.uid]) httpByUid[ev.uid] = [];
                if (httpByUid[ev.uid].length < 50) httpByUid[ev.uid].push(ev);
            }
        }
        if (wsBatch.length) {
            var sent = false;
            try {
                sent = !!client.publishClientEvent('visit.event', {
                    sent_at: now,
                    events: wsBatch.slice(0, 50).map(visitWireEvent)
                });
            } catch (ePub) { sent = false; }
            if (sent) {
                for (var w = 0; w < wsBatch.length && w < 50; w++) visitOutboxWsSentAt[wsBatch[w].id] = now;
            }
        }
        for (var uid in httpByUid) {
            if (!Object.prototype.hasOwnProperty.call(httpByUid, uid)) continue;
            var batch = httpByUid[uid];
            for (var h = 0; h < batch.length; h++) visitOutboxHttpSentAt[batch[h].id] = now;
            postVisitEventsHttp(uid, batch, !!pageHiding);
        }
    }

    function startVisitOutbox() {
        if (visitOutboxTimer) return;
        visitOutboxTimer = setInterval(function () { flushVisitOutbox(false); }, 2000);
        window.addEventListener('pagehide', function () { flushVisitOutbox(true); });
    }
