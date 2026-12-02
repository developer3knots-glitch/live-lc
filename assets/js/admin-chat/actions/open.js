/**
 * admin-chat/37-open-conversation.js — Open conversation
 */
    var openingConversationId = 0;
    var openingConversationAt = 0;

    function openConversation(id) {
        id = parseInt(id, 10) || 0;
        if (!id) return;
        var threadReady = !!(messagesEl && messagesEl.childElementCount > 0 && !needsFullHistory);
        if (id === selectedId && threadReady) {
            setChatThreadOpen(true);
            document.querySelectorAll('.lc-chat-item').forEach(function (el) {
                el.classList.toggle('active', parseInt(el.dataset.id, 10) === id);
            });
            return;
        }
        // A second click while this chat is still loading must not wipe the pane.
        if (id === openingConversationId && needsFullHistory && (Date.now() - openingConversationAt) < 900) {
            setChatThreadOpen(true);
            return;
        }
        openingConversationId = id;
        openingConversationAt = Date.now();
        var previousId = selectedId;
        var previousBlocked = !!currentIpBlocked;
        if (!previousBlocked && previousId && lastConversations && lastConversations.length) {
            for (var pi = 0; pi < lastConversations.length; pi++) {
                if ((parseInt(lastConversations[pi].id, 10) || 0) === previousId) {
                    previousBlocked = !!lastConversations[pi].ip_blocked;
                    break;
                }
            }
        }
        if (id !== previousId) {
            lastDetailsMapKey = '';
            var mapFrame = document.getElementById('lc-details-map');
            var mapWrap = document.getElementById('lc-details-map-wrap');
            if (mapFrame) {
                mapFrame.removeAttribute('data-map-key');
                mapFrame.removeAttribute('src');
            }
            if (mapWrap) mapWrap.hidden = true;
        }
        lastDetailsMapConvId = id;
        clearPendingAttachment();
        if (id !== previousId && typeof closeEmailPanel === 'function') { try { closeEmailPanel(); } catch (e) {} }
        stopOwnTyping();
        setPeerTypingVisible(false);
        selectedId = id;
        iAmChatAssignee = false;
        if (lastConversations && lastConversations.length) {
            for (var ri = 0; ri < lastConversations.length; ri++) {
                if ((parseInt(lastConversations[ri].id, 10) || 0) !== id) continue;
                if (typeof setAgentReactCapability === 'function') {
                    setAgentReactCapability(lastConversations[ri]);
                } else {
                    var rowAgent = parseInt(lastConversations[ri].agent_id, 10) || 0;
                    iAmChatAssignee = rowAgent > 0 && rowAgent === myAgentId && lastConversations[ri].status !== 'closed';
                }
                break;
            }
        }
        syncBrowserState(id, currentTab);
        // Re-seed from last WS frame so supervise/re-open never flashes Minimized.
        var seedPresence = wsPresenceByCid[id]
            ? normalizeVisitorPresence(wsPresenceByCid[id])
            : null;
        setVisitorPresenceBadge(null, { force: true });
        livePresenceTs = 0;
        livePresenceSource = '';
        lastPresenceStatusKey = '';
        agentSawWidgetOpen = null;
        syncRealtimeConversationChannel(id);
        if (seedPresence) setVisitorPresenceBadge(seedPresence, { source: 'ws', force: true });
        else presenceHeaderFallback(id);
        lastMsgId = 0;
        needsFullHistory = true;
        stickToBottom = true;
        pendingReceiptsById = {};
        lastAgentReceipts = null;
        maxKnownReadAgentMsgId = 0;
        maxKnownDeliveredAgentMsgId = 0;
        clearReceiptSyncBursts();
        // Keep a light placeholder instead of a fully blank pane while history loads.
        if (messagesEl) {
            messagesEl.innerHTML = '<div class="lc-msg system" role="status"><div class="lc-msg-body">Loading chat…</div></div>';
        }
        if (typeof clearPendingLiveMessages === 'function') clearPendingLiveMessages();
        setChatThreadOpen(true);
        lastJourneyId = 0;
        chatTransferredAway = false;
        closeTransferPanel();
        closeMoreMenu();
        transferAgentsLoaded = false;
        if (previousId && previousId !== id) {
            saveReplyDraft(previousId);
        }
        if (replyInput) {
            restoreReplyDraft(id);
        }
        setComposeMode('reply');
        currentReference = '';
        currentVisitorIp = '';
        currentIpBlocked = false;
        if (chatRefEl) chatRefEl.hidden = true;
        if (transferRefEl) transferRefEl.hidden = true;
        setVisitorMeta('', false);
        if (visitorDetailsEl) visitorDetailsEl.innerHTML = '';
        showDetailsPanel(true);
        setText('lc-details-name', 'Loading...');
        currentVisitorEmail = '';
        currentVisitorPhone = '';
        currentVisitorName = '';
        contactFieldsDirty = false;
        populateContactFields(true);
        setText('lc-details-visitor-kind', '-');
        setVisitorKindBadge(null);
        setTransferBadge(null);
        setText('lc-details-ip', ' - ');
        setText('lc-details-country', ' - ');
        setText('lc-details-brand', ' - ');
        setText('lc-details-agent', ' - ');
        setText('lc-details-ticket', ' - ');
        updateBlockIpMenu();
        if (journeyEl) journeyEl.style.display = 'none';
        if (journeyListEl) journeyListEl.innerHTML = '';
        journeyViewsRaw = [];
        var journeyTrackWrap = document.getElementById('lc-journey-track-wrap');
        var journeyToggle = document.getElementById('lc-journey-toggle');
        if (journeyTrackWrap) journeyTrackWrap.hidden = true;
        if (journeyToggle) {
            journeyToggle.setAttribute('aria-expanded', 'false');
            journeyToggle.classList.remove('is-open');
        }
        loadCanned();
        // Journey after a tick — do not compete with history hydrate.
        // Notes come back on agent-poll; skip the duplicate notes HTTP on open.
        setTimeout(function () {
            if (selectedId === id) loadPageJourney(true);
        }, 0);
        clearLocalUnread(id);
        // Seed Returning/New / blocked from inbox row immediately (before poll returns)
        if (lastConversations && lastConversations.length) {
            for (var si = 0; si < lastConversations.length; si++) {
                if ((parseInt(lastConversations[si].id, 10) || 0) === id) {
                    var sRow = lastConversations[si];
                    setVisitorKindBadge(sRow);
                    setTransferBadge(sRow);
                    var sAid = parseInt(sRow.agent_id || 0, 10);
                    if (isAdmin || (sAid > 0 && sAid === myAgentId)) {
                        setContactFieldsReadOnly(false);
                    } else if (sRow.status === 'active' && sAid > 0 && sAid !== myAgentId) {
                        setContactFieldsReadOnly(true, 'View only (Supervise mode)');
                    } else if (sRow.status === 'waiting' || !sAid) {
                        setContactFieldsReadOnly(true, 'Assign to yourself to edit');
                    }
                    if (sRow.ip_blocked) {
                        currentIpBlocked = true;
                        updateBlockIpMenu();
                    }
                    break;
                }
            }
        }
        // Paint the row's real mode now — a closed/unassigned chat must not open with a live composer.
        if (selectedConversationRow()) {
            renderThreadUi('opened');
        } else if (replyInput) {
            replyInput.disabled = true;
            replyInput.placeholder = 'Loading chat…';
            var openSendBtn = document.getElementById('lc-send-reply');
            if (openSendBtn) openSendBtn.disabled = true;
        }
        pollMessages();
        if (typeof applyStashedReceiptsForCid === 'function') {
            applyStashedReceiptsForCid(id);
        }
        scheduleReceiptSyncBursts();
        updateHeaderAvatar(visitorNameEl.textContent);
        document.querySelectorAll('.lc-chat-item').forEach(function (el) {
            el.classList.toggle('active', parseInt(el.dataset.id, 10) === id);
        });
        // Soft sync only — never force a full section reshuffle on select (supervised blink).
        if (lastConversations && lastConversations.length && listEl) {
            var openRow = listEl.querySelector('.lc-chat-item[data-id="' + id + '"]');
            var openConv = null;
            for (var oi = 0; oi < lastConversations.length; oi++) {
                if ((parseInt(lastConversations[oi].id, 10) || 0) === id) {
                    openConv = lastConversations[oi];
                    break;
                }
            }
            if (openRow && openConv && typeof syncConversationItemEl === 'function') {
                syncConversationItemEl(openRow, openConv);
            } else {
                paintConversationList(filterConversations(lastConversations));
            }
        }
        // Leaving a not-browsing chat: it only stayed in memory while open.
        if (previousId && previousId !== id && !previousBlocked) {
            var leftRow = null;
            for (var li = 0; li < (lastConversations || []).length; li++) {
                if ((parseInt(lastConversations[li].id, 10) || 0) === previousId) { leftRow = lastConversations[li]; break; }
            }
            if (leftRow && typeof inboxRowMayPurge === 'function' && inboxRowMayPurge(leftRow, currentTab)) {
                lastConversations = lastConversations.filter(function (row) {
                    return (parseInt(row.id, 10) || 0) !== previousId;
                });
                paintConversationList(filterConversations(lastConversations));
            }
        }
        // Leaving a blocked chat → History (gone from inbox)
        if (previousId && previousId !== id && previousBlocked) {
            archiveBlockedConversation(previousId);
        }
        setTimeout(function () {
            if ((parseInt(selectedId, 10) || 0) !== id) return;
            focusReplyField();
        }, 0);
    }
