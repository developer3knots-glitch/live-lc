/**
 * chat/agent-reopen/02-follow.js — Follow an agent reopen of ANOTHER of this visitor's chats
 *
 * The widget can sit on an older ticket (Thanks / soft close) while the agent
 * reopens the visitor's newer one. Frames for that cid arrive on visitor:<uid>
 * and the cid-isolation guards drop them, so Thanks never lifts. A fresh
 * agent reopen while this widget is not in a live chat switches to that chat
 * through the normal widget-init resume (server re-checks ownership).
 */
    var followedReopenKey = '';

    function followAgentReopenedChat(payload) {
        if (!payload) return false;
        var pCid = parseInt(payload.conversation_id, 10) || 0;
        var myCid = parseInt(conversationId, 10) || 0;
        if (pCid < 1 || pCid === myCid) return false;
        var status = String(payload.status || '').toLowerCase();
        if (status !== 'active' && status !== 'waiting') return false;
        var by = String(payload.reopened_by || '').toLowerCase();
        if (by !== 'agent' && by !== 'assign' && !payload.proactive) return false;
        // Never pull the visitor out of a live chat or a message they are typing.
        if (myCid > 0 && !chatClosed) return false;
        if (myCid < 1 && typeof composerHasDraft === 'function' && composerHasDraft()) return false;
        if (chatInitInFlight || proactiveInviteInFlight) return false;
        var mid = parseInt(payload.message_id || (payload.message && payload.message.id), 10) || 0;
        var key = pCid + ':' + mid;
        if (key === followedReopenKey) return true;
        followedReopenKey = key;

        visitorCloseEpoch += 1;
        forceNewChat = false;
        resumeDraft = false;
        pendingResumeConvId = null;
        // Socket token is scoped to the old cid — never reconnect with it.
        if (realtimeClient && realtimeClient.opts) realtimeClient.opts.token = '';
        try {
            ensureChatMaximized({ silenceFlow: true, focusComposeOnOpen: true });
        } catch (eMax) {}
        initChat({ resumeConversationId: pCid });
        return true;
    }
