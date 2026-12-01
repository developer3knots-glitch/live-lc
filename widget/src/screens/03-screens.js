/* widget/src/screens/03-screens.js — part 3 of 04-screens.js */
    function isVisitorEndedScreen() {
        // Thanks screen only when visitor closed — agent close stays soft-continue in-thread.
        return !!(chatClosed && lastClosedBy === 'visitor');
    }

    /** screen: 'chat' (default), 'composer' or 'composer-new'. */
    function showChatView(screen, reason) {
        // Late WS/poll frames must not wipe the ended screen (causes a one-frame flash).
        // Resume / New chat / reopen clear lastClosedBy before calling this.
        if (isVisitorEndedScreen()) {
            return;
        }
        if (!screen) {
            // A repaint while the blank entry composer is up stays the entry composer.
            screen = (entryComposerShowing && !(parseInt(conversationId, 10) > 0)) ? 'composer' : 'chat';
        }
        setScreen(screen, reason || (screen === 'chat' ? 'chat thread' : ''));
        document.getElementById('lc-panel').classList.add('lcw-chat-active');
        document.getElementById('lc-panel').classList.remove('lcw-mode-prechat', 'lcw-mode-idle');
        document.getElementById('lc-panel-prechat').style.display = 'none';
        document.getElementById('lc-panel-messages').style.display = 'flex';
        document.getElementById('lc-panel-compose').style.display = 'block';
        document.getElementById('lc-panel-head').style.display = 'flex';
        document.getElementById('lc-panel-toolbar').style.display = 'none';
        document.getElementById('lc-panel-ended').style.display = 'none';
        hideIdleIntro();
        var isVisitorEnded = chatClosed && (lastClosedBy === 'visitor' || detectClosedByFromMessages() === 'visitor');
        var agentEnded = chatClosed && !isVisitorEnded;
        setComposeEnabled(!isVisitorEnded);
        setCloseChatVisible(!chatClosed);
        var closeBtn = document.getElementById('lc-close-chat');
        if (closeBtn && !chatClosed) closeBtn.style.display = 'inline-flex';
        if (agentEnded) {
            // Agent closed the thread. Visitor can type to start it again; that
            // send requeues the same chat into Connecting until an agent assigns.
            var inputClosed = document.getElementById('lc-input');
            var sendClosed = document.getElementById('lc-send');
            if (inputClosed) {
                inputClosed.placeholder = 'Write a message...';
                inputClosed.disabled = false;
            }
            if (sendClosed) sendClosed.disabled = false;
            updateStatus('Chat closed', false);
            var closedRole = document.getElementById('lc-panel-agent-role');
            if (closedRole) {
                closedRole.textContent = 'Chat closed';
                closedRole.hidden = false;
            }
        } else {
            var inputOpen = document.getElementById('lc-input');
            if (inputOpen && !chatClosed) {
                inputOpen.placeholder = 'Write a message...';
                inputOpen.disabled = false;
            }
        }
    }

    function hideIdleIntro() {
        var intro = document.getElementById('lc-idle-intro');
        if (intro) intro.hidden = true;
        var panel = document.getElementById('lc-panel');
        if (panel) panel.classList.remove('lcw-mode-idle');
    }

    /** Entry screen for a visitor with no thread: the blank composer (no "Let's chat" step). */
    function showIdleIntro(reason) {
        // Never steal a fresh "Start a new chat" composer.
        if (forceNewChat && !(parseInt(conversationId, 10) > 0)) {
            return;
        }
        if (bootHoldForChat || chatInitInFlight || chatHistoryLoading || pendingResumeConvId || (parseInt(getStoredConversationId(), 10) || 0) || (parseInt(serverLiveConversationId, 10) || 0)) {
            return;
        }
        showEntryComposer(reason || 'new visitor');
    }

    /**
     * Blank composer with the welcome preview. No ticket exists until the first
     * message; until the visitor types, routing may still swap it (away, resume).
     */
    function showEntryComposer(reason) {
        if (isVisitorEndedScreen()) return;
        // Already up (boot placeholder, then routing): refresh labels, keep transcript and draft.
        var already = entryComposerShowing;
        hideIdleIntro();
        showChatView('composer', reason || 'new visitor');
        if (!already && !(parseInt(conversationId, 10) > 0)) paintFreshNewChatTranscript();
        setWaitingState(false);
        setComposeEnabled(true);
        setCloseChatVisible(false);
        updateHeaderAgent(null);
        var online = (parseInt(agentsOnline, 10) || 0) > 0;
        var headRole = document.getElementById('lc-panel-agent-role');
        if (headRole) {
            headRole.textContent = online ? 'Online now' : 'Leave a message';
            headRole.hidden = false;
        }
        updateStatus(online ? 'Team online' : 'Send a message to start', online);
        var input = document.getElementById('lc-input');
        if (input) {
            input.disabled = false;
            input.placeholder = 'Write a message...';
        }
        var sendBtn = document.getElementById('lc-send');
        if (sendBtn) sendBtn.disabled = false;
    }

    /** Entry composer up with nothing typed — still a landing the system may replace. */
    function isIdleLandingVisible() {
        return !!(entryComposerShowing && !(parseInt(conversationId, 10) > 0) && !composerHasDraft());
    }

    function agentsAreOffline() {
        return (parseInt(agentsOnline, 10) || 0) < 1;
    }

    function beginChatFromIdle() {
        // No agent online → name/email/message form, not the chat composer.
        if (agentsAreOffline() && !(parseInt(conversationId, 10) > 0)) {
            showAwayForm();
            return;
        }
        // Lock entry routing — late settings_only must not yank back to Let's chat
        entryRouted = true;
        // Let's chat is an explicit visitor start — clear prior ended lock.
        // Otherwise showChatView() no-ops when lastClosedBy === 'visitor' and
        // the idle screen disappears with no composer (click feels broken).
        try { hideEndedState(); } catch (eEnd) {
            chatClosed = false;
            lastClosedBy = '';
        }
        var liveStatusNow = String(serverLiveConversationStatus || '').toLowerCase();
        var liveAlreadyOpen = liveStatusNow === 'active' || liveStatusNow === 'waiting';
        var liveId = liveAlreadyOpen
            ? (parseInt(serverLiveConversationId, 10) || 0)
            : 0;
        // Start-a-new-chat / fresh composer: never resume the prior ticket (history leak).
        // sessionStorage alone must not reopen a closed/unassigned thread as "new".
        if (forceNewChat) {
            liveId = 0;
        }
        if (liveId > 0) {
            forceNewChat = false;
            hideIdleIntro();
            showChatView();
            setComposeEnabled(true);
            updateStatus('Connecting...', agentsOnline > 0);
            initChat({ resumeConversationId: liveId });
            return;
        }
        // Blank new session — welcome preview only, no prior close/history.
        if (typeof beginFreshChatFromIdle === 'function') {
            beginFreshChatFromIdle();
            return;
        }
        forceNewChat = true;
        hideIdleIntro();
        showChatView();
        var box = document.getElementById('lc-panel-messages');
        if (box) box.innerHTML = '';
        lastDateLabel = '';
        showIdleWelcomePreview();
        setComposeEnabled(true);
        updateStatus(agentsOnline > 0 ? 'Team online' : 'Send a message to start', agentsOnline > 0);
    }

    function updatePrechatStatus(count) {
        agentsOnline = parseInt(count, 10) || 0;
        var textEl = document.getElementById('lc-prechat-status-text');
        var iconEl = document.getElementById('lc-prechat-status-icon');
        var hintEl = document.getElementById('lc-response-hint');
        if (textEl) {
            if (agentsOnline > 0) {
                textEl.textContent = settings.welcome_message || 'Our team is online and ready to assist you.';
                if (iconEl) iconEl.className = 'lcw-status-icon is-online';
                if (hintEl) hintEl.textContent = 'Typical response time: under 5 minutes';
            } else {
                textEl.textContent = settings.offline_message || 'We\'re away right now. Leave your details and we\'ll follow up by email.';
                if (iconEl) iconEl.className = 'lcw-status-icon is-away';
                if (hintEl) hintEl.textContent = 'We\'ll respond as soon as we\'re back online';
            }
        }
        setBubbleOnline(agentsOnline > 0);
        // Live team.presence: leave Away/Thanks the moment someone is Online
        if (agentsOnline > 0 && awayFormMode && !(parseInt(conversationId, 10) > 0)) {
            try { sessionStorage.removeItem(AWAY_THANKS_KEY); } catch (eClr) {}
            awayFormMode = false;
            var panel = document.getElementById('lc-panel-prechat');
            if (panel) panel.classList.remove('is-away');
            if (prechatFormEnabled && !visitorHasKnownIdentity()) {
                showPrechatForm(true, true);
            } else {
                showIdleChatReady({ keepResume: true, force: true, reason: 'agent came online' });
            }
        }
    }
