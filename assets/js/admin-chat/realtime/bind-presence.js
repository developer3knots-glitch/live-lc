/**
 * admin-chat/48f-realtime-bind-presence.js — WS visitor.presence / traffic / transfer
 */
    function bindAgentRtPresence(realtimeClient) {
realtimeClient.on('visitor.presence', function (payload) {
            var cid = parseInt(payload && payload.conversation_id, 10) || 0;
            if (!cid) return;
            var presence = payload && (payload.visitor_presence || payload);
            presence = normalizeVisitorPresence(presence) || presence;
            if (presence && !presenceMeansLeft(presence)) {
                presence = liftPresenceOverLeft(presence, cid);
            }
            if (presence) wsPresenceByCid[cid] = presence;
            // Presence paints UI only. Left/land/incoming alerts come from traffic.changed
            // (and conversation.updated) so the same leave cannot sound twice.
            // Pure WS paint — no HTTP reconcile (0 delay).
            // Selected chat: badge is the single writer (inbox + header state). Applying
            // inbox first then rejecting in the badge left TAB in the list + Left in the bar.
            if (selectedId && cid === selectedId) {
                // Never force past presence_ts — older Active must not stomp Minimized.
                setVisitorPresenceBadge(presence, { source: 'ws' });
                // Reopen bar only while CLOSED. Waiting/unassigned owns Assign UI alone.
                var rowStatusNow = conversationRowStatus(cid);
                if (rowStatusNow === 'closed' || rowStatusNow === 'waiting') {
                    // Badge already repainted; closed copy + Open bar / Assign bar follow the same rule.
                    renderThreadUi('visitor presence');
                } else {
                    syncOpenAssignBar(cid);
                }
            } else {
                applyVisitorPresenceToInbox(cid, presence);
            }
        });
        realtimeClient.on('traffic.changed', function (payload) {
            payload = payload || {};
            var presence = String(payload.presence || '').toLowerCase();
            if (presence === 'queued' || payload.is_incoming || payload.status === 'waiting') {
                if (window.LCNotifyIncoming) {
                    window.LCNotifyIncoming(payload);
                }
                return;
            }
            if (presence === 'left') {
                if (window.LCNotifyLeft) {
                    window.LCNotifyLeft(payload);
                } else if (window.LCNotifyLand) {
                    window.LCNotifyLand(Object.assign({}, payload, { notify: true, presence: 'left' }), 'ws');
                }
                return;
            }
            if (presence === 'chatting') {
                return;
            }
            // Only explicit land/return signals — never alert on bare traffic presence.
            var wantLand = payload.notify === true || payload.notify === 1 || payload.notify === '1'
                || payload.is_new === true || payload.is_new === 1 || payload.is_new === '1'
                || payload.returning === true || payload.returning === 1 || payload.returning === '1'
                || payload.is_returning === true || payload.is_returning === 1 || payload.is_returning === '1';
            if (wantLand && window.LCNotifyLand) {
                window.LCNotifyLand(payload, 'ws');
            }
        });
        realtimeClient.on('chat.transferred', function (payload) {
            var target = parseInt(payload && payload.target_agent_id, 10) || 0;
            if (target && myAgentId && target !== myAgentId) return;
            if (window.LCTransferNotify) {
                window.LCTransferNotify(payload || {});
            }
            var cid = parseInt(payload && payload.conversation_id, 10) || 0;
            if (cid) {
                upsertInboxRowFromRealtime(Object.assign({}, payload || {}, {
                    conversation_id: cid,
                    status: 'active'
                }));
            }
        });
        
    }
