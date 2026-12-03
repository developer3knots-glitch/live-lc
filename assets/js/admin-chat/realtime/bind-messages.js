/**
 * admin-chat/48c-realtime-bind-messages.js — WS message.new / staff.message
 */
    function bindAgentRtMessages(realtimeClient) {
realtimeClient.on('message.new', function (payload) {
            var cid = parseInt(payload && payload.conversation_id, 10) || 0;
            var msg = payload && payload.message;
            if (cid && msg && msg.sender_type === 'system' && isPresenceLogText(msg.message)) {
                syncBadgeFromPresenceLog(msg.message, cid, msg.created_at);
            }
            if (cid && msg && msg.sender_type === 'visitor') {
                // Message means draft was sent — clear sticky, but keep a newer draft.
                clearStickyVisitorDraft(cid, msg.message || '');
                noteVisitorMessaging(cid, payload && payload.visitor_presence, msg.created_at);
            }
            if (handleStaffMessagePayload(payload)) {
                if (msg && msg.sender_type === 'visitor') {
                    if (uiLooksClosedForSelected() || conversationRowStatus(cid) === 'closed') {
                        applyConversationWaitingLocally(cid, {
                            force: true,
                            fromVisitorMessage: true,
                            last_message: msg.message || '',
                            last_message_at: msg.created_at || undefined
                        });
                    }
                } else if (msg && isLiveAgentJoinMessage(cid, msg)) {
                    applyAgentRejoinLocally(cid, msg);
                } else if (msg && isContinueSystemMessage(msg)) {
                    applyConversationWaitingLocally(cid, { force: true, fromReopen: true });
                } else {
                    applyCloseFromRealtimeMessage(cid, msg);
                }
                return;
            }
            if (cid && msg && isLiveAgentJoinMessage(cid, msg)) {
                applyAgentRejoinLocally(cid, msg);
            } else if (cid && msg && (isContinueSystemMessage(msg)
                    || (msg.sender_type === 'visitor'
                        && (conversationRowStatus(cid) === 'closed' || !inboxHasConversation(cid))))) {
                // Purged closed row must still reopen instantly (returning visitor).
                applyConversationWaitingLocally(cid, {
                    force: true,
                    fromReopen: !!isContinueSystemMessage(msg),
                    fromVisitorMessage: msg.sender_type === 'visitor',
                    last_message: msg.message || undefined,
                    last_message_at: msg.created_at || undefined
                });
                if (!inboxHasConversation(cid)) {
                    // Only seed waiting for real reopen/continue — never demote unknown rows.
                    var seedPayload = {
                        conversation_id: cid,
                        message: msg,
                        visitor_presence: payload && payload.visitor_presence,
                        is_returning: payload && payload.is_returning,
                        visitor_name: payload && (payload.visitor_name || payload.name),
                        visitor_uid: payload && payload.visitor_uid,
                        visitor_id: payload && payload.visitor_id
                    };
                    if (isContinueSystemMessage(msg) || conversationRowStatus(cid) === 'closed') {
                        seedPayload.status = 'waiting';
                        seedPayload.agent_id = 0;
                        seedPayload.reopened_by = isContinueSystemMessage(msg) ? 'visitor' : undefined;
                        upsertInboxRowFromRealtime(seedPayload);
                    } else if (typeof scheduleInboxRefresh === 'function') {
                        scheduleInboxRefresh(250, false);
                    }
                }
            } else {
                applyCloseFromRealtimeMessage(cid, msg);
            }
            if (cid && !patchInboxRowActivity(cid, msg)) {
                // Row missing — do NOT invent waiting/agent_id 0 (that hid My chats).
                // Prefer status from the frame; otherwise refresh inbox from API.
                if (msg && (msg.sender_type === 'visitor' || isContinueSystemMessage(msg))) {
                    var frameStatus = String((payload && payload.status) || '').toLowerCase();
                    if (frameStatus === 'active' || frameStatus === 'waiting') {
                        upsertInboxRowFromRealtime(Object.assign({}, payload || {}, {
                            conversation_id: cid,
                            status: frameStatus,
                            message: msg
                        }));
                        patchInboxRowActivity(cid, msg);
                    } else if (typeof scheduleInboxRefresh === 'function') {
                        scheduleInboxRefresh(250, false);
                    }
                }
            }
            if (cid && inboxHasConversation(cid)) {
                if (msg && (isPresenceLogText(msg.message) || isInactivityNotice(msg))) {
                    return;
                }
                // Never bell on agent/system lines (own reply used to ding every send).
                if (msg && isContinueSystemMessage(msg)) {
                    if (!recentContinue(cid)) {
                        playIncomingSound('chat_continued', 'cont:' + cid);
                    }
                    return;
                }
                if (!msg || msg.sender_type !== 'visitor') {
                    return;
                }
                if (recentContinue(cid)) {
                    return;
                }
                // Open thread while agent is actively focused: bubble is enough.
                // Unfocused / background window still needs Settings → message_here banner.
                if (cid === selectedId) {
                    var pageHidden = false;
                    try {
                        pageHidden = !!(window.LCNotifyPageHidden && window.LCNotifyPageHidden())
                            || document.hidden
                            || document.visibilityState === 'hidden'
                            || (typeof document.hasFocus === 'function' && !document.hasFocus());
                    } catch (eHid) { /* ignore */ }
                    if (!pageHidden) {
                        return;
                    }
                    playIncomingSound('message_here', 'msg:' + (msg.id || cid));
                    return;
                }
                playIncomingSound('message_other', 'msg:' + (msg.id || cid));
            }
        });
        // Proven staff-room path (same as notes) — supervisors get agent replies here
        realtimeClient.on('staff.message', function (payload) {
            var cid = parseInt(payload && payload.conversation_id, 10) || 0;
            var msg = payload && payload.message;
            handleStaffMessagePayload(payload);
            // Close system lines often arrive only on staff.message (peers_only / nowait
            // races). Apply closed UI even when message.new already painted the bubble.
            if (msg && isLiveAgentJoinMessage(cid, msg)) {
                applyAgentRejoinLocally(cid, msg);
                return;
            }
            if (applyCloseFromRealtimeMessage(cid, msg)) return;
            if (msg && isContinueSystemMessage(msg) && cid) {
                applyConversationWaitingLocally(cid, {
                    force: true,
                    fromReopen: true,
                    message_id: msg.id || 0
                });
            }
        });
        
    }
