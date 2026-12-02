/**
 * admin-chat/20-system-close-join-p2.js — Close / join / reopen system lines (part 2)
 */
    /** Agent Open after close — stay assigned. Never flash the Assign bar. */

    function applyAgentRejoinLocally(cid, msg) {
        cid = parseInt(cid, 10) || 0;
        if (!cid) return;
        var agentId = parseInt(msg && msg.sender_id, 10) || currentAssignedAgentId || myAgentId;
        noteAdminThreadReopened(cid, (msg && msg.id) || 0);
        syncConversationListStatus({
            id: cid,
            status: 'active',
            agent_id: agentId
        });
        if (selectedId !== cid) return;
        renderThreadUi('agent rejoined', { status: 'active', agent_id: agentId });
    }

    /** Visitor continued after close → Incoming (waiting) so agent can Assign again */

    function conversationRowStatus(cid) {
        cid = parseInt(cid, 10) || 0;
        for (var i = 0; i < (lastConversations || []).length; i++) {
            if ((parseInt(lastConversations[i].id, 10) || 0) === cid) {
                return String(lastConversations[i].status || '');
            }
        }
        return '';
    }

    function conversationRowAgentId(cid) {
        cid = parseInt(cid, 10) || 0;
        for (var i = 0; i < (lastConversations || []).length; i++) {
            if ((parseInt(lastConversations[i].id, 10) || 0) === cid) {
                return parseInt(lastConversations[i].agent_id, 10) || 0;
            }
        }
        return 0;
    }

    function transcriptShowsAssignedAgent() {
        if (!selectedId || !messagesEl) return false;
        try {
            // Walk newest → oldest system lines in the open thread.
            var texts = messagesEl.querySelectorAll('.lc-msg.system');
            for (var i = texts.length - 1; i >= 0; i--) {
                var t = String(texts[i].textContent || '');
                // A later visitor/agent close means assignment for this round ended.
                if (/closed the live chat|chat closed by agent|closed automatically due to inactivity|left the page — chat closed/i.test(t)) {
                    return false;
                }
                // Join already painted = Assign succeeded — don't flash Unassigned.
                if (/joined the chat|joined the conversation/i.test(t)) return true;
            }
            // Any agent bubble in the current open thread also means we're past Assign.
            if (messagesEl.querySelector('.lc-msg.agent')) return true;
            return false;
        } catch (e) {
            return false;
        }
    }

    function applyConversationWaitingLocally(cid, opts) {
        cid = parseInt(cid, 10) || 0;
        if (!cid) return;
        opts = opts || {};
        var prev = conversationRowStatus(cid);
        var force = !!opts.force;
        var rowAgent = conversationRowAgentId(cid);
        var selectedLooksClosed = selectedId === cid && uiLooksClosedForSelected();
        var looksClosed = prev === 'closed' || selectedLooksClosed;
        var visitorRequeue = !!opts.fromReopen || !!opts.fromVisitorMessage;
        // Hard rule: an assigned active chat must never be demoted to waiting by
        // visitor messages / stale waiting frames (that made My chats flicker away).
        if (prev === 'active' && rowAgent > 0) {
            return;
        }
        var liveAssigned = prev === 'active' && rowAgent > 0 && !selectedLooksClosed;
        // After Assign succeeded, late waiting frames must NOT flip the composer
        // back to "Assign to me". A real visitor Resume of a closed chat must.
        if (liveAssigned && !visitorRequeue) {
            return;
        }
        if (visitorRequeue && liveAssigned) {
            return;
        }
        if (!visitorRequeue && selectedId === cid && currentAssignedAgentId === myAgentId && myAgentId > 0 && !selectedLooksClosed) {
            return;
        }
        // Join line already in the open thread = assigned; ignore stale waiting frames.
        // Old agent bubbles do not count after the visitor closed and resumed.
        if (!visitorRequeue && selectedId === cid && !selectedLooksClosed && (currentAssignedAgentId > 0 || transcriptShowsAssignedAgent())) {
            return;
        }
        // Closed + visitor ended screen on the other side: only real reopen may unlock.
        // Stale status=waiting frames were painting "Unassigned" over a closed chat.
        if (looksClosed && !opts.fromReopen && !opts.fromVisitorMessage) {
            return;
        }
        // Only promote closed → waiting (don't steal active assigned chats)
        if (!force) {
            if (prev === 'active' || prev === 'waiting') {
                if (selectedId === cid && prev === 'waiting') {
                    renderThreadUi('still waiting');
                }
                return;
            }
            if (prev !== 'closed' && !(selectedId === cid && uiLooksClosedForSelected())) {
                return;
            }
        }
        syncConversationListStatus({
            id: cid,
            status: 'waiting',
            agent_id: 0,
            last_message: opts.last_message || undefined,
            last_message_at: opts.last_message_at || undefined
        });
        noteAdminThreadReopened(cid, opts.message_id || 0);
        if (selectedId !== cid) {
            return;
        }
        renderThreadUi(opts.fromReopen ? 'visitor resumed' : 'visitor requeued', { status: 'waiting', agent_id: 0 });
        setPeerTypingVisible(false);
    }
