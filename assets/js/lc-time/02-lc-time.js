/* assets/js/lc-time/02-lc-time.js — part 2 of lc-time.js */
    function ensureTick() {
        if (tickTimer !== null) {
            return;
        }
        // Refresh often enough that two open clients (admin + widget) don't
        // sit on neighboring minute labels for up to a full minute.
        tickTimer = setInterval(refreshAll, 15000);
        if (typeof document !== 'undefined' && document.addEventListener) {
            document.addEventListener('visibilitychange', function () {
                if (!document.hidden) {
                    refreshAll();
                }
            });
        }
    }

    function register(el) {
        if (!el || !el.getAttribute('data-timestamp')) {
            return;
        }
        registry.add(el);
        refreshElement(el);
        ensureTick();
    }

    function unregister(el) {
        registry.delete(el);
    }

    function scan(root) {
        var scope = root && root.querySelectorAll ? root : document;
        var nodes = scope.querySelectorAll ? scope.querySelectorAll('[data-timestamp]') : [];
        for (var i = 0; i < nodes.length; i++) {
            register(nodes[i]);
        }
    }

    function mount(el, timestamp, mode) {
        if (!el) {
            return;
        }
        var iso = toIso(timestamp);
        if (!iso) {
            return;
        }
        el.setAttribute('data-timestamp', iso);
        if (mode) {
            el.setAttribute('data-time-mode', mode);
        }
        register(el);
    }

    function setClockOffset(ms) {
        var next = Math.abs(ms) < 2000 ? 0 : Math.round(ms);
        if (next === clockOffsetMs) {
            return;
        }
        clockOffsetMs = next;
        refreshAll();
    }

    var CLOCK_KEY = 'lc_clock_offset_v1';
    var CLOCK_TTL_MS = 3600 * 1000;
    var lastResyncAt = 0;

    function requestClockResync() {
        if (Date.now() - lastResyncAt < 60000) {
            return;
        }
        lastResyncAt = Date.now();
        syncClock(true);
    }

    function syncClock(skipCache) {
        var base = scriptSrc.split('?')[0].replace(/\/assets\/js\/[^\/]*$/, '');
        if (!base || base === scriptSrc.split('?')[0] || typeof fetch !== 'function') {
            return;
        }
        if (!skipCache) {
            try {
                var cached = JSON.parse(global.localStorage.getItem(CLOCK_KEY) || 'null');
                if (cached && cached.b === base && Date.now() - cached.at < CLOCK_TTL_MS && Date.now() >= cached.at) {
                    setClockOffset(cached.o);
                    return;
                }
            } catch (e) {}
        }
        var sentAt = Date.now();
        fetch(base + '/api/time.php', { cache: 'no-store', credentials: 'omit' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                var gotAt = Date.now();
                var serverMs = data && Number(data.now_ms);
                // A slow round trip can't tell skew from latency.
                if (!serverMs || gotAt - sentAt > 5000) {
                    return;
                }
                var offset = serverMs - (sentAt + gotAt) / 2;
                setClockOffset(offset);
                try {
                    global.localStorage.setItem(CLOCK_KEY, JSON.stringify({ o: clockOffsetMs, at: gotAt, b: base }));
                } catch (e) {}
            })
            .catch(function () {});
    }

    global.LCTime = {
        parseTimestamp: parseTimestamp,
        toIso: toIso,
        nowMs: nowMs,
        nowIso: nowIso,
        setClockOffset: setClockOffset,
        formatRelative: formatRelative,
        formatAgo: relativeLabel,
        formatAbsolute: formatAbsolute,
        formatClock: formatClock,
        formatLocalTime: formatLocalTime,
        formatDateLabel: formatDateLabel,
        register: register,
        unregister: unregister,
        scan: scan,
        mount: mount,
        refreshAll: refreshAll
    };
    syncClock();
})(typeof window !== 'undefined' ? window : this);
