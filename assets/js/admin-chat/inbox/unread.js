/**
 * admin-chat/18-inbox-unread.js — Inbox unread + activity patch
 */
    /** @returns {boolean} true if this message id was already counted for unread */

    function markInboxUnreadSeen(conversationId, messageId) {
        var cid = parseInt(conversationId, 10) || 0;
        var mid = parseInt(messageId, 10) || 0;
        if (!cid || !mid) return false;
        if (!inboxUnreadSeenByCid[cid]) inboxUnreadSeenByCid[cid] = {};
        if (inboxUnreadSeenByCid[cid][mid]) return true;
        inboxUnreadSeenByCid[cid][mid] = true;
        return false;
    }

    function patchInboxRowActivity(conversationId, messagePayload, opts) {
        opts = opts || {};
        var id = parseInt(conversationId, 10) || 0;
        if (!id) return false;
        var found = false;
        var msg = messagePayload || {};
        var text = String(msg.message || msg.body || '').trim();
        var sender = String(msg.sender_type || '');
        var mid = parseInt(msg.id, 10) || parseInt(msg.message_id, 10) || 0;
        // inbox.changed often mirrors message.new — preview/time only unless countUnread:true
        var countUnread = opts.countUnread !== false;
        // Presence lines (e.g. minimize) are transcript-only: the API preview skips system
        // messages, so the row's preview/time must not change either.
        var presenceLine = sender === 'system' && isPresenceLogText(text);
        lastConversations = (lastConversations || []).map(function (row) {
            if ((parseInt(row.id, 10) || 0) !== id) return row;
            found = true;
            if (presenceLine) return row;
            var next = Object.assign({}, row);
            if (text) {
                next.last_message = text.slice(0, 200);
            }
            if (countUnread && sender === 'visitor' && id !== selectedId) {
                // Same message.id from dual publish + ping replay must not inflate "N new".
                var already = mid > 0 ? markInboxUnreadSeen(id, mid) : false;
                if (!already) {
                    next.unread = (parseInt(next.unread, 10) || 0) + 1;
                }
            }
            // Update preview/time fields but do NOT reshuffle list order
            if (msg.created_at) {
                next.last_message_at = msg.created_at;
            }
            return next;
        });
        if (!found) return false;
        paintConversationList(filterConversations(lastConversations));
        return true;
    }

    function pruneInboxStableIds() {
        var alive = {};
        (lastConversations || []).forEach(function (row) {
            var id = parseInt(row.id, 10) || 0;
            if (id > 0) alive[id] = true;
        });
        inboxStableIds = (inboxStableIds || []).filter(function (id) {
            return !!alive[parseInt(id, 10) || 0];
        });
    }

    function clearLocalUnread(conversationId) {
        var id = parseInt(conversationId, 10) || 0;
        if (!id) return;
        if (inboxUnreadSeenByCid[id]) {
            delete inboxUnreadSeenByCid[id];
        }
        var changed = false;
        lastConversations = (lastConversations || []).map(function (row) {
            if (parseInt(row.id, 10) !== id) return row;
            if (!(parseInt(row.unread, 10) > 0)) return row;
            changed = true;
            return Object.assign({}, row, { unread: 0 });
        });
        if (changed) {
            paintConversationList(filterConversations(lastConversations));
        }
    }

    function inboxHasConversation(cid) {
        cid = parseInt(cid, 10) || 0;
        if (!cid || !lastConversations) return false;
        for (var hi = 0; hi < lastConversations.length; hi++) {
            if ((parseInt(lastConversations[hi].id, 10) || 0) === cid) return true;
        }
        return false;
    }

    /**
     * Instant All-tab seed from a WS frame — no HTTP, no delay.
     * Returning / reopen / new waiting must appear the moment the event lands.
     */
    function upsertInboxRowFromRealtime(payload) {
        payload = payload || {};
        var cid = parseInt(payload.conversation_id || payload.id, 10) || 0;
        if (!cid) return false;
        var status = String(payload.status || '').toLowerCase();
        if (status !== 'waiting' && status !== 'active') {
            status = '';
        }
        var msg = payload.message;
        var existing = null;
        for (var i = 0; i < (lastConversations || []).length; i++) {
            if ((parseInt(lastConversations[i].id, 10) || 0) === cid) {
                existing = lastConversations[i];
                break;
            }
        }
        var existingStatus = existing ? String(existing.status || '') : '';
        var existingAgent = existing ? (parseInt(existing.agent_id, 10) || 0) : 0;
        // Never invent waiting/unassigned over a live assigned chat — that yanked
        // rows out of My chats whenever messages arrived without status in the frame.
        if (!status) {
            status = existingStatus === 'active' || existingStatus === 'waiting'
                ? existingStatus
                : 'waiting';
        }
        if (existingStatus === 'active' && existingAgent > 0 && status === 'waiting'
            && !payload.reopened_by && !payload.resumed && !payload.force_waiting
            && !payload.transferred && !payload.taken_over) {
            status = 'active';
        }
        var nextAgent = payload.agent_id !== undefined && payload.agent_id !== null
            ? (parseInt(payload.agent_id, 10) || 0)
            : existingAgent;
        if (status === 'active' && !nextAgent && existingAgent > 0) {
            nextAgent = existingAgent;
        }
        var row = Object.assign({}, existing || {}, {
            id: cid,
            status: status,
            agent_id: nextAgent,
            visitor_name: payload.visitor_name || payload.name
                || (existing && existing.visitor_name) || 'Visitor',
            visitor_uid: payload.visitor_uid || (existing && existing.visitor_uid) || '',
            visitor_id: parseInt(payload.visitor_id, 10) || (existing && existing.visitor_id) || 0,
            visitor_ip: payload.visitor_ip || (existing && existing.visitor_ip) || '',
            visitor_email: payload.visitor_email !== undefined
                ? payload.visitor_email
                : (existing && existing.visitor_email),
            visitor_phone: payload.visitor_phone !== undefined
                ? payload.visitor_phone
                : (existing && existing.visitor_phone),
            brand_id: parseInt(payload.brand_id, 10) || (existing && existing.brand_id) || 0,
            brand_name: payload.brand_name || (existing && existing.brand_name) || '',
            is_returning: payload.is_returning != null
                ? payload.is_returning
                : (payload.returning != null
                    ? payload.returning
                    : (existing && existing.is_returning)),
            last_message: (msg && (msg.message || msg.body))
                || payload.last_message
                || (existing && existing.last_message)
                || '',
            last_message_at: (msg && msg.created_at)
                || payload.last_message_at
                || (existing && existing.last_message_at)
                || serverNowIso(),
            started_at: payload.started_at || (existing && existing.started_at) || serverNowIso(),
            unread: selectedId === cid
                ? 0
                : (existing ? (parseInt(existing.unread, 10) || 0) : (status === 'waiting' ? 1 : 0))
        });
        if (payload.agent_name) row.agent_name = payload.agent_name;
        if (payload.agent && payload.agent.name) row.agent_name = payload.agent.name;
        if (payload.visitor_presence) row.visitor_presence = payload.visitor_presence;
        if (payload.is_supervising !== undefined) row.is_supervising = payload.is_supervising;
        syncConversationListStatus(row);
        return true;
    }

    function syncConversationListStatus(c) {
        if (!c || !c.id) return;
        var id = parseInt(c.id, 10);
        if (!id) return;
        var status = String(c.status || '');
        if (!status) return;
        var found = false;
        var beforeKey = inboxListPaintKey(lastConversations);
        lastConversations = (lastConversations || []).map(function (row) {
            if (parseInt(row.id, 10) !== id) return row;
            found = true;
            var prevStatus = String(row.status || '');
            // Closed stays closed unless this frame is an explicit reopen/claim.
            var reopenOk = !!(c.reopened_by || c.resumed || c.force_reopen
                || c.transferred || c.taken_over);
            if (prevStatus === 'closed' && status === 'active' && !reopenOk) {
                status = 'closed';
            }
            var next = Object.assign({}, row, { status: status });
            if (c.agent_name) next.agent_name = c.agent_name;
            if (c.agent_id !== undefined && c.agent_id !== null) {
                var nextAid = parseInt(c.agent_id, 10) || 0;
                var prevAid = parseInt(row.agent_id, 10) || 0;
                // Active + agent_id:0 would drop the row from My chats. Only clear
                // assignee when status is waiting/closed (real unassign / close).
                if (nextAid > 0 || status === 'waiting' || status === 'closed') {
                    next.agent_id = nextAid;
                } else if (prevAid > 0 && status === 'active') {
                    next.agent_id = prevAid;
                }
            }
            if (c.visitor_ip) next.visitor_ip = c.visitor_ip;
            if (c.visitor_email !== undefined) next.visitor_email = c.visitor_email;
            if (c.visitor_phone !== undefined) next.visitor_phone = c.visitor_phone;
            if (c.visitor_name) next.visitor_name = c.visitor_name;
            if (c.visitor_uid) next.visitor_uid = c.visitor_uid;
            if (c.visitor_id) next.visitor_id = c.visitor_id;
            if (c.brand_id) next.brand_id = c.brand_id;
            if (c.brand_name) next.brand_name = c.brand_name;
            if (c.is_returning !== undefined) next.is_returning = c.is_returning;
            if (c.last_message) next.last_message = c.last_message;
            if (c.last_message_at) next.last_message_at = c.last_message_at;
            if (c.started_at) next.started_at = c.started_at;
            if (c.visitor_presence) next.visitor_presence = c.visitor_presence;
            // Open chat is being viewed — don't keep stale unread badge
            if (selectedId && id === selectedId) {
                next.unread = 0;
            } else if (c.unread !== undefined) {
                next.unread = c.unread;
            }
            return next;
        });
        if (!found) {
            // Seed live rows onto All/Unassigned instantly (returning must not wait on HTTP).
            var seedOk = inboxSearch || conversationMatchesTab(c, currentTab);
            if (!seedOk && currentTab === 'all' && inboxStatusIsLive(status)) {
                seedOk = true;
            }
            if (seedOk) {
                var seeded = Object.assign({}, c);
                if (selectedId && id === selectedId) seeded.unread = 0;
                if (!seeded.visitor_name) seeded.visitor_name = 'Visitor';
                // New chat → always top of All / My chats / Unassigned.
                lastConversations = applyStableInboxOrder([seeded].concat(lastConversations || []));
                if (typeof promoteInboxConversationToTop === 'function') {
                    promoteInboxConversationToTop(id);
                }
            }
        } else {
            var kept = null;
            for (var ki = 0; ki < lastConversations.length; ki++) {
                if ((parseInt(lastConversations[ki].id, 10) || 0) === id) {
                    kept = lastConversations[ki];
                    break;
                }
            }
            // Tab mismatch may hide a row — never purge live All rows or the open thread.
            if (kept && typeof inboxRowMayPurge === 'function' && inboxRowMayPurge(kept, currentTab)) {
                lastConversations = (lastConversations || []).filter(function (row) {
                    return (parseInt(row.id, 10) || 0) !== id;
                });
            } else {
                lastConversations = applyStableInboxOrder(lastConversations);
            }
        }
        var afterKey = inboxListPaintKey(lastConversations);
        if (beforeKey === afterKey) {
            // Same order + content — update relative time only, avoid blink
            var el = listEl ? listEl.querySelector('.lc-chat-item[data-id="' + id + '"]') : null;
            var row = null;
            for (var i = 0; i < lastConversations.length; i++) {
                if ((parseInt(lastConversations[i].id, 10) || 0) === id) {
                    row = lastConversations[i];
                    break;
                }
            }
            if (el && row) {
                syncConversationItemEl(el, row);
            }
            return;
        }
        paintConversationList(filterConversations(lastConversations));
    }

    function bumpConversationActivity(conversationId, messageText) {
        var id = parseInt(conversationId, 10) || 0;
        if (!id) return;
        var nowIso = serverNowIso();
        var found = false;
        lastConversations = (lastConversations || []).map(function (row) {
            if ((parseInt(row.id, 10) || 0) !== id) return row;
            found = true;
            var next = Object.assign({}, row, {
                last_message_at: nowIso,
                unread: selectedId === id ? 0 : row.unread
            });
            if (messageText) {
                next.last_message = String(messageText).slice(0, 200);
            }
            return next;
        });
        if (!found) return;
        // Stay in place — only preview/unread change
        paintConversationList(filterConversations(lastConversations));
    }

    function activityStamp(ts) {
        return String(ts || '')
            .replace('T', ' ')
            .replace(/\.\d+Z?$/i, '')
            .replace(/Z$/i, '')
            .slice(0, 19);
    }
