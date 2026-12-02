/* widget/src/boot/01-boot.js — part 1 of 01-boot-core.js */
/* LC widget module: 01-boot-core.js — Boot, flags, identity, navigation helpers */
var LC_WIDGET_BUILD = 322;
    // Hard WS-only: visitor text is sent and delivered on the socket.
    // Empty-transcript one-shot history seed may still hit visitor-poll.php.
    var LC_WS_ONLY = true;
    window.__LC_WIDGET_BUILD = LC_WIDGET_BUILD;
    window.__LC_WS_ONLY = LC_WS_ONLY;
    window.__lcRtDebug = function () {
        var cid = parseInt(conversationId, 10) || 0;
        var vCh = visitorUid
            ? ('visitor:' + String(visitorUid).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64))
            : '';
        var rt = realtimeClient;
        return {
            build: LC_WIDGET_BUILD,
            wsOnly: !!LC_WS_ONLY,
            conversationId: cid,
            wsConnected: !!(rt && rt.isConnected && rt.isConnected()),
            handlersBound: !!(rt && rt._lcVisitorHandlersBound),
            hasConv: !!(rt && rt.hasChannel && cid && rt.hasChannel('conv:' + cid)),
            hasVisitor: !!(rt && rt.hasChannel && vCh && rt.hasChannel(vCh)),
            authedChannels: rt && rt._authedChannels ? Object.keys(rt._authedChannels) : [],
            wsDeliveryProven: isVisitorWsDeliveryProven(),
            lastWsMessageAt: window.__lcLastWsMessageAt || 0,
            lastWsProbeAt: window.__lcLastWsProbeAt || 0,
            wsAgentPainted: !!window.__lcWsAgentPainted,
            wsFrameCount: window.__lcWsFrameCount || 0,
            wsLastFrameAt: window.__lcWsLastFrameAt || 0,
            wsLastFrameType: window.__lcWsLastFrameType || '',
            wsInbox: (window.__lcWsInbox || []).slice(-5),
            sseConnected: !!(visitorSse && visitorSse.readyState === 1),
            sseUrl: visitorSseUrl || '',
            lastSseAt: window.__lcLastSseMessageAt || 0,
            lastSseEvent: window.__lcLastSseEvent || '',
            longPollActive: !!visitorWaitActive,
            lastLongPollAt: window.__lcLastLongPollAt || 0,
            lastLongPollCount: window.__lcLastLongPollCount || 0,
            lastPayload: window.__lcLastWsMessagePayload
                ? {
                    cid: window.__lcLastWsMessagePayload.conversation_id,
                    mid: (window.__lcLastWsMessagePayload.message
                        && window.__lcLastWsMessagePayload.message.id)
                        || window.__lcLastWsMessagePayload.message_id || 0,
                    text: window.__lcLastWsMessagePayload.message
                        ? String(window.__lcLastWsMessagePayload.message.message || '').slice(0, 60)
                        : ''
                }
                : null
        };
    };

    /** True when message HTTP paths must stay silent (WS owns live delivery). */
    function blockHttpMessageSync() {
        // WS owns delivery only while it is up. A visitor whose socket cannot
        // connect must still receive agent replies over HTTP catch-up.
        return !!LC_WS_ONLY && isVisitorWsLive();
    }

    /** True only after this tab has actually received a chat/probe event over WS. */
    function isVisitorWsDeliveryProven() {
        if (window.__lcWsAgentPainted) return true;
        if ((window.__lcLastWsMessageAt || 0) > 0) return true;
        if ((window.__lcLastWsProbeAt || 0) > 0) return true;
        var t = String(window.__lcWsLastFrameType || '');
        return t.indexOf('event:message.new') === 0 || t.indexOf('event:ws.probe') === 0;
    }

    // Host themes (Elementor and similar) capture <a> clicks and cancel them.
    // Open chat links ourselves before that handler runs.
    var widgetLinkOpenedAt = 0;
    function widgetMessageLinkFromEvent(e) {
        var node = e && e.target;
        if (!node || !node.closest) return null;
        var link = node.closest('a.lc-msg-link');
        if (!link || !link.closest('#lc-widget-root')) return null;
        var href = link.getAttribute('data-lc-url') || link.getAttribute('href') || '';
        if (!/^https?:\/\//i.test(href)) return null;
        return href;
    }
    function openWidgetMessageLink(e) {
        if (!e) return;
        if (e.type === 'auxclick') {
            if (e.button !== 1) return;
        } else if (e.button) {
            return;
        }
        var href = widgetMessageLinkFromEvent(e);
        if (!href) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
        if (Date.now() - widgetLinkOpenedAt < 500) return;
        widgetLinkOpenedAt = Date.now();
        window.open(href, '_blank', 'noopener,noreferrer');
    }
    window.addEventListener('pointerup', openWidgetMessageLink, true);
    window.addEventListener('click', openWidgetMessageLink, true);
    window.addEventListener('auxclick', openWidgetMessageLink, true);

    var script = document.currentScript;
    var siteUrl = (script && script.getAttribute('data-site')) || '';
    if (!siteUrl) {
        var src = script.src || '';
        siteUrl = src.replace(/\/widget\/(?:embed(?:-app)?\.js|src-bundle\.php).*$/i, '');
        if (!siteUrl || siteUrl === src) {
            siteUrl = src.replace(/\/widget\/[^?#]*.*$/i, '');
        }
    }
    siteUrl = siteUrl.replace(/\/$/, '');

    function apiHeaders(extra) {
        var headers = extra ? Object.assign({}, extra) : {};
        if (siteUrl.indexOf('ngrok') !== -1) {
            headers['ngrok-skip-browser-warning'] = '1';
        }
        return headers;
    }

    /**
     * 1 while this page is fresh from a reload, so the server keeps the visit even
     * if the old page's unload looked like a tab close. Only the first 30 s count:
     * after that a return to this page is a real comeback (new visit).
     */
    function pageReloadFlag() {
        try {
            if (!window.performance || performance.now() > 30000) return 0;
            var nav = performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
            if (nav && nav.type) return nav.type === 'reload' ? 1 : 0;
            return performance.navigation && performance.navigation.type === 1 ? 1 : 0;
        } catch (eNav) {
            return 0;
        }
    }

    var brandKey = (script && script.getAttribute('data-brand')) || 'default';
    // Always maximize on page load / reload (site data-auto-open=never is ignored).
    var autoOpenOnMessage = ((script && script.getAttribute('data-auto-open-msg')) || 'true').toLowerCase() !== 'false';
    var didAutoOpenOnLoad = false;

    var STORAGE_KEY = 'lc_visitor_uid_' + brandKey;
    // localStorage throws in some in-app browsers / blocked-storage modes, which
    // used to kill the widget (visit never recorded). Cookie keeps the uid
    // stable across pages so one browser stays one visitor.
    function readStoredVisitorUid() {
        var v = '';
        try { v = localStorage.getItem(STORAGE_KEY) || ''; } catch (eLs) {}
        if (!v) {
            try {
                var m = document.cookie.match(new RegExp('(?:^|; )' + STORAGE_KEY + '=([^;]*)'));
                if (m) v = decodeURIComponent(m[1]);
            } catch (eCk) {}
        }
        return /^v_[A-Za-z0-9_]{6,80}$/.test(v) ? v : '';
    }
    function storeVisitorUid(v) {
        try { localStorage.setItem(STORAGE_KEY, v); } catch (eLs) {}
        try {
            document.cookie = STORAGE_KEY + '=' + encodeURIComponent(v) + '; path=/; max-age=31536000; SameSite=Lax';
        } catch (eCk) {}
    }
    var visitorUid = readStoredVisitorUid();
    if (!visitorUid) {
        visitorUid = 'v_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
    }
    storeVisitorUid(visitorUid);

    function adoptVisitorUid(nextUid, rotated) {
        nextUid = String(nextUid || '').trim();
        if (!nextUid || nextUid === visitorUid) {
            return false;
        }
        visitorUid = nextUid;
        storeVisitorUid(visitorUid);
        if (typeof restartVisitorPresenceRealtime === 'function') {
            setTimeout(restartVisitorPresenceRealtime, 0);
        }
        // Only wipe when IP identity actually rotated. Clearing token mid-chat
        // (while bubbles stay on screen) causes "Invalid session" on send.
        if (!rotated) {
            return true;
        }
        conversationId = null;
        chatToken = '';
        lastMsgId = 0;
        pendingResumeConvId = null;
        serverLiveConversationId = 0;
        serverLiveConversationStatus = '';
        serverIdentityComplete = false;
        serverVisitorName = '';
        serverVisitorEmail = '';
        serverVisitorPhone = '';
        entryRouted = false;
        persistConversationId(null);
        persistChatToken('');
        try { chatStore().removeItem(LAST_MSG_KEY); } catch (eClear) {}
        chatClosed = false;
        // New visitor identity → show landing popup + push again
        didAutoOpenOnLoad = false;
        scheduleWelcomeEngagement();
        return true;
    }

    function applyVisitorIdentityFromResponse(data) {
        if (!data) return;
        if (data.visitor_uid) {
            adoptVisitorUid(data.visitor_uid, !!data.visitor_uid_rotated);
        }
    }
