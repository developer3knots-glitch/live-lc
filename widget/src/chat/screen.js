/**
 * chat/screen.js — which panel screen is showing, and why.
 *
 * decideEntryScreen(): pure — entry state in, { screen, reason } out. The only
 *   place the "what does the visitor see when the widget opens" rules live.
 * setScreen(): every show* painter reports here. Records the screen on
 *   #lc-panel[data-lc-screen], plays one enter transition per frame when the
 *   screen family changes, and logs transitions with ?lc_debug=1.
 *
 * Screens: composer (blank entry composer, no ticket yet), composer-new
 * ("Start a new chat"), chat (thread), prechat, away, away-thanks, ended.
 */
    var currentScreen = '';
    var currentScreenReason = '';
    var screenLog = [];
    var screenShownFamily = '';
    var screenEnterRaf = 0;
    var screenEnterTimer = null;
    /** Blank entry composer is up and nothing typed yet — routing may still replace it. */
    var entryComposerShowing = false;

    function screenFamily(name) {
        if (name === 'prechat' || name === 'away' || name === 'away-thanks') return 'form';
        if (name === 'ended') return 'ended';
        return 'chat';
    }

    function screenDebugEnabled() {
        try {
            if (/[?&]lc_debug=1\b/.test(String(window.location.search || ''))) return true;
            return window.localStorage && window.localStorage.getItem('lc_debug') === '1';
        } catch (e) {
            return false;
        }
    }

    /**
     * Entry routing rules, first match wins.
     * s: { agentsOnline, forceNew, routed, composerActive, bootHold, initInFlight,
     *      openConvId, storedConvId, pendingResumeId, serverLiveId, serverLiveStatus,
     *      uidRotated, awayThanksId, prechatEnabled, identityKnown }
     */
    function decideEntryScreen(s) {
        var online = (parseInt(s.agentsOnline, 10) || 0) > 0;
        var liveStatus = String(s.serverLiveStatus || '').toLowerCase();
        var serverId = parseInt(s.serverLiveId, 10) || 0;
        var storedId = parseInt(s.storedConvId, 10) || 0;
        var openId = parseInt(s.openConvId, 10) || 0;
        var liveOpen = liveStatus === 'active' || liveStatus === 'waiting';
        var thanksId = online ? 0 : (parseInt(s.awayThanksId, 10) || 0);

        // Nobody online: away form, unless a waiting/active thread must open so an agent can join.
        if (!online && !(liveOpen && (serverId > 0 || openId > 0 || storedId > 0))
            && !s.bootHold && !s.initInFlight && !storedId) {
            if (thanksId > 0 && serverId === thanksId && liveStatus === 'waiting') {
                return { screen: 'away-thanks', reason: 'offline, message already sent' };
            }
            return { screen: 'away', reason: 'no agent online' };
        }
        if (s.routed) return { screen: 'keep', reason: 'already routed' };
        if (s.composerActive) return { screen: 'keep', reason: 'visitor is typing or chatting' };
        if (s.bootHold || s.initInFlight || (parseInt(s.pendingResumeId, 10) || 0) > 0) {
            return { screen: 'keep', reason: 'chat loading' };
        }
        if (s.forceNew) {
            if (!online) return { screen: 'away', reason: 'no agent online (new chat)' };
            if (s.prechatEnabled && !s.identityKnown) return { screen: 'prechat', reason: 'pre-chat form (new chat)' };
            return { screen: 'composer-new', reason: 'start a new chat' };
        }
        if (storedId > 0) return { screen: 'chat', reason: 'resume this tab\'s chat', resumeId: storedId };
        // New identity (incognito, new IP): same entry as any new visitor; old-identity
        // live/pending ids belong to someone else and are dropped.
        if (s.uidRotated) {
            if (!online) return { screen: 'away', reason: 'no agent online (new identity)', dropIdentity: true };
            if (s.prechatEnabled && !s.identityKnown) {
                return { screen: 'prechat', reason: 'pre-chat form (new identity)', dropIdentity: true };
            }
            return { screen: 'composer', reason: 'new visitor (new identity)', dropIdentity: true };
        }
        if (!online && thanksId > 0 && serverId === thanksId && liveStatus === 'waiting') {
            return { screen: 'away-thanks', reason: 'offline, message already sent' };
        }
        if (serverId > 0 && (liveOpen || liveStatus === 'closed')) {
            return { screen: 'chat', reason: 'server has a ' + liveStatus + ' chat', resumeId: serverId, fromServer: true };
        }
        if (!online) return { screen: 'away', reason: 'no agent online' };
        if (s.prechatEnabled && !s.identityKnown) return { screen: 'prechat', reason: 'pre-chat form' };
        // Another status (e.g. missed) on a server thread: reopen it quietly, as before.
        if (serverId > 0) return { screen: 'chat', reason: 'server thread ' + (liveStatus || 'unknown'), resumeId: serverId, quiet: true };
        return { screen: 'composer', reason: 'new visitor' };
    }

    /** Painters often pass through a screen in one tick (prechat → away); log only where the tick lands. */
    var screenTickFrom = null;

    function setScreen(name, reason) {
        entryComposerShowing = name === 'composer';
        if (name === currentScreen) {
            // Same screen, newer cause (e.g. boot placeholder confirmed by routing).
            if (reason) {
                currentScreenReason = reason;
                try { if (window.__lcScreen) window.__lcScreen.reason = reason; } catch (eR) {}
            }
            return false;
        }
        if (screenTickFrom === null) {
            screenTickFrom = currentScreen;
            Promise.resolve().then(commitScreenTick);
        }
        currentScreen = name;
        currentScreenReason = reason || '';
        var panel = document.getElementById('lc-panel');
        if (panel) panel.setAttribute('data-lc-screen', name);
        scheduleScreenEnter();
        return true;
    }

    function commitScreenTick() {
        var from = screenTickFrom;
        screenTickFrom = null;
        if (from === currentScreen) return;
        screenLog.push({ from: from, to: currentScreen, reason: currentScreenReason, at: Date.now() });
        if (screenLog.length > 30) screenLog.shift();
        try {
            window.__lcScreen = { screen: currentScreen, reason: currentScreenReason, log: screenLog };
        } catch (eW) {}
        if (screenDebugEnabled() && window.console) {
            console.info('[lc-screen] ' + (from || '-') + ' -> ' + currentScreen + (currentScreenReason ? ' (' + currentScreenReason + ')' : ''));
        }
    }

    /** One fade per frame, only when the family changes (form ↔ chat ↔ ended). */
    function scheduleScreenEnter() {
        if (screenEnterRaf) return;
        var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
        screenEnterRaf = raf(function () {
            screenEnterRaf = 0;
            var family = screenFamily(currentScreen);
            var first = !screenShownFamily;
            if (family === screenShownFamily) return;
            screenShownFamily = family;
            if (first || typeof widgetRevealed === 'undefined' || !widgetRevealed) return;
            var panel = document.getElementById('lc-panel');
            if (!panel) return;
            panel.classList.remove('lcw-screen-enter');
            void panel.offsetWidth;
            panel.classList.add('lcw-screen-enter');
            if (screenEnterTimer) clearTimeout(screenEnterTimer);
            screenEnterTimer = setTimeout(function () {
                screenEnterTimer = null;
                panel.classList.remove('lcw-screen-enter');
            }, 260);
        });
    }

    function composerHasDraft() {
        var input = document.getElementById('lc-input');
        return !!(input && String(input.value || '').trim());
    }
