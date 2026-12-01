/**
 * admin-chat/29-assign-actions-p2.js — Assign / takeover / reopen / actions (part 2)
 */
    function takeoverSelectedChat() {
        if (!selectedId) return;
        if (!confirm('Take over this chat? You will chat directly with the customer.')) return;
        if (takeoverBtn) takeoverBtn.disabled = true;
        if (superviseTakeoverBtn) superviseTakeoverBtn.disabled = true;
        var takeoverCid = selectedId;
        fetch(base + '/api/agent-takeover.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ conversation_id: takeoverCid })
        }).then(function (r) { return r.json(); }).then(function (data) {
            if (takeoverBtn) takeoverBtn.disabled = false;
            if (superviseTakeoverBtn) superviseTakeoverBtn.disabled = false;
            if (!data || !data.success) {
                alert((data && data.error) || 'Could not take over chat');
                return;
            }
            syncConversationListStatus({ id: takeoverCid, status: 'active', agent_id: myAgentId });
            if (selectedId !== takeoverCid) return;
            renderThreadUi('took over', { status: 'active', agent_id: myAgentId });
            if (replyInput && !replyInput.disabled) replyInput.focus();
            pollMessages();
            loadConversations(true);
        }).catch(function () {
            if (takeoverBtn) takeoverBtn.disabled = false;
            if (superviseTakeoverBtn) superviseTakeoverBtn.disabled = false;
            alert('Could not take over chat');
        });
    }

    function visitorIsBrowsing(presenceOrConv) {
        if (!presenceOrConv) return false;
        var raw = presenceOrConv.visitor_presence ? presenceOrConv.visitor_presence : presenceOrConv;
        var presence = normalizeVisitorPresence(raw);
        if (!presence || presence.left_site) return false;
        return presence.status === 'active'
            || presence.status === 'minimized'
            || presence.status === 'away';
    }

    function selectedVisitorIsBrowsing(cid) {
        cid = parseInt(cid, 10) || 0;
        for (var i = 0; i < (lastConversations || []).length; i++) {
            if ((parseInt(lastConversations[i].id, 10) || 0) === cid) {
                return visitorIsBrowsing(lastConversations[i]);
            }
        }
        return false;
    }

    /** A newer chat for the same visitor is in the inbox — that one is where their widget is. */
    function selectedHasNewerVisitorChat() {
        var cid = parseInt(selectedId, 10) || 0;
        var vid = 0;
        var rows = lastConversations || [];
        for (var i = 0; i < rows.length; i++) {
            if ((parseInt(rows[i].id, 10) || 0) === cid) {
                vid = parseInt(rows[i].visitor_id, 10) || 0;
                break;
            }
        }
        if (cid < 1 || vid < 1) return false;
        for (var j = 0; j < rows.length; j++) {
            if ((parseInt(rows[j].visitor_id, 10) || 0) === vid && (parseInt(rows[j].id, 10) || 0) > cid) {
                return true;
            }
        }
        return false;
    }

    // Open bar has one rule (reopenBarShouldShow). Callers only say "hide" or
    // "re-check"; the last request in a tick wins, so hide-then-show never paints.
    var REOPEN_LEFT_GRACE_MS = 5000;
    var reopenBarWantRule = false;
    var reopenBarCommitQueued = false;
    var reopenBarGraceTimer = null;
    var reopenBarShownCid = 0;

    function selectedConversationRow() {
        var cid = parseInt(selectedId, 10) || 0;
        var rows = lastConversations || [];
        for (var i = 0; i < rows.length; i++) {
            if ((parseInt(rows[i].id, 10) || 0) === cid) return rows[i];
        }
        return null;
    }

    /** Header badge is the merged WS/poll truth; the inbox row covers the gap before it paints. */
    function selectedVisitorPresenceKey(row) {
        if (lastPresenceStatusKey) return lastPresenceStatusKey;
        var p = normalizeVisitorPresence(row && row.visitor_presence);
        if (!p) return '';
        return presenceMeansLeft(p) ? 'left' : String(p.status || '');
    }

    function reopenBarBlockers() {
        var row = selectedConversationRow();
        var status = row ? String(row.status || '') : (uiLooksClosedForSelected() ? 'closed' : '');
        var key = selectedVisitorPresenceKey(row);
        return {
            state: !selectedId || status !== 'closed'
                || !!(currentIpBlocked || (row && row.ip_blocked))
                || selectedHasNewerVisitorChat(),
            presence: !(key === 'active' || key === 'minimized' || key === 'away')
        };
    }

    /** Closed thread + visitor still on site + not IP-blocked + no newer chat for them. */
    function reopenBarShouldShow() {
        var b = reopenBarBlockers();
        return !b.state && !b.presence;
    }

    function syncReopenBar() {
        queueReopenBarCommit(true);
    }

    function setReopenBarVisible(on) {
        queueReopenBarCommit(!!on);
    }

    function queueReopenBarCommit(viaRule) {
        reopenBarWantRule = viaRule;
        if (reopenBarCommitQueued) return;
        reopenBarCommitQueued = true;
        Promise.resolve().then(commitReopenBar);
    }

    function commitReopenBar() {
        reopenBarCommitQueued = false;
        var cid = parseInt(selectedId, 10) || 0;
        var on = false;
        if (reopenBarWantRule) {
            var b = reopenBarBlockers();
            on = !b.state && !b.presence;
            // Page navigation reports Left then Active within a second or two.
            // Keep Open up for that blip on the same chat instead of flashing it.
            if (!on && !b.state && reopenBarShownCid === cid && cid > 0) {
                if (!reopenBarGraceTimer) {
                    reopenBarGraceTimer = setTimeout(function () {
                        reopenBarGraceTimer = null;
                        reopenBarShownCid = 0;
                        syncReopenBar();
                    }, REOPEN_LEFT_GRACE_MS);
                }
                return;
            }
        }
        if (reopenBarGraceTimer) {
            clearTimeout(reopenBarGraceTimer);
            reopenBarGraceTimer = null;
        }
        reopenBarShownCid = on ? cid : 0;
        applyReopenBarDom(on);
    }

    function applyReopenBarDom(on) {
        var bar = document.getElementById('lc-reopen-bar');
        var compose = document.getElementById('lc-chat-compose');
        if (on) {
            // Closed+browsing only — never show beside Assign / unassigned bar.
            if (unassignedBar) {
                unassignedBar.hidden = true;
                unassignedBar.classList.remove('is-on');
            }
            if (acceptBtn) {
                acceptBtn.style.display = 'none';
                acceptBtn.hidden = true;
                acceptBtn.setAttribute('aria-hidden', 'true');
            }
            if (composeBox) composeBox.classList.remove('is-hidden-for-unassigned');
            document.body.classList.remove('lc-chat-is-unassigned');
        }
        if (bar) {
            bar.hidden = !on;
            bar.classList.toggle('is-on', !!on);
        }
        if (compose) compose.classList.toggle('is-hidden-for-reopen', !!on);
    }

    function reopenSelectedChat(force) {
        if (!selectedId) return;
        // Bound as a click handler too — only a literal true forces.
        force = force === true;
        var btn = document.getElementById('lc-reopen-chat');
        if (btn) btn.disabled = true;
        var reopenCid = selectedId;
        fetch(base + '/api/agent-reopen.php', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ conversation_id: reopenCid, force: force })
        }).then(function (r) { return r.json(); }).then(function (data) {
            if (btn) btn.disabled = false;
            if (data && data.code === 'newer_chat' && data.newer_conversation_id) {
                if (selectedId !== reopenCid) return;
                var ref = data.newer_reference || ('#' + data.newer_conversation_id);
                var st = data.newer_status ? ' (' + data.newer_status + ')' : '';
                if (confirm('This visitor has a newer chat ' + ref + st + '. Their widget is on that one.\n\nGo to the newer chat?')) {
                    openConversation(data.newer_conversation_id);
                } else if (confirm('Reopen this older chat anyway? The visitor\'s widget will switch to it.')) {
                    reopenSelectedChat(true);
                }
                return;
            }
            if (!data || data.success === false) {
                alert((data && data.error) || 'Could not reopen chat');
                return;
            }
            if (selectedId !== reopenCid) return;
            var agentId = parseInt(data.agent_id || myAgentId, 10) || myAgentId;
            var agentName = String(data.agent_name || (data.agent && data.agent.name) || '').trim();
            noteAdminThreadReopened(data.message_id || (data.message && data.message.id) || 0);
            syncConversationListStatus({
                id: reopenCid,
                status: 'active',
                agent_id: agentId,
                agent_name: agentName || undefined,
                agent: data.agent || undefined
            });
            if (data.message && (data.message.id || data.message_id)) {
                try { appendLiveMessage(data.message); } catch (eJoin) {}
            }
            renderThreadUi('agent reopened', { status: 'active', agent_id: agentId, agent_name: agentName || undefined });
            if (replyInput && !replyInput.disabled) {
                try { replyInput.focus(); } catch (eF) {}
            }
            needsFullHistory = false;
            // Line and inbox row come from this write response plus conversation.updated.
            // Do not agent-poll — that was the HTTP reload after every rejoin.
        }).catch(function () {
            if (btn) btn.disabled = false;
            alert('Could not reopen chat');
        });
    }
