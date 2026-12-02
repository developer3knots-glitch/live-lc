/**
 * admin-chat/48e-realtime-bind-typing.js — WS typing / reaction / receipts / notes
 */
    function bindAgentRtTyping(realtimeClient) {
        realtimeClient.on('typing', handleVisitorTypingPayload);
        // Backup path — some frames only surface on the generic event emitter
        realtimeClient.on('event', function (msg) {
            if (!msg || msg.event !== 'typing') return;
            handleVisitorTypingPayload(msg.data || {});
        });
        realtimeClient.on('message.reaction', function (payload) {
            var cid = parseInt(payload && payload.conversation_id, 10) || 0;
            var mid = parseInt(payload && payload.message_id, 10) || 0;
            if (!selectedId || cid !== selectedId || mid < 1 || !messagesEl) return;
            var node = messagesEl.querySelector('.lc-msg[data-id="' + mid + '"]');
            if (node) paintAgentReactions(node, payload.reactions || []);
        });
        realtimeClient.on('message.receipts', function (payload) {
            var cid = parseInt(payload && payload.conversation_id, 10) || 0;
            if (cid < 1) return;
            if (payload && payload.for && payload.for !== 'agent') return;
            var list = (payload && payload.receipts) || [];
            if (!list.length) return;
            // Always stash — open/reload must not lose delivered that landed while unfocused.
            receiptsByCid[cid] = mergeReceiptLists(receiptsByCid[cid], list);
            if (!selectedId || cid !== selectedId) return;
            lastAgentReceipts = list;
            applyReceipts(list);
        });
        realtimeClient.on('conversation.note', handleStaffNotePayload);
        realtimeClient.on('staff.note', handleStaffNotePayload);
        
    }
