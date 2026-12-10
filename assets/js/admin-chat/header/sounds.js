/**
 * admin-chat/05-sounds.js — Notify sounds
 */
    syncBrowserState(selectedId, currentTab);
    var currentVisitorEmail = '';
    var currentVisitorPhone = '';
    var currentVisitorName = '';
    var contactFieldsDirty = false;
    var chatRefEl = document.getElementById('lc-chat-ref');
    var chatRefCodeEl = document.getElementById('lc-chat-ref-code');
    var chatRefCopyBtn = document.getElementById('lc-chat-ref-copy');
    var transferRefEl = document.getElementById('lc-transfer-ref');
    var transferRefCodeEl = document.getElementById('lc-transfer-ref-code');
    var inboxSoundReady = false;
    var lastInboxWaiting = 0;
    var lastInboxUnread = 0;
    var typingEl = document.getElementById('lc-typing-indicator');
    var typingLabelEl = document.getElementById('lc-typing-label');
    var ownTypingActive = false;
    var typingHeartbeatTimer = null;
    var typingIdleTimer = null;
    var lastTypingPostAt = 0;

    var recentNotifyAt = {};

    function playNotifyEvent(eventName, dedupeKey) {
        var event = eventName || 'message_here';
        if (window.LCNotifyEnabled && !window.LCNotifyEnabled(event)) {
            return false;
        }
        var key = String(dedupeKey || eventName || '');
        var now = Date.now();
        if (key && recentNotifyAt[key] && (now - recentNotifyAt[key]) < 2500) {
            return false;
        }
        // Same key space as admin-core (no chat:/browser: prefix) — one claim → one alert.
        if (key && window.LCNotifyClaim && !window.LCNotifyClaim(key, 45000)) {
            return false;
        }
        if (key) recentNotifyAt[key] = now;

        // Always go through shared deliver path so Settings events get an OS/browser
        // banner (not toast-only). Foreground still gets sound/pulse from deliver.
        var titleMap = {
            message_here: 'New message',
            message_other: 'New message',
            chat_new: 'Incoming chat',
            chat_return: 'Returning visitor',
            chat_continued: 'Chat continued',
            queue_waiting: 'Chat waiting',
            visitor_new: 'Visitor on site',
            visitor_return: 'Returning visitor',
            visitor_left: 'Visitor left',
            chat_closed: 'Chat closed',
            chat_transfer: 'Chat transferred'
        };
        var title = titleMap[event] || 'Live chat';
        var baseUrl = String(window.LC_BASE_URL || '').replace(/\/$/, '');
        // Match web-push tags for messages (lc-msg-{id}) so OS coalesces local + push.
        var osTag = 'lc-evt-' + String(key || event).slice(0, 100);
        if (key.indexOf('msg:') === 0) {
            osTag = 'lc-msg-' + key.slice(4);
        } else if (key.indexOf('close:') === 0) {
            osTag = 'lc-closed-' + key.slice(6);
        } else if (key.indexOf('left:') === 0) {
            osTag = 'lc-visitor-left-' + key.slice(5);
        } else if (key.indexOf('cont:') === 0) {
            osTag = 'lc-cont-' + key.slice(5);
        }
        if (window.LCNotifyDeliver) {
            window.LCNotifyDeliver({
                soundEvent: event,
                pulse: true,
                browser: {
                    name: title,
                    detail: '',
                    key: key || event,
                    options: {
                        title: title,
                        body: title,
                        tag: osTag,
                        url: baseUrl + '/admin/chats.php'
                    }
                }
            });
            return true;
        }

        if (window.LCNotifySound && typeof window.LCNotifySound.play === 'function') {
            window.LCNotifySound.play({ force: true, event: eventName || 'message_here' });
        }
        if (window.LCTabNotify && typeof window.LCTabNotify.pulse === 'function') {
            window.LCTabNotify.pulse();
        }
        return true;
    }

    function recentContinue(cid) {
        var t = recentNotifyAt['cont:' + (parseInt(cid, 10) || 0)];
        return !!(t && (Date.now() - t) < 3000);
    }

    function playIncomingSound(eventName, dedupeKey) {
        playNotifyEvent(eventName || 'message_here', dedupeKey);
    }
