/* assets/js/admin-chat/messages/system-close-join-parts/02-system-close-join.js — part 2 of system-close-join.js.splitting */
    function applyConversationClosedLocally(cid, closedBy) {
        cid = parseInt(cid, 10) || 0;
        if (!cid) return;
        // Capture before list sync — closed rows drop off Active/Waiting tabs
        var browsing = selectedVisitorIsBrowsing(cid);
        if (!browsing && selectedId === cid && lastPresenceStatusKey
            && lastPresenceStatusKey !== 'left') {
            browsing = true;
        }
        syncConversationListStatus({ id: cid, status: 'closed', agent_id: 0 });
        // Force section paint — closed+left must leave Active immediately.
        paintConversationList(filterConversations(lastConversations));
        if (selectedId !== cid) return;
        setText('lc-details-status', formatDetailStatus('closed'));
        if (replyInput) {
            replyInput.value = '';
            clearReplyDraft(cid);
        }
        // Close ends this assignment. A later visitor Resume must be able to show Assign.
        renderThreadUi('closed by ' + (closedBy || 'unknown'), { status: 'closed', agent_id: 0, closed_by: closedBy || '' });
        setPeerTypingVisible(false);
        stopOwnTyping();
        if (typeof clearPendingAttachment === 'function') {
            try { clearPendingAttachment(); } catch (eClr) {}
        }
        closeMoreMenu();
        // Presence lives on the inbox pill only (thread header strip removed).
        if (browsing && (lastPresenceStatusKey === 'active' || lastPresenceStatusKey === '')) {
            lastPresenceStatusKey = 'away';
        } else if (!browsing && (closedBy === 'leave' || lastPresenceStatusKey === 'left')) {
            lastPresenceStatusKey = 'left';
        }
    }
