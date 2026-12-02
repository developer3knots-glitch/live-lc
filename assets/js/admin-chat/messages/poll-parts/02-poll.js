/* assets/js/admin-chat/messages/poll-parts/02-poll.js — part 2 of poll.js.splitting */
                if (c.status === 'closed') {
                    // Messages first — details/map must not delay the thread paint.
                    if (isFirstLoad) {
                        paintFirstLoadFrame();
                    } else {
                        paintIncremental();
                    }
                    replyInput.value = '';
                    clearReplyDraft(conversationId);
                    if (typeof clearPendingAttachment === 'function') clearPendingAttachment();
                    closeMoreMenu();
                    visitorNameEl.textContent = c.visitor_name || 'Visitor';
                    updateHeaderAvatar(c.visitor_name || 'Visitor');
                    applyPolledVisitorPresence(c);
                    renderVisitorDetails(c, !!c.ip_blocked);
                    renderDetailsRail(c, 'Chat closed');
                    if (c.reference) {
                        updateChatReference(c.reference);
                    }
                    setVisitorMeta(formatVisitorMeta(c, 'Chat closed'), true);
                    setPeerTypingVisible(false);
                    updateChatActions(c, false, 'poll');
                    return;
                }

                // Paint the thread before details/tags/map so chat switch feels instant.
                if (isFirstLoad) {
                    paintFirstLoadFrame();
                } else {
                    paintIncremental();
                }

                visitorNameEl.textContent = c.visitor_name || 'Visitor';
                updateHeaderAvatar(c.visitor_name || 'Visitor');
                applyPolledVisitorPresence(c);
                currentConversationMeta = {
                    brand_name: c.brand_name,
                    visitor_ip: c.visitor_ip,
                    visitor_country: c.visitor_country
                };
                renderVisitorDetails(c, !!c.ip_blocked);
                if (c.reference) {
                    updateChatReference(c.reference);
                }
                setVisitorMeta(formatVisitorMeta(c), true);
                if (typeof setAgentReactCapability === 'function') {
                    setAgentReactCapability(c);
                } else {
                    iAmChatAssignee = (parseInt(c.agent_id, 10) || 0) === myAgentId && c.status !== 'closed';
                }
                updateChatActions(c, data.can_compose, 'poll');
                loadChatTags(selectedId);

                if (c.status === 'active') seedOpenThreadWatermark(conversationId);
                if (!opts.skipJourney && !(typeof isRealtimeWsLive === 'function' && isRealtimeWsLive())) {
                    loadPageJourney(false);
                }
                var draftText = String(data.peer_typing_preview || '');
                var draftLeft = draftText.replace(/\s/g, '') !== '';
                if (data.peer_typing || draftLeft) {
                    applyStickyVisitorDraft(selectedId, data.peer_typing_name || (c && c.visitor_name), draftText || ((stickyVisitorDraft[selectedId] && stickyVisitorDraft[selectedId].draft) || ''));
                } else if (stickyVisitorDraft[selectedId] && stickyVisitorDraft[selectedId].draft) {
                    // Poll TTL expired — keep sticky WS draft until field clears.
                    applyStickyVisitorDraft(selectedId, stickyVisitorDraft[selectedId].name, stickyVisitorDraft[selectedId].draft);
                }
                // Never hide sticky draft from poll misses / pause.
            })
            .catch(function (err) {
                console.error('Agent poll error:', err);
            });
    }
