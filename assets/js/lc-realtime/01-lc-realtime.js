/* assets/js/lc-realtime/01-lc-realtime.js — part 1 of lc-realtime.js */
/**
 * LiveChat realtime layer.
 * mode=ws: WebSocket to realtime server. Reconnects fast; supports token refresh.
 */
(function (global) {
    'use strict';

    function emitAll(handlers, name, payload) {
        var list = handlers[name] || [];
        list.forEach(function (fn) {
            try { fn(payload); } catch (e) { /* ignore */ }
        });
    }

    function PollDriver(opts) {
        this.opts = opts || {};
        this.handlers = {};
        this.connected = false;
    }

    PollDriver.prototype.on = function (event, fn) {
        if (!this.handlers[event]) this.handlers[event] = [];
        this.handlers[event].push(fn);
        return this;
    };

    PollDriver.prototype.subscribe = function () { return false; };
    PollDriver.prototype.unsubscribe = function () { return false; };

    PollDriver.prototype.connect = function () {
        this.connected = false;
        emitAll(this.handlers, 'disconnected', { mode: 'poll' });
        return Promise.resolve();
    };

    PollDriver.prototype.disconnect = function () {
        this.connected = false;
    };

    PollDriver.prototype.isConnected = function () {
        return false;
    };

    function WebSocketDriver(opts) {
        this.opts = opts || {};
        this.handlers = {};
        this.ws = null;
        this.connected = false;
        this.reconnectTimer = null;
        this.pingTimer = null;
        this.retries = 0;
        this.shouldRun = false;
        this._opening = false;
        this._openingSince = 0;
        this._wantChannels = {};
        this._authedChannels = {};
        this._visBound = false;
    }

    WebSocketDriver.prototype.on = function (event, fn) {
        if (!this.handlers[event]) this.handlers[event] = [];
        this.handlers[event].push(fn);
        return this;
    };

    WebSocketDriver.prototype.isConnected = function () {
        return !!(this.connected && this.ws && this.ws.readyState === 1);
    };

    WebSocketDriver.prototype.hasChannel = function (channel) {
        channel = String(channel || '');
        if (!channel) return false;
        // Only trust server-acked channels — wantChannels+connected was a false
        // "live" signal that disabled visitor catch-up while messages never arrived.
        return !!(this._authedChannels && this._authedChannels[channel]);
    };

    WebSocketDriver.prototype.subscribe = function (channel) {
        channel = String(channel || '');
        if (!channel) return false;
        this._wantChannels[channel] = true;
        if (!this.isConnected()) return false;
        if (this._authedChannels && this._authedChannels[channel]) return true;
        try {
            this.ws.send(JSON.stringify({ type: 'subscribe', channel: channel }));
            // Wait for server 'subscribed' — optimistic ack hid dead sockets and
            // blocked visitor-poll while message.new never arrived.
            return true;
        } catch (e) {
            return false;
        }
    };

    WebSocketDriver.prototype.unsubscribe = function (channel) {
        channel = String(channel || '');
        if (!channel) return false;
        delete this._wantChannels[channel];
        if (!this.ws || this.ws.readyState !== 1) return false;
        try {
            this.ws.send(JSON.stringify({ type: 'unsubscribe', channel: channel }));
            return true;
        } catch (e) {
            return false;
        }
    };

    /**
     * Visitor client→server event (presence). Server fans out to staff.
     * @param {string} event
     * @param {object} data
     */
    WebSocketDriver.prototype.publishClientEvent = function (event, data) {
        event = String(event || '');
        if (!event || !this.ws) return false;
        // Socket OPEN is enough — `connected` flag can lag after tab resume / auth.ok race,
        // which previously dropped visitor.presence (status stuck on agent).
        if (this.ws.readyState !== 1) return false;
        this.connected = true;
        try {
            this.ws.send(JSON.stringify({
                type: 'client_event',
                event: event,
                data: data || {}
            }));
            return true;
        } catch (e) {
            return false;
        }
    };

    /** App-level ping — server treats visitor ping as map-tip refresh + message replay */
    WebSocketDriver.prototype.ping = function () {
        if (!this.isConnected() || !this.ws) return false;
        try {
            this.ws.send(JSON.stringify({ type: 'ping' }));
            return true;
        } catch (e) {
            return false;
        }
    };

    PollDriver.prototype.publishClientEvent = function () {
        return false;
    };

    PollDriver.prototype.ping = function () {
        return false;
    };

    WebSocketDriver.prototype._flushWantedChannels = function () {
        var self = this;
        if (!self.isConnected()) return;
        Object.keys(self._wantChannels).forEach(function (ch) {
            try {
                self.ws.send(JSON.stringify({ type: 'subscribe', channel: ch }));
            } catch (e) { /* ignore */ }
        });
    };

    /** Drop the current socket and dial again now (no backoff). */
    WebSocketDriver.prototype._reconnectNow = function () {
        if (!this.shouldRun) return;
        if (this._probeTimer) {
            clearTimeout(this._probeTimer);
            this._probeTimer = null;
        }
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.connected) this._downSince = this._downSince || Date.now();
        this.connected = false;
        this._opening = false;
        this._clearSocket(true);
        this.retries = 0;
        this.openSocket();
    };

    /**
     * Wake / network change. A phone can come back with readyState OPEN on a TCP
     * that died while asleep (Wi-Fi↔4G, NAT timeout) and never get a close.
     * Ping and require any frame back quickly; otherwise dial a fresh socket.
     */
    WebSocketDriver.prototype._probeLiveness = function () {
        var self = this;
        if (!self.shouldRun) return;
        if (!self.isConnected()) {
            if (!self._opening) self._reconnectNow();
            return;
        }
        if (self._probeTimer) return;
        var sentAt = Date.now();
        try { self.ws.send(JSON.stringify({ type: 'ping' })); } catch (e) { /* ignore */ }
        self._probeTimer = setTimeout(function () {
            self._probeTimer = null;
            if (!self.shouldRun) return;
            if ((self._lastFrameAt || 0) >= sentAt) return;
            self._reconnectNow();
        }, self.opts.probeTimeoutMs || 2500);
    };

    WebSocketDriver.prototype._bindVisibility = function () {
        var self = this;
        if (self._visBound) return;
        self._visBound = true;
        var doc = global.document;
        if (doc && doc.addEventListener) {
            doc.addEventListener('visibilitychange', function () {
                if (doc.visibilityState === 'visible') self._probeLiveness();
            });
        }
        if (typeof global.addEventListener === 'function') {
            global.addEventListener('online', function () { self._probeLiveness(); });
            global.addEventListener('pageshow', function () { self._probeLiveness(); });
            global.addEventListener('focus', function () { self._probeLiveness(); });
        }
    };

    WebSocketDriver.prototype.connect = function () {
        this.shouldRun = true;
        this.retries = 0;
        this._bindVisibility();
        return this.openSocket();
    };
