/* widget/src/chat/routing/01-routing.js — part 1 of routing.js */
/**
 * chat/routing.js — Entry routing, prechat, start direct chat
 */
    function routeVisitorEntry(data, options) {
        options = options || {};
        if (!data || !data.success) return;
        applyWidgetSettings(data);
        var online = (parseInt(agentsOnline, 10) || 0) > 0;
        if (online && readAwayThanksId()) {
            try { sessionStorage.removeItem(AWAY_THANKS_KEY); } catch (eThanks) {}
        }
        var decision = decideEntryScreen({
            agentsOnline: agentsOnline,
            forceNew: !!options.forceNew,
            routed: entryRouted,
            composerActive: !isIdleLandingVisible() && !!(conversationId || chatInitInFlight || chatComposerActive()),
            bootHold: bootHoldForChat,
            initInFlight: chatInitInFlight,
            openConvId: conversationId,
            storedConvId: getStoredConversationId(),
            pendingResumeId: pendingResumeConvId,
            serverLiveId: serverLiveConversationId,
            serverLiveStatus: serverLiveConversationStatus,
            uidRotated: !!data.visitor_uid_rotated,
            awayThanksId: readAwayThanksId(),
            prechatEnabled: !!prechatFormEnabled,
            identityKnown: visitorHasKnownIdentity()
        });
        applyEntryDecision(decision);
    }

    function applyEntryDecision(d) {
        var screen = d.screen;
        entryRouted = true;
        if (screen === 'keep') {
            scheduleAutoOpenOnLoad();
            markWidgetViewReady();
            return;
        }
        if (d.dropIdentity || screen === 'composer-new') {
            bootHoldForChat = false;
            pendingResumeConvId = null;
            serverLiveConversationId = 0;
            serverLiveConversationStatus = '';
            persistConversationId(null);
            persistChatToken('');
        }
        if (screen === 'away' || screen === 'away-thanks') {
            var draft = composerHasDraft() ? String(document.getElementById('lc-input').value || '') : '';
            if (screen === 'away-thanks') showAwayThanks();
            else showAwayForm();
            // Typed in the composer, then the team went offline: keep the words.
            var awayBox = document.getElementById('lc-prechat-message');
            if (draft && awayBox && !awayBox.value) awayBox.value = draft;
            scheduleAutoOpenOnLoad();
            requestBrowserGeo();
            markWidgetViewReady();
            return;
        }
        if (screen === 'chat' && !d.quiet) {
            pendingResumeConvId = d.resumeId;
            beginResumeTranscriptGate();
            hideIdleIntro();
            // This tab's closed thread must not open a live composer while init is in flight.
            if (d.fromServer || String(serverLiveConversationStatus || '').toLowerCase() !== 'closed') {
                showChatView();
            }
            showChatLoading('Loading chat...', 'Waiting for chat to load');
            initChat({ resumeConversationId: d.resumeId });
            scheduleAutoOpenOnLoad();
            markWidgetViewReady();
            return;
        }
        if (screen === 'chat') {
            pendingResumeConvId = d.resumeId;
            showIdleChatReady({ keepResume: true });
            scheduleAutoOpenOnLoad();
            requestBrowserGeo();
            markWidgetViewReady();
            return;
        }
        if (screen === 'composer-new') {
            beginFreshChatFromIdle();
            scheduleAutoOpenOnLoad();
            markWidgetViewReady();
            return;
        }
        if (screen === 'prechat') {
            if (d.dropIdentity || /new chat/.test(d.reason)) {
                pendingResumeConvId = null;
                persistConversationId(null);
                persistChatToken('');
            }
            showPrechatForm(true);
        } else {
            showIdleChatReady({ force: true, reason: d.reason });
            if (!prechatFormEnabled) scheduleWelcomeEngagement();
        }
        scheduleAutoOpenOnLoad();
        requestBrowserGeo();
        markWidgetViewReady();
    }

    function beginNewConversationFlow(options) {
        options = options || {};
        entryRouted = false;
        fetchWidgetSettings(function (data) {
            routeVisitorEntry(data, options);
        });
    }

    function brandWelcomeText() {
        return String((settings && settings.welcome_message) || '').trim();
    }

    function idleWelcomeText() {
        var welcome = brandWelcomeText();
        var offline = String((settings && settings.offline_message) || '').trim();
        if ((parseInt(agentsOnline, 10) || 0) > 0) {
            return welcome;
        }
        return offline || welcome;
    }

    function isRemovedBrandWelcome(m) {
        if (!m || m._idlePreview || (m.sender_type || '') !== 'system') return false;
        if (brandWelcomeText() !== '') return false;
        return String(m.message || '').trim() === 'Hi! How can we help you today?';
    }
