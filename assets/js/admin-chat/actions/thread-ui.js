/**
 * admin-chat/actions/thread-ui.js — Selected thread state machine
 *
 * One state object (threadUi) for the open thread, one pure decision
 * (deriveThreadMode), one renderer (updateChatActions). Realtime / poll / action
 * handlers patch the row and call renderThreadUi — they never paint the compose
 * box, Assign bar, Open bar or supervise bar themselves.
 *
 * Modes: none | closed | blocked | unassigned | supervise | mine
 * Debug: localStorage.lc_debug = 1 → console log of every mode change.
 */
    var threadUi = { cid: 0, mode: '', closedBy: '', row: null, reason: '' };
    var threadUiLog = [];

    /** Pure: which UI mode a thread row is in for agent `me`. */
    function deriveThreadMode(row, me, ipBlocked) {
        if (!row) return 'none';
        var status = String(row.status || '');
        var agentId = parseInt(row.agent_id, 10) || 0;
        if (status === 'closed') return 'closed';
        if (ipBlocked || row.ip_blocked) return 'blocked';
        if (status === 'waiting' || (status === 'active' && !agentId)) return 'unassigned';
        if (status === 'active' && agentId !== me) return 'supervise';
        return 'mine';
    }

    /** Pure: compose copy under a closed thread. Browsing wins — the Open bar sits on top of it. */
    function closedComposeCopy(closedBy, browsing) {
        if (browsing) return 'Visitor is browsing — open this chat';
        if (closedBy === 'agent') return 'Chat closed by agent';
        if (closedBy === 'inactivity') return 'Chat closed due to inactivity';
        if (closedBy === 'leave') return 'Chat closed - visitor left';
        return 'Chat closed - visitor ended this conversation';
    }

    /** Newest close line in the painted transcript (lines carry a timestamp, so no $ anchors). */
    function closedByFromTranscript() {
        if (!messagesEl) return '';
        try {
            var lines = messagesEl.querySelectorAll('.lc-msg.system');
            for (var i = lines.length - 1; i >= 0; i--) {
                var t = String(lines[i].textContent || '');
                if (/closed automatically due to inactivity/i.test(t)) return 'inactivity';
                if (/closed the live chat/i.test(t)) return 'visitor';
                if (/left the page/i.test(t)) return 'leave';
                if (/chat closed by agent|\bclosed the chat\b/i.test(t)) return 'agent';
            }
        } catch (e) {}
        return '';
    }

    function selectedThreadClosedBy(row) {
        var cid = parseInt(selectedId, 10) || 0;
        if (row && row.closed_by) return String(row.closed_by);
        if (threadUi.cid === cid && threadUi.closedBy) return threadUi.closedBy;
        return closedByFromTranscript();
    }

    /** Placeholder for an enabled compose box in the current compose mode (no typing side effects). */
    function refreshComposePlaceholder() {
        if (!replyInput || replyInput.disabled) return;
        if (composeMode === 'note') {
            replyInput.placeholder = isSupervising
                ? 'Write an internal note (customer will not see this)...'
                : 'Write an internal note (only agents can see this)...';
        } else {
            replyInput.placeholder = 'Type a message...';
        }
    }

    function selectedVisitorBrowsing() {
        var key = selectedVisitorPresenceKey(selectedConversationRow());
        return key === 'active' || key === 'minimized' || key === 'away';
    }

    function threadUiDebugEnabled() {
        try { return !!(window.localStorage && window.localStorage.getItem('lc_debug')); } catch (e) { return false; }
    }

    /** Record the mode about to be painted. Called only by updateChatActions. */
    function noteThreadMode(row, reason) {
        var cid = parseInt(selectedId, 10) || 0;
        var mode = deriveThreadMode(row, myAgentId, currentIpBlocked);
        var sameThread = threadUi.cid === cid;
        var prevMode = sameThread ? threadUi.mode : '';
        var closedBy = '';
        if (mode === 'closed') {
            closedBy = (row && row.closed_by) ? String(row.closed_by)
                : (sameThread && threadUi.closedBy) ? threadUi.closedBy
                    : '';
        }
        threadUi = { cid: cid, mode: mode, closedBy: closedBy, row: row || null, reason: reason || '' };
        if (prevMode !== mode) {
            threadUiLog.push({ at: Date.now(), cid: cid, from: prevMode, to: mode, reason: reason || '' });
            if (threadUiLog.length > 40) threadUiLog = threadUiLog.slice(-40);
            if (threadUiDebugEnabled()) {
                try { console.info('[lc-thread] #' + cid + ' ' + (prevMode || '∅') + ' → ' + mode + ' (' + (reason || '?') + ')'); } catch (eLog) {}
            }
        }
        window.__lcThreadUi = { state: threadUi, log: threadUiLog };
        return mode;
    }

    /** Single entry point: re-render the selected thread from its row (+ optional patch). */
    function renderThreadUi(reason, patch) {
        var cid = parseInt(selectedId, 10) || 0;
        if (!cid) return;
        var cached = (threadUi.cid === cid && threadUi.row) ? threadUi.row : null;
        var row = Object.assign({ id: cid }, cached || {}, selectedConversationRow() || {}, patch || {});
        if (patch && patch.status && patch.status !== 'closed') row.closed_by = '';
        updateChatActions(row, undefined, reason);
    }

    /** Thread UI currently painted closed (replaces reading the placeholder text). */
    function uiLooksClosedForSelected() {
        var cid = parseInt(selectedId, 10) || 0;
        return cid > 0 && threadUi.cid === cid && threadUi.mode === 'closed';
    }
