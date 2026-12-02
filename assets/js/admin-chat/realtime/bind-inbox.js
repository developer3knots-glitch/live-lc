/**
 * admin-chat/realtime/bind-inbox.js — WS inbox.changed (no HTTP delay)
 */
    /** Another agent claimed a waiting chat — drop it from Unassigned for everyone else. */
    function applyPeerAssignmentLocally(payload) {
        payload = payload || {};
        var cid = parseInt(payload.conversation_id || payload.id, 10) || 0;
        if (!cid) return false;
        var status = String(payload.status || '').toLowerCase();
        if (status !== 'active') return false;
        var aid = parseInt(payload.agent_id, 10) || 0;
        if (aid < 1) return false;
        // Never revive a closed row from a stale active frame.
        if (conversationRowStatus(cid) === 'closed'
            && !payload.reopened_by && !payload.resumed && !payload.force_reopen
            && !payload.transferred && !payload.taken_over) {
            return false;
        }

        var patch = {
            id: cid,
            status: 'active',
            agent_id: aid,
            reopened_by: payload.reopened_by || undefined,
            resumed: payload.resumed || undefined,
            force_reopen: payload.force_reopen || undefined,
            transferred: payload.transferred || undefined,
            taken_over: payload.taken_over || undefined
        };
        if (payload.agent_name) patch.agent_name = payload.agent_name;
        if (payload.agent && payload.agent.name) patch.agent_name = payload.agent.name;
        if (payload.last_message) patch.last_message = payload.last_message;
        if (payload.message && (payload.message.message || payload.message.body)) {
            patch.last_message = payload.message.message || payload.message.body;
        }
        if (payload.last_message_at) patch.last_message_at = payload.last_message_at;
        else if (payload.message && payload.message.created_at) {
            patch.last_message_at = payload.message.created_at;
        }
        syncConversationListStatus(patch);
        refreshWaitingBadgeFromLocal();
        return true;
    }

    function refreshWaitingBadgeFromLocal() {
        var waiting = 0;
        (lastConversations || []).forEach(function (c) {
            if (c && String(c.status || '') === 'waiting') waiting += 1;
        });
        var badge = document.getElementById('lc-waiting-badge');
        if (!badge) return;
        if (waiting > 0) {
            badge.style.display = 'inline-flex';
            badge.textContent = waiting + ' incoming';
        } else {
            badge.style.display = 'none';
        }
    }

    function bindAgentRtInbox(realtimeClient) {
        realtimeClient.on('inbox.changed', function (payload) {
            var cid = parseInt(payload && payload.conversation_id, 10) || 0;
            var msg = payload && payload.message;
            var inboxStatus = String((payload && payload.status) || '').toLowerCase();
            var inboxAgent = parseInt(payload && payload.agent_id, 10) || 0;

            // Transfer / takeover — patch locally from the frame (no inbox HTTP).
            if (payload && (payload.transferred || payload.taken_over)) {
                upsertInboxRowFromRealtime(payload);
                if (cid && msg) patchInboxRowActivity(cid, msg, { countUnread: false });
                refreshWaitingBadgeFromLocal();
                return;
            }

            // Assign claim: always patch existing waiting rows to active (not only when missing).
            // Previously only seeded missing rows — peer agents kept seeing claimed chats in Unassigned.
            if (cid && inboxStatus === 'active' && inboxAgent > 0) {
                if (inboxHasConversation(cid) || currentTab === 'waiting' || currentTab === 'all') {
                    applyPeerAssignmentLocally(payload);
                } else if (inboxAgent === myAgentId) {
                    upsertInboxRowFromRealtime(payload);
                }
            } else if (cid && (inboxStatus === 'waiting'
                    || (inboxAgent > 0 && inboxAgent === myAgentId))) {
                if (!inboxHasConversation(cid)) {
                    upsertInboxRowFromRealtime(payload);
                }
            }

            // conversation.updated close is mirrored as inbox.changed — often with
            // status=closed and no message body. Must lock UI even without a bubble.
            if (cid && payload && String(payload.status || '') === 'closed') {
                if (isStaleAdminClose(cid, payload)) {
                    return;
                }
                if (msg && msg.id && selectedId === cid) {
                    appendLiveMessage(msg);
                }
                var inboxCloseMid = parseInt(payload.message_id, 10)
                    || parseInt(msg && msg.id, 10)
                    || 0;
                if (inboxCloseMid > 0) {
                    ignoreClosedBelowByCid[cid] = Math.max(
                        parseInt(ignoreClosedBelowByCid[cid], 10) || 0,
                        inboxCloseMid
                    );
                }
                ignoreClosedStatusUntilByCid[cid] = 0;
                if (String(payload.closed_by || '') === 'visitor') {
                    playNotifyEvent('chat_closed', 'close:' + cid);
                }
                applyConversationClosedLocally(cid, payload.closed_by || 'agent');
                return;
            }
            if (cid && (inboxStatus === 'active' || inboxStatus === 'waiting')) {
                noteAdminThreadReopened(cid, payload.message_id || (msg && msg.id) || 0);
                // Returning / reopen must flip closed → waiting in the list immediately.
                if (payload.reopened_by === 'visitor' || payload.resumed || inboxStatus === 'waiting') {
                    applyConversationWaitingLocally(cid, {
                        force: true,
                        fromReopen: payload.reopened_by === 'visitor' || !!payload.resumed,
                        fromVisitorMessage: !!(msg && msg.sender_type === 'visitor'),
                        message_id: payload.message_id || (msg && msg.id) || 0,
                        last_message: (msg && msg.message) || payload.last_message || undefined,
                        last_message_at: (msg && msg.created_at) || payload.last_message_at || undefined
                    });
                    if (!inboxHasConversation(cid)) {
                        upsertInboxRowFromRealtime(payload);
                    }
                }
            }
            if (cid && msg && msg.sender_type === 'visitor') {
                noteVisitorMessaging(cid, payload.visitor_presence, msg.created_at || payload.last_message_at);
            }
            if (selectedId && cid === selectedId) {
                if (msg && msg.id) {
                    appendLiveMessage(msg);
                    if (msg.sender_type === 'visitor') {
                        markPriorAgentTicksRead(parseInt(msg.id, 10) || 0);
                    }
                }
                clearLocalUnread(cid);
                if (msg && isLiveAgentJoinMessage(cid, msg)) {
                    applyAgentRejoinLocally(cid, msg);
                    return;
                }
                if (applyCloseFromRealtimeMessage(cid, msg)) return;
                if (msg && isContinueSystemMessage(msg)) {
                    applyConversationWaitingLocally(cid, {
                        force: true,
                        fromReopen: true,
                        message_id: msg.id || 0
                    });
                } else if (msg && msg.sender_type === 'visitor'
                    && (uiLooksClosedForSelected() || conversationRowStatus(cid) === 'closed'
                        || !inboxHasConversation(cid))) {
                    applyConversationWaitingLocally(cid, {
                        force: true,
                        fromVisitorMessage: true,
                        message_id: msg.id || 0,
                        last_message: msg.message || '',
                        last_message_at: msg.created_at || undefined
                    });
                    if (!inboxHasConversation(cid)) {
                        upsertInboxRowFromRealtime(Object.assign({}, payload, { status: 'waiting' }));
                    }
                }
                return;
            }
            if (applyCloseFromRealtimeMessage(cid, msg)) return;
            // Preview/status only — unread is owned by message.new (avoids double +N new).
            if (cid) {
                if (!patchInboxRowActivity(cid, msg, { countUnread: false })) {
                    // Missing row: only seed when the frame carries a real status.
                    // Defaulting to waiting made assigned chats vanish from My chats.
                    if (inboxStatus === 'active' || inboxStatus === 'waiting') {
                        upsertInboxRowFromRealtime(Object.assign({}, payload, {
                            status: inboxStatus
                        }));
                        patchInboxRowActivity(cid, msg, { countUnread: false });
                    } else if (msg && msg.sender_type === 'visitor'
                        && typeof scheduleInboxRefresh === 'function') {
                        scheduleInboxRefresh(250, false);
                    }
                }
            }
        });
    }
