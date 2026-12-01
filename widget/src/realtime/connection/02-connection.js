/* widget/src/realtime/connection/02-connection.js â€” part 2 of connection.js */
        if (realtimeClient && realtimeClient.isConnected && realtimeClient.isConnected()
            && realtimeClient.opts && realtimeClient.opts.wsUrl === url
            && realtimeBoundConvId === bindForConv) {
            bindVisitorRealtimeHandlers(realtimeClient);
            stopSafetySync();
            ensureVisitorConvChannel();
            startLiveMessageSync();
            if (typeof window.__lcFlushVisitorPresence === 'function') {
                window.__lcFlushVisitorPresence();
            }
            return true;
        }
        // Do not kill a reconnecting socket unless URL/conversation changed
        if (realtimeClient && realtimeClient.opts && realtimeClient.opts.wsUrl === url
            && realtimeBoundConvId === bindForConv
            && realtimeClient.shouldRun) {
            bindVisitorRealtimeHandlers(realtimeClient);
            if (!token && realtimeClient.opts.token) {
                // keep existing token
            } else if (token) {
                realtimeClient.opts.token = token;
            }
            startLiveMessageSync();
            return true;
        }
        // Avoid disconnect mid-handshake â€” reuse driver if same URL
        if (realtimeClient && realtimeClient.opts && realtimeClient.opts.wsUrl === url
            && realtimeClient.shouldRun && realtimeClient._opening) {
            bindVisitorRealtimeHandlers(realtimeClient);
            realtimeBoundConvId = bindForConv;
            if (token) realtimeClient.opts.token = token;
            return true;
        }
        if (realtimeClient && realtimeClient.disconnect) realtimeClient.disconnect();
        realtimeBoundConvId = 0;
        realtimeClient = window.LCRealtime.create({
            mode: 'ws',
            wsUrl: url,
            token: token || '',
            getToken: fetchVisitorRealtimeToken,
            // Raw tap â€” guarantees message.new paint even if named handlers race
            onRawEvent: function (eventName, data) {
                if (eventName === 'message.new') {
                    handleVisitorMessageNew(data || {});
                } else if (eventName === 'chat.closed') {
                    handleVisitorChatClosed(data || {});
                } else if (eventName === 'chat.invite') {
                    acceptProactiveInvite(data || {});
                } else if (eventName === 'conversation.updated') {
                    handleVisitorConversationUpdated(data || {});
                }
            },
            fallbackPoll: function () {
                scheduleCatchupSync();
                startSafetySyncWhileDisconnected();
                startLiveMessageSync();
            }
        });
        bindVisitorRealtimeHandlers(realtimeClient);
        realtimeBoundConvId = bindForConv;
        realtimeClient.connect();
        // Do not start fast HTTP poll while WS handshake is in progress.
        stopLiveMessageSync();
        startSafetySyncWhileDisconnected();
        return true;
    }

    function tearDownPresenceClient() {
        if (!presenceClient) return;
        try {
            if (typeof presenceClient.disconnect === 'function') presenceClient.disconnect();
        } catch (e) {}
        presenceClient = null;
    }

    var presenceClientUid = '';
    var presenceInitInFlight = 0;
    var presenceWatchdogTimer = null;

    function presenceInitBusy() {
        return presenceInitInFlight > 0 && (Date.now() - presenceInitInFlight) < 20000;
    }

    function startPresenceWatchdog() {
        if (presenceWatchdogTimer) return;
        presenceWatchdogTimer = setInterval(function () {
            if (!visitorUid || parseInt(conversationId, 10) > 0 || presenceInitBusy()) return;
            if (presenceClient && presenceClient.shouldRun && presenceClientUid === visitorUid) return;
            initVisitorPresenceRealtime();
        }, 15000);
    }

    /** Presence token and visitor: channel are bound to the uid â€” redial when it changes. */
    function restartVisitorPresenceRealtime() {
        if (presenceClient && presenceClientUid !== visitorUid) {
            tearDownPresenceClient();
        }
        initVisitorPresenceRealtime();
    }

    function initVisitorPresenceRealtime() {
        if (!visitorUid) return;
        startPresenceWatchdog();
        // While a conversation is open, chat socket owns WS (single connection)
        if (parseInt(conversationId, 10) > 0) return;
        if (presenceClient && presenceClient.shouldRun && presenceClientUid === visitorUid
            && presenceClient.isConnected && presenceClient.isConnected()) {
            bindPresenceMessageFallback(presenceClient);
            return;
        }
        if (presenceInitBusy()) return;
        presenceInitInFlight = Date.now();
        loadRealtimeScript(function () {
            if (!window.LCRealtime || parseInt(conversationId, 10) > 0) {
                presenceInitInFlight = 0;
                return;
            }
            var uidAtStart = visitorUid;
            fetchVisitorPresenceToken().then(function (token) {
                presenceInitInFlight = 0;
                if (!token || realtimeConfig.mode !== 'ws' || !realtimeConfig.wsUrl) return;
                if (parseInt(conversationId, 10) > 0) return;
                if (uidAtStart !== visitorUid) {
                    initVisitorPresenceRealtime();
                    return;
                }
                if (presenceClient && presenceClient.disconnect) {
                    try { presenceClient.disconnect(); } catch (eD) {}
                }
                presenceClientUid = uidAtStart;
                presenceClient = window.LCRealtime.create({
                    mode: 'ws',
                    wsUrl: realtimeConfig.wsUrl,
                    token: token,
                    getToken: fetchVisitorPresenceToken
                });
                presenceClient.on('chat.invite', function (payload) {
                    acceptProactiveInvite(payload || {});
                });
                presenceClient.on('connected', function () {
                    ensureBrandPresenceChannel(presenceClient);
                });
                bindTeamPresenceHandlers(presenceClient);
                bindPresenceMessageFallback(presenceClient);
                presenceClient.connect();
            }, function () {
                presenceInitInFlight = 0;
            });
        });
    }

    function initVisitorRealtime(seedToken) {
        if (!window.LCRealtime) return;

        var bindForConv = parseInt(conversationId, 10) || 0;
        if (bindForConv < 1) return;

        // Keep the presence socket until the chat socket is authenticated.
        // Dropping it first left Assign's join with nobody to deliver to.
        ensureVisitorConvChannel();

        function bootSse(token) {
            if (token) startVisitorSse(token);
        }

        if (realtimeConfig.mode === 'ws' && realtimeConfig.wsUrl
            && realtimeClient
            && realtimeClient.opts && realtimeClient.opts.wsUrl === realtimeConfig.wsUrl
            && realtimeBoundConvId === bindForConv
            && (realtimeClient.isConnected && realtimeClient.isConnected() || realtimeClient.shouldRun)) {
            tearDownPresenceClient();
            bindVisitorRealtimeHandlers(realtimeClient);
            if (realtimeClient.isConnected && realtimeClient.isConnected()) {
                stopSafetySync();
                ensureVisitorConvChannel();
                startWsSafetyCatchup();
                if (typeof window.__lcFlushVisitorPresence === 'function') {
                    window.__lcFlushVisitorPresence();
                }
            }
            // SSE is primary for message bubbles (WS kept for presence/typing)
            if (seedToken) bootSse(seedToken);
            else fetchVisitorRealtimeToken().then(bootSse);
            return;
        }

        if (seedToken && realtimeConfig.wsUrl) {
            connectVisitorRealtimeWithToken(seedToken, realtimeConfig.wsUrl);
            bootSse(seedToken);
            return;
        }

        fetchVisitorRealtimeToken().then(function (token) {
            if ((parseInt(conversationId, 10) || 0) !== bindForConv) return;
            if (!token || realtimeConfig.mode !== 'ws' || !realtimeConfig.wsUrl) {
                startSafetySyncWhileDisconnected();
                startLiveMessageSync();
                return;
            }
            connectVisitorRealtimeWithToken(token, realtimeConfig.wsUrl);
            bootSse(token);
        });
    }
