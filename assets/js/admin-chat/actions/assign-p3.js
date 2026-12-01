/**
 * admin-chat/29-assign-actions-p3.js — Assign / takeover / reopen / actions (part 3)
 */
    /** Thread renderer — paints compose + bars for deriveThreadMode(c). Prefer renderThreadUi(). */
    function updateChatActions(c, canCompose, reason) {
        c = c || {};
        var mode = noteThreadMode(c, reason || 'poll');
        setReopenBarVisible(false);
        var moreCloseLabelBtn = document.getElementById('lc-close-chat');
        if (mode !== 'supervise' && moreCloseLabelBtn && moreCloseLabelBtn.dataset.superviseLabel === '1') {
            moreCloseLabelBtn.dataset.superviseLabel = '0';
            moreCloseLabelBtn.innerHTML = '<i class="ti ti-x"></i> Close chat';
        }
        canCompose = canComposeChat(c, canCompose);
        if (currentIpBlocked || (c && c.ip_blocked)) {
            canCompose = false;
        }
        var transfer = canTransferChat(c);
        var assignedId = parseInt(c.agent_id || 0, 10);
        currentAssignedAgentId = assignedId;
        var isUnassigned = mode === 'unassigned';
        var isAssignedToOther = mode === 'supervise';
        var sendBtn = document.getElementById('lc-send-reply');

        // Contact info CRUD permissions:
        // Only chatting agent (assignedId === myAgentId) or Admin can update contact details.
        // Supervising agent can only view.
        if (isAdmin || (assignedId > 0 && assignedId === myAgentId)) {
            setContactFieldsReadOnly(false);
        } else if (isAssignedToOther) {
            setContactFieldsReadOnly(true, 'View only (Supervise mode)');
        } else if (isUnassigned) {
            setContactFieldsReadOnly(true, 'Assign to yourself to edit');
        } else {
            setContactFieldsReadOnly(!isAdmin, 'View only');
        }

        if (mode === 'closed') {
            if (typeof setAgentReactCapability === 'function') {
                setAgentReactCapability(c);
            } else {
                iAmChatAssignee = false;
            }
            isSupervising = false;
            chatTransferredAway = false;
            if (superviseBar) superviseBar.hidden = true;
            setTakeoverMenuVisible(false);
            replyInput.disabled = true;
            if (sendBtn) sendBtn.disabled = true;
            replyInput.placeholder = (currentIpBlocked || c.ip_blocked)
                ? 'IP blocked — messaging disabled'
                : closedComposeCopy(selectedThreadClosedBy(c), selectedVisitorBrowsing());
            setUnassignedMode(false);
            if (transferWrap) transferWrap.style.display = 'none';
            closeTransferPanel();
            syncReopenBar();
            return;
        }

        if (mode === 'blocked') {
            isSupervising = false;
            chatTransferredAway = false;
            if (superviseBar) superviseBar.hidden = true;
            setTakeoverMenuVisible(false);
            replyInput.disabled = true;
            if (sendBtn) sendBtn.disabled = true;
            replyInput.placeholder = 'IP blocked — messaging disabled';
            setUnassignedMode(false);
            if (transferWrap) transferWrap.style.display = 'none';
            closeTransferPanel();
            return;
        }

        if (isUnassigned) {
            if (typeof setAgentReactCapability === 'function') {
                setAgentReactCapability(c);
            } else {
                iAmChatAssignee = false;
            }
            isSupervising = false;
            chatTransferredAway = false;
            if (superviseBar) superviseBar.hidden = true;
            setTakeoverMenuVisible(false);
            replyInput.disabled = true;
            if (sendBtn) sendBtn.disabled = true;
            replyInput.placeholder = 'Assign to yourself to reply';
            setReopenBarVisible(false);
            setUnassignedMode(true);
            if (transferWrap) transferWrap.style.display = 'none';
            closeTransferPanel();
            return;
        }

        if (isAssignedToOther) {
            if (typeof setAgentReactCapability === 'function') {
                setAgentReactCapability(c);
            } else {
                iAmChatAssignee = false;
            }
            // Supervise Mode: The supervisor observes and writes internal notes.
            // Only the first entry may reload the inbox and restart timers.
            // Doing that on every poll flashes the composer and the side panel.
            var enteringSupervise = !isSupervising;
            isSupervising = true;
            chatTransferredAway = false;
            setUnassignedMode(false);
            // Opening only views; the inbox row is flagged by the explicit Supervise button.
            var supervisedRow = !!c.is_supervising;
            var barWasViewing = !!(superviseStartBtn && !superviseStartBtn.hidden);
            if (superviseBar) {
                superviseBar.hidden = false;
                setSuperviseAgentLabel(c.agent_name || 'Agent');
                setSuperviseBarSupervising(supervisedRow);
                if (!supervisedRow) {
                    // Keep the Supervise button reachable — never start minimized into the chip.
                    superviseBar.classList.remove('is-minimized');
                    if (superviseChip) superviseChip.hidden = true;
                } else if (enteringSupervise || barWasViewing) {
                    restoreSuperviseBarMinimized();
                }
            }
            setTakeoverMenuVisible(true);
            var moreCloseBtn = document.getElementById('lc-close-chat');
            var wantSuperviseLabel = supervisedRow ? '1' : '0';
            if (moreCloseBtn && moreCloseBtn.dataset.superviseLabel !== wantSuperviseLabel) {
                moreCloseBtn.dataset.superviseLabel = wantSuperviseLabel;
                moreCloseBtn.innerHTML = supervisedRow
                    ? '<i class="ti ti-x"></i> Stop supervising'
                    : '<i class="ti ti-x"></i> Close chat';
            }
            // Enable before setComposeMode — it only rewrites the placeholder on an enabled input.
            replyInput.disabled = false;
            if (sendBtn) sendBtn.disabled = false;
            if (composeMode !== 'note') setComposeMode('note');
            else refreshComposePlaceholder();
            if (transferWrap) transferWrap.style.display = 'none';
            if (enteringSupervise) {
                closeTransferPanel();
                resetPollTimers();
            }
            return;
        }

        // Active Chatting Agent Mode
        var leavingSupervise = isSupervising;
        isSupervising = false;
        chatTransferredAway = false;
        setUnassignedMode(false);
        if (superviseBar) superviseBar.hidden = true;
        setTakeoverMenuVisible(false);
        replyInput.disabled = false;
        if (sendBtn) sendBtn.disabled = false;
        // Supervise forced Note; taking the chat back returns to Reply. A note the agent chose stays.
        if (leavingSupervise || composeMode !== 'note') setComposeMode('reply');
        else refreshComposePlaceholder();
        if (transferWrap) transferWrap.style.display = transfer ? 'block' : 'none';
        if (!transfer) closeTransferPanel();
        if (leavingSupervise) resetPollTimers();
        // Enable message reactions for the assigned agent (open/reopen/WS paths).
        if (typeof setAgentReactCapability === 'function') {
            setAgentReactCapability(c);
        } else {
            iAmChatAssignee = assignedId > 0 && assignedId === myAgentId && c.status !== 'closed';
        }
    }
