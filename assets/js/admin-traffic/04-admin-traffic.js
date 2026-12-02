/**
 * assets/js/admin-traffic/04-admin-traffic.js — split from admin-traffic.js
 */
    function tickVisitTimers() {
        if (bodyEl) {
            bodyEl.querySelectorAll('.lc-traffic-time[data-visit-key]').forEach(function (el) {
                var row = findVisitByKey(el.getAttribute('data-visit-key') || '');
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

    function findVisitByKey(key) {
        for (var i = 0; i < allVisitors.length; i++) {
            if (visitorKey(allVisitors[i]) === key) return allVisitors[i];
        }
        return null;
    }

    /** Row belongs to this frame's visitor and visit (an older visit's row is its own row). */
    function rowMatchesFrame(row, uid, vid, visitKey) {
        var same = (uid && String(row.visitor_uid || '') === uid)
            || (vid > 0 && (parseInt(row.visitor_id, 10) || 0) === vid);
        if (!same) return false;
        return !(visitKey && row.visit_key && String(row.visit_key) !== visitKey);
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
                    bodyEl.innerHTML = '<tr><td colspan="10">Could not load traffic. Retrying…</td></tr>';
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

    function rowHasOpenChat(row) {
        return !!row && (row.status === 'chatting' || row.status === 'queued')
            && (parseInt(row.conversation_id, 10) || 0) > 0;
    }

    function trafficActivityLabel(status, visitorLeft) {
        if (status === 'left') return 'Left website';
        if (status === 'queued') return 'Incoming chat';
        if (status === 'chatting') return visitorLeft ? 'Chatting (left website)' : 'Chatting';
        return 'Browsing';
    }

    /** Chat closed: flip status and drop the chat fields; name/IP/page stay from the row. */
    function applyChatEndedLocally(payload) {
        var vid = parseInt(payload.visitor_id, 10) || 0;
        var uid = String(payload.visitor_uid || '');
        var endedCid = parseInt(payload.ended_conversation_id, 10) || 0;
        var visitKey = String(payload.visit_key || '');
        var status = String(payload.presence || '').toLowerCase() === 'left' ? 'left' : 'browsing';
        var clock = parseInt(payload.time_on_pages_seconds, 10);
        var hit = false;
        allVisitors = allVisitors.map(function (row) {
            var rowCid = parseInt(row.conversation_id, 10) || 0;
            if (!rowMatchesFrame(row, uid, vid, visitKey) && !(endedCid > 0 && rowCid === endedCid)) return row;
            // A newer chat already painted on this row wins over the old close.
            if (endedCid > 0 && rowCid > 0 && rowCid !== endedCid) return row;
            hit = true;
            var next = Object.assign({}, row, {
                status: status,
                activity_label: status === 'left' ? 'Left website' : 'Browsing',
                conversation_id: null,
                conversation_status: null,
                chat_url: null,
                same_ip_chat_url: null,
                agent_id: null,
                agent_name: '',
                visitor_left: false,
                time_on_pages_seconds: isNaN(clock) ? rowTimeSeconds(row) : Math.max(0, clock)
            });
            delete next._timeBase;
            delete next._timeAt;
            delete next._timeTicking;
            delete next._timeFrozen;
            delete frozenSiteTime[visitorKey(next)];
            stampVisitTimer(next);
            if (activeTab === 'all' && status !== 'left') seenOnSite[visitorKey(next)] = next;
            return next;
        });
        if (!hit) return false;
        if (activeTab !== 'all') {
            allVisitors = allVisitors.filter(function (row) {
                return activeTab === row.status || (activeTab === 'chatting' && row.status === 'queued');
            });
        } else {
            allSessionRows = allVisitors.slice();
        }
        if (bodyEl) bodyEl.dataset.paintKey = '';
        paintPage();
        return true;
    }

    /** Instant row from WS traffic.changed — don't wait on HTTP for first paint. */
    function applyTrafficChangedLocally(payload) {
        payload = payload || {};
        if (payload.chat_ended) return applyChatEndedLocally(payload);
        var vid = parseInt(payload.visitor_id, 10) || 0;
        var uid = String(payload.visitor_uid || '');
        if (vid < 1 && !uid) return false;
        var presence = String(payload.presence || 'browsing').toLowerCase();
        var visitKey = String(payload.visit_key || '');
        var idx = -1;
        for (var i = 0; i < allVisitors.length; i++) {
            if (rowMatchesFrame(allVisitors[i], uid, vid, visitKey)) {
                idx = i;
                break;
            }
        }
        var existing = idx >= 0 ? allVisitors[idx] : null;

        // Only fields the frame carries — a slim frame must not blank the name/IP/page.
        var patch = {};
        if (vid > 0) patch.visitor_id = vid;
        if (uid) patch.visitor_uid = uid;
        if (visitKey) patch.visit_key = visitKey;
        if (!existing && visitKey) {
            // New visit of a known visitor: start from the old row's identity, not its visit.
            for (var j = 0; j < allVisitors.length; j++) {
                if (rowMatchesFrame(allVisitors[j], uid, vid, '')) {
                    ['name', 'initials', 'email', 'ip', 'country', 'country_code', 'device', 'device_os',
                        'device_browser', 'device_label', 'brand_id', 'brand_key', 'brand_name'].forEach(function (f) {
                        if (allVisitors[j][f] != null) patch[f] = allVisitors[j][f];
                    });
                    break;
                }
            }
        }
        if (payload.name || (!existing && !patch.name)) {
            var name = String(payload.name || 'Visitor');
            patch.name = name;
            patch.initials = (name.replace(/[^A-Za-z0-9]/g, ' ').trim().split(/\s+/).map(function (p) {
                return p.charAt(0);
            }).join('') || '?').slice(0, 2).toUpperCase();
        }
        if (payload.email) patch.email = String(payload.email);
        if (payload.ip) patch.ip = String(payload.ip);
        if (payload.page_url || payload.page_path) {
            patch.page_url = String(payload.page_url || payload.page_path);
            patch.page_path = String(payload.page_path || payload.page_url);
        }

        var status;
        if (presence === 'queued' || presence === 'chatting') {
            status = presence;
            var cid = parseInt(payload.conversation_id, 10) || 0;
            if (cid > 0) {
                patch.conversation_id = cid;
                if (payload.chat_url) patch.chat_url = String(payload.chat_url);
                else if (!existing || (parseInt(existing.conversation_id, 10) || 0) !== cid) patch.chat_url = null;
            }
            patch.visitor_left = !!payload.visitor_left;
        } else if (rowHasOpenChat(existing)) {
            // Page hops / leave of a visitor in chat: the chat owns the status until chat_ended.
            status = existing.status;
            patch.visitor_left = presence === 'left';
        } else {
            status = presence === 'left' ? 'left' : 'browsing';
            patch.visitor_left = false;
        }
        patch.status = status;
        patch.activity_label = trafficActivityLabel(status, patch.visitor_left);

        // Clock: server value when sent, else carry the row's running value on.
        var clock = parseInt(payload.time_on_pages_seconds, 10);
        if (isNaN(clock) && existing) clock = rowTimeSeconds(existing);
        if (!isNaN(clock)) {
            patch.time_on_pages_seconds = Math.max(0, clock);
            delete frozenSiteTime[visitorKey(existing || patch)];
        }

        var tabOk = activeTab === 'all'
            || (activeTab === 'browsing' && status === 'browsing')
            || (activeTab === 'chatting' && (status === 'chatting' || status === 'queued'))
            || (activeTab === 'queued' && status === 'queued')
            || (activeTab === 'left' && status === 'left');
        if (idx >= 0) {
            var merged = Object.assign({}, existing, patch);
            if (!isNaN(clock) && status !== 'left' && !merged.visitor_left) {
                // A return visit restarts the clock, so the old landing time no longer applies.
                var implied = landedFromClock(clock);
                var known = Date.parse(merged.landed_at || '');
                if (isNaN(known) || Math.abs(known - Date.parse(implied)) > 120000) {
                    merged.landed_at = implied;
                }
            }
            if (!isNaN(clock)) {
                delete merged._timeBase;
                delete merged._timeAt;
                delete merged._timeTicking;
                delete merged._timeFrozen;
            }
            stampVisitTimer(merged);
            allVisitors[idx] = merged;
            if (activeTab === 'all' && status !== 'left') {
                seenOnSite[visitorKey(merged)] = merged;
            }
            if (!tabOk && activeTab !== 'all') {
                allVisitors.splice(idx, 1);
            }
        } else if (tabOk && status !== 'left') {
            if (!patch.landed_at && !isNaN(clock)) patch.landed_at = landedFromClock(clock);
            stampVisitTimer(patch);
            allVisitors.unshift(patch);
            if (activeTab === 'all') seenOnSite[visitorKey(patch)] = patch;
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
                    var urgent = !!(payload.notify || payload.is_new || payload.is_incoming || payload.chat_ended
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
