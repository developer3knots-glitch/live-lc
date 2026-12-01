/**
 * assets/js/admin-traffic/04-admin-traffic.js — split from admin-traffic.js
 */
    function tickVisitTimers() {
        if (bodyEl) {
            bodyEl.querySelectorAll('.lc-traffic-time[data-visitor-id]').forEach(function (el) {
                var row = findVisitor(parseInt(el.getAttribute('data-visitor-id'), 10) || 0);
                if (!row) return;
                el.textContent = formatSiteTime(rowTimeSeconds(row));
            });
        }
        if (openMetaId) {
            var open = findVisitor(openMetaId);
            var meta = document.getElementById('lc-traffic-meta-time');
            if (open && meta) meta.textContent = formatSiteTime(rowTimeSeconds(open));
        }
    }

    function setVisitors(visitors, keepPage) {
        allVisitors = visitors || [];
        allVisitors.forEach(stampVisitTimer);
        if (!keepPage || resetPageOnNextLoad) {
            currentPage = 1;
        }
        resetPageOnNextLoad = false;
        paintPage();
    }

    function setCounts(counts) {
        counts = counts || {};
        root.querySelectorAll('[data-count]').forEach(function (el) {
            var key = el.getAttribute('data-count');
            el.textContent = String(counts[key] != null ? counts[key] : 0);
        });
    }

    function setTab(tab) {
        activeTab = tab || 'all';
        tabs.forEach(function (btn) {
            var on = btn.getAttribute('data-traffic-tab') === activeTab;
            btn.classList.toggle('is-active', on);
            btn.setAttribute('aria-selected', on ? 'true' : 'false');
        });
    }

    function buildUrl() {
        var url = base + '/api/agent-traffic.php?tab=' + encodeURIComponent(activeTab);
        if (searchQ) url += '&q=' + encodeURIComponent(searchQ);
        if (brandSelect && brandSelect.value && brandSelect.value !== '0') {
            url += '&brand=' + encodeURIComponent(brandSelect.value);
        }
        if (countrySelect && countrySelect.value) {
            url += '&country=' + encodeURIComponent(countrySelect.value);
        }
        return url;
    }

    function load(options) {
        options = options || {};
        if (options.resetPage) resetPageOnNextLoad = true;
        var quiet = !!options.quiet;
        if (loading) {
            pendingLoad = true;
            pendingLoadQuiet = quiet && pendingLoadQuiet !== false;
            return;
        }
        loading = true;
        if (refreshBtn && !quiet) refreshBtn.classList.add('is-spinning');
        fetch(buildUrl(), { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (!data || !data.success) throw new Error((data && data.error) || 'Failed');
                var visitors = data.visitors || [];
                var counts = data.counts || {};
                if (activeTab === 'all') {
                    visitors = mergeAllWithDeparted(visitors);
                    counts = Object.assign({}, counts, { all: visitors.length });
                }
                setCounts(counts);
                setVisitors(visitors, !resetPageOnNextLoad);
            })
            .catch(function () {
                if (bodyEl && !bodyEl.querySelector('tr[data-status]')) {
                    bodyEl.innerHTML = '<tr><td colspan="9">Could not load traffic. Retrying…</td></tr>';
                    bodyEl.dataset.paintKey = '';
                }
            })
            .finally(function () {
                loading = false;
                if (refreshBtn) refreshBtn.classList.remove('is-spinning');
                if (pendingLoad) {
                    var againQuiet = !!pendingLoadQuiet;
                    pendingLoad = false;
                    pendingLoadQuiet = false;
                    load({ quiet: againQuiet });
                }
            });
    }

    function loadSoon() {
        // Quiet page-hop coalescing only — lands use loadNow / optimistic paint.
        if (loadDebounce) clearTimeout(loadDebounce);
        loadDebounce = setTimeout(function () {
            loadDebounce = null;
            load({ quiet: true });
        }, 120);
    }

    function loadNow() {
        if (loadDebounce) {
            clearTimeout(loadDebounce);
            loadDebounce = null;
        }
        load({ quiet: true });
    }

    /** Instant row from WS traffic.changed — don't wait on HTTP for first paint. */
    function applyTrafficChangedLocally(payload) {
        payload = payload || {};
        var vid = parseInt(payload.visitor_id, 10) || 0;
        var uid = String(payload.visitor_uid || '');
        if (vid < 1 && !uid) return false;
        var presence = String(payload.presence || 'browsing').toLowerCase();
        var status = presence === 'left' ? 'left'
            : (presence === 'queued' || presence === 'chatting' || presence === 'browsing')
                ? presence
                : 'browsing';
        var name = String(payload.name || 'Visitor');
        var pageUrl = String(payload.page_url || payload.page_path || '');
        var patch = {
            visitor_id: vid || undefined,
            visitor_uid: uid || undefined,
            name: name,
            initials: (name.replace(/[^A-Za-z0-9]/g, ' ').trim().split(/\s+/).map(function (p) {
                return p.charAt(0);
            }).join('') || '?').slice(0, 2).toUpperCase(),
            email: String(payload.email || ''),
            ip: String(payload.ip || ''),
            page_url: pageUrl,
            page_path: String(payload.page_path || pageUrl),
            status: status,
            activity_label: status === 'left' ? 'Left website'
                : (status === 'queued' ? 'Incoming chat'
                    : (status === 'chatting' ? 'Chatting' : 'Browsing')),
            conversation_id: parseInt(payload.conversation_id, 10) || undefined,
            chat_url: payload.chat_url || undefined
        };
        var key = visitorKey(patch);
        var idx = -1;
        for (var i = 0; i < allVisitors.length; i++) {
            if (visitorKey(allVisitors[i]) === key
                || (vid > 0 && (parseInt(allVisitors[i].visitor_id, 10) || 0) === vid)) {
                idx = i;
                break;
            }
        }
        var tabOk = activeTab === 'all'
            || (activeTab === 'browsing' && status === 'browsing')
            || (activeTab === 'chatting' && (status === 'chatting' || status === 'queued'))
            || (activeTab === 'left' && status === 'left');
        if (idx >= 0) {
            var merged = Object.assign({}, allVisitors[idx], patch);
            stampVisitTimer(merged);
            allVisitors[idx] = merged;
            if (activeTab === 'all' && status !== 'left') {
                seenOnSite[key] = merged;
            }
            if (!tabOk && activeTab !== 'all') {
                allVisitors.splice(idx, 1);
            }
        } else if (tabOk && status !== 'left') {
            stampVisitTimer(patch);
            allVisitors.unshift(patch);
            if (activeTab === 'all') seenOnSite[key] = patch;
        } else {
            return false;
        }
        if (activeTab === 'all') {
            allSessionRows = allVisitors.slice();
        }
        // Force paint even if HTTP later returns the same set.
        if (bodyEl) bodyEl.dataset.paintKey = '';
        paintPage();
        return true;
    }

    function stopSchedule() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    /**
     * Quiet reconcile. WS frames paint instantly, but a phone that kills the tab
     * never sends Left and a frame dropped during reconnect is never resent —
     * without this the list stayed stale until the next event.
     */
    function schedule(ms) {
        stopSchedule();
        timer = setInterval(function () {
            if (document.hidden) return;
            load({ quiet: true });
        }, ms || 30000);
    }

    function initTrafficRealtime() {
        var cfg = window.LC_REALTIME || {};
        stopSchedule();
        if (cfg.mode !== 'ws' || !cfg.wsUrl || !window.LCRealtime) {
            load();
            schedule(10000);
            return;
        }
        fetch(base + '/api/realtime-token.php', { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (!data || !data.success || !data.token) {
                    load();
                    schedule(10000);
                    return;
                }
                if (realtimeClient && realtimeClient.disconnect) {
                    realtimeClient.disconnect();
                }
                realtimeClient = window.LCRealtime.create({
                    mode: 'ws',
                    wsUrl: cfg.wsUrl,
                    token: data.token,
                    fallbackPoll: function () { /* WS-only — no poll */ }
                });
                realtimeClient.on('connected', function () {
                    load();
                    schedule(30000);
                });
                realtimeClient.on('disconnected', function () {
                    schedule(10000);
                });
                realtimeClient.on('traffic.changed', function (payload) {
                    payload = payload || {};
                    if (payload.geo_only) {
                        loadSoon();
                        return;
                    }
                    var presence = String(payload.presence || '').toLowerCase();
                    var urgent = !!(payload.notify || payload.is_new || payload.is_incoming
                        || presence === 'queued' || presence === 'left' || presence === 'chatting');
                    // Paint immediately from the WS frame, then hydrate from API.
                    try { applyTrafficChangedLocally(payload); } catch (eLoc) { /* ignore */ }
                    if (urgent) loadNow();
                    else loadSoon();
                });
                realtimeClient.connect();
            })
            .catch(function () {
                load();
                schedule(10000);
            });
    }
