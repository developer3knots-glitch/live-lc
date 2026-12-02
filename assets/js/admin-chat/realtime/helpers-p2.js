/**
 * admin-chat/47-realtime-helpers-p2.js — Realtime helpers (part 2)
 */
    var lastPresenceStatusKey = '';
    var agentSawWidgetOpen = null;

    function resetPollTimers() {
        if (pollTimer) clearInterval(pollTimer);
        if (listTimer) clearInterval(listTimer);
        if (window.__lcReceiptTimer) clearInterval(window.__lcReceiptTimer);
        if (window.__lcJourneyTimer) clearInterval(window.__lcJourneyTimer);
        if (window.__lcPresenceTimer) clearInterval(window.__lcPresenceTimer);
        pollTimer = null;
        listTimer = null;
        window.__lcReceiptTimer = null;
        window.__lcJourneyTimer = null;
        window.__lcPresenceTimer = null;

        function syncReceiptsOnly(forceHttp) {
            if (!selectedId) return;
            // Prefer WS receipts; still allow a forced HTTP hydrate after send
            // so single ticks cannot stick when a message.receipts frame is missed.
            if (isRealtimeWsLive() && !forceHttp) return;
            fetch(base + '/api/agent-receipts.php?conversation_id=' + encodeURIComponent(selectedId), {
                credentials: 'same-origin',
                cache: 'no-store'
            })
                .then(function (r) { return r.json(); })
                .then(function (data) {
                    if (!data || !data.success || !data.receipts) return;
                    if ((parseInt(data.conversation_id, 10) || 0) !== selectedId) return;
                    lastAgentReceipts = data.receipts;
                    applyReceipts(data.receipts);
                })
                .catch(function () {});
        }
        // Explicit sync (post-send bursts) always hydrates from PHP as backup.
        window.__lcSyncReceiptsNow = function () { syncReceiptsOnly(true); };

        // Receipts: pure WS. One-shot hydrate only when socket is down (no interval).
        if (window.__lcReceiptTimer) {
            clearInterval(window.__lcReceiptTimer);
            window.__lcReceiptTimer = null;
        }
        if (!isRealtimeWsLive() && selectedId) {
            syncReceiptsOnly();
        }
        if (window.__lcReceiptVisHandler) {
            document.removeEventListener('visibilitychange', window.__lcReceiptVisHandler);
            window.__lcReceiptVisHandler = null;
        }
        window.__lcReceiptVisHandler = function () {
            if (!document.hidden && selectedId && !isRealtimeWsLive()) syncReceiptsOnly();
        };
        document.addEventListener('visibilitychange', window.__lcReceiptVisHandler);

        // Presence: pure WS while socket is live. HTTP only when WS is down.
        if (window.__lcPresenceTimer) clearInterval(window.__lcPresenceTimer);
        window.__lcPresenceTimer = null;
        if (window.__lcPresenceVisHandler) {
            document.removeEventListener('visibilitychange', window.__lcPresenceVisHandler);
            window.__lcPresenceVisHandler = null;
        }
        function syncPresenceOnly() {
            if (!selectedId) return;
            // Pure WS: no HTTP presence poll while realtime is connected
            if (isRealtimeWsLive()) return;
            if (document.hidden) return;
            fetch(base + '/api/agent-presence.php?conversation_id=' + encodeURIComponent(selectedId), {
                credentials: 'same-origin',
                cache: 'no-store'
            })
                .then(function (r) { return r.json(); })
                .then(function (data) {
                    if (!data || !data.success) return;
                    if ((parseInt(data.conversation_id, 10) || 0) !== selectedId) return;
                    applyPolledVisitorPresence({
                        id: selectedId,
                        visitor_presence: data.visitor_presence,
                        visitor_left_site_at: data.visitor_left_site_at || null
                    });
                })
                .catch(function () {});
        }
        // WS-only: no presence HTTP interval. Visibility handler may one-shot when down.
        if (window.__lcPresenceTimer) {
            clearInterval(window.__lcPresenceTimer);
            window.__lcPresenceTimer = null;
        }
        window.__lcPresenceVisHandler = function () {
            if (!document.hidden && selectedId && !isRealtimeWsLive()) syncPresenceOnly();
        };
        document.addEventListener('visibilitychange', window.__lcPresenceVisHandler);

        // Safety net: Pure WS can miss a close frame — on tab focus, confirm selected status
        if (window.__lcCloseReconcileVisHandler) {
            document.removeEventListener('visibilitychange', window.__lcCloseReconcileVisHandler);
        }
        window.__lcCloseReconcileVisHandler = function () {
            if (document.hidden || !selectedId) return;
            if (uiLooksClosedForSelected() || conversationRowStatus(selectedId) === 'closed') return;
            reconcileSelectedClosedStatus();
        };
        document.addEventListener('visibilitychange', window.__lcCloseReconcileVisHandler);
        if (selectedId && !isRealtimeWsLive()) syncPresenceOnly();

        // Pure WS forever — never start agent-poll / inbox list / journey timers,
        // even when the socket is down. Live updates come from WS only.
        pollTimer = null;
        listTimer = null;
        window.__lcJourneyTimer = null;
    }

    function maxPaintedMessageId() {
        if (!messagesEl) return 0;
        var max = 0;
        messagesEl.querySelectorAll('.lc-msg[data-id]').forEach(function (el) {
            if (el.classList.contains('is-note') || el.getAttribute('data-history') === '1') return;
            var id = parseInt(el.getAttribute('data-id'), 10) || 0;
            if (id > max) max = id;
        });
        return max;
    }

    function scheduleMessageGapFill(cursor, pollOpts) {
        // Agent poll removed — never HTTP gap-fill.
        return;
    }

    var pendingLiveById = {};

    function rememberLiveMessage(m) {
        var mid = parseInt(m && m.id, 10) || 0;
        if (mid < 1) return;
        pendingLiveById[mid] = m;
    }

    function clearPendingLiveMessages() {
        pendingLiveById = {};
    }

    /**
     * First current-chat bubble with a higher id than mid. Earlier chats painted above
     * (data-history) are skipped: a same-IP thread there can have higher ids and used to
     * pull new messages up into the history block.
     */
    function messageNodeAfterId(mid, skipEl) {
        if (!messagesEl || mid < 1) return null;
        var nodes = messagesEl.querySelectorAll('.lc-msg[data-id]');
        for (var i = 0; i < nodes.length; i++) {
            if (nodes[i] === skipEl || nodes[i].getAttribute('data-history') === '1') continue;
            var raw = nodes[i].getAttribute('data-id') || '';
            if (raw.indexOf('temp_') === 0) continue;
            if ((parseInt(raw, 10) || 0) > mid) return nodes[i];
        }
        return null;
    }

    function placeLiveMessageHtml(m) {
        var html = renderMessage(m);
        if (!html || !messagesEl) return;
        var after = messageNodeAfterId(parseInt(m.id, 10) || 0, null);
        if (after) {
            after.insertAdjacentHTML('beforebegin', html);
            return;
        }
        messagesEl.insertAdjacentHTML('beforeend', html);
    }

    /** A sent bubble just got its real id: move it to its id order (an earlier visitor line may sit below it). */
    function placeConfirmedMessageEl(el) {
        var mid = parseInt(el && el.getAttribute('data-id'), 10) || 0;
        var after = messageNodeAfterId(mid, el);
        if (after && el.nextElementSibling !== after) {
            after.parentNode.insertBefore(el, after);
        }
    }

    function flushPendingLiveMessages() {
        if (!messagesEl) return;
        var ids = Object.keys(pendingLiveById).map(function (k) {
            return parseInt(k, 10) || 0;
        }).filter(function (id) { return id > 0; });
        ids.sort(function (a, b) { return a - b; });
        ids.forEach(function (id) {
            var row = pendingLiveById[id];
            delete pendingLiveById[id];
            if (!row) return;
            if (messagesEl.querySelector('.lc-msg[data-id="' + id + '"]')) return;
            placeLiveMessageHtml(row);
        });
    }

    function appendLiveMessage(m) {
        if (!m || !messagesEl) return;
        var mid = parseInt(m.id, 10) || 0;
        var domId = mid > 0 ? String(mid) : (m.id ? String(m.id) : '');
        // Close lines must still paint when the server omits a numeric id.
        if (!domId || (mid < 1 && m.sender_type !== 'system')) return;
        if (needsFullHistory && mid > 0) rememberLiveMessage(m);
        if (messagesEl.querySelector('.lc-msg[data-id="' + domId + '"]')) {
            if (mid > lastMsgId) lastMsgId = mid;
            return;
        }
        // Only reconcile OUR optimistic reply — missing sender_id must NOT count as own
        // (that used to steal/suppress attending-agent bubbles for supervisors).
        var senderId = parseInt(m.sender_id, 10) || 0;
        var isOwnAgentMsg = m.sender_type === 'agent' && senderId > 0 && senderId === myAgentId;
        if (isOwnAgentMsg && m.message) {
            var temps = messagesEl.querySelectorAll('.lc-msg.agent[data-id^="temp_"]');
            var matched = null;
            var want = String(m.message).trim();
            for (var i = 0; i < temps.length; i++) {
                var body = temps[i].querySelector('.lc-msg-body');
                var text = body ? (body.textContent || '').trim() : '';
                if (text === want) {
                    matched = temps[i];
                    break;
                }
            }
            if (matched) {
                matched.setAttribute('data-id', String(mid));
                placeConfirmedMessageEl(matched);
                if (m.created_at && window.LCTime) {
                    var timeEl = matched.querySelector('.lc-time[data-timestamp], [data-timestamp]');
                    if (timeEl) {
                        window.LCTime.mount(timeEl, m.created_at, 'clock');
                    }
                }
                if (m.delivery_status || m.is_read) {
                    var status = m.delivery_status || (m.is_read ? 'read' : (m.is_delivered ? 'delivered' : 'sent'));
                    setAgentMsgTickStatus(matched, status);
                }
                if (mid > lastMsgId) lastMsgId = mid;
                flushPendingReceiptForId(mid);
                return;
            }
        }
        if (m.sender_type === 'system' && absorbPresenceLog(m.message, mid)) {
            syncBadgeFromPresenceLog(m.message, selectedId, m.created_at);
            if (mid > lastMsgId) lastMsgId = mid;
            return;
        }
        placeLiveMessageHtml(m);
        if (mid > lastMsgId) lastMsgId = mid;
        if (window.LCTime) window.LCTime.scan(messagesEl);
        // Same account on another browser has no local temp bubble.
        // Pin the new line the same way a visitor message is pinned.
        stickToBottom = true;
        scrollMessagesToBottom(true);
        if (m.sender_type === 'system' && isPresenceLogText(m.message)) {
            syncBadgeFromPresenceLog(m.message, selectedId, m.created_at);
        }
        // Any path that paints a close system line must lock the composer immediately
        if (selectedId && isCloseSystemMessage(m)) {
            applyCloseFromRealtimeMessage(selectedId, m);
        }
        if (m.sender_type === 'visitor') {
            // Poll and staff.message used to paint the bubble and leave LEFT SITE up.
            noteVisitorMessaging(selectedId, null, m.created_at);
            setPeerTypingVisible(false);
            markPriorAgentTicksRead(mid);
            if (!recentContinue(selectedId)) {
                playIncomingSound('message_here', 'msg:' + mid);
            }
        }
    }
