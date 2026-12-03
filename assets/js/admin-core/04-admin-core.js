/**
 * assets/js/admin-core/04-admin-core.js — split from admin-core.js
 */
        function showTransferToast(title, detail, chatUrl) {
            var el = document.getElementById('lc-transfer-toast');
            if (!el) {
                el = document.createElement('div');
                el.id = 'lc-transfer-toast';
                el.className = 'lc-return-toast lc-land-toast';
                el.setAttribute('role', 'status');
                document.body.appendChild(el);
            }
            el.innerHTML =
                '<i class="ti ti-arrows-exchange" aria-hidden="true"></i>' +
                '<div><strong>Chat transferred to you</strong><span>' +
                esc(title || 'A chat was transferred to you') + (detail ? ' · ' + esc(detail) : '') +
                '</span></div>';
            el.classList.add('is-visible');
            clearTimeout(showTransferToast._t);
            showTransferToast._t = setTimeout(function () {
                el.classList.remove('is-visible');
            }, 12000);
            el.onclick = function () {
                window.location.href = chatUrl || (notifyBase + '/admin/chats.php');
            };
        }

        /**
         * Tab/window not actively in front of the agent — OS banner owns the alert.
         * document.hidden alone is not enough: a visible-but-unfocused window
         * (another app on top) still needs the OS banner.
         */
        function pageIsBackground() {
            try {
                if (typeof document === 'undefined') return false;
                if (document.hidden) return true;
                if (document.visibilityState === 'hidden') return true;
                if (typeof document.hasFocus === 'function' && !document.hasFocus()) return true;
            } catch (eBg) { /* ignore */ }
            return false;
        }

        /** Settings → Silent / none / off = OS banner with no chime. */
        function notifyEventIsSilent(eventName) {
            var key = String(eventName || '');
            if (!key) return false;
            var map = window.LC_NOTIFY_SOUNDS || {};
            var sound = String(map[key] || 'default').toLowerCase();
            return sound === 'none' || sound === 'off' || sound === 'silent';
        }

        /**
         * One delivery path per claimed event (honors LCNotifyEnabled upstream):
         * - foreground → toast + sound (+ tab pulse); never OS banner
         * - background → local OS banner via SW showNotification / Notification API
         *   Server push still covers frozen background tabs (sw-admin skips only
         *   when a focused admin window is visible).
         */
        function deliverClaimedNotify(opts) {
            opts = opts || {};
            if (opts.soundEvent && window.LCNotifyEnabled && !window.LCNotifyEnabled(opts.soundEvent)) {
                return 'disabled';
            }
            if (pageIsBackground()) {
                // Always show a local OS banner while this tab is open-but-hidden.
                // Push covers the case where this tab's JS is frozen.
                if (opts.browser && typeof opts.browser === 'object') {
                    var browserOpts = Object.assign({}, opts.browser.options || {});
                    if (notifyEventIsSilent(opts.soundEvent)) {
                        browserOpts.silent = true;
                    }
                    fireBrowserPush(
                        opts.browser.name,
                        opts.browser.detail,
                        opts.browser.key,
                        browserOpts
                    );
                }
                return 'background';
            }
            if (typeof opts.toast === 'function') {
                try { opts.toast(); } catch (eToast) { /* ignore */ }
            }
            if (opts.soundEvent && window.LCNotifySound && typeof window.LCNotifySound.play === 'function') {
                window.LCNotifySound.play({ force: true, event: opts.soundEvent });
            }
            if (opts.pulse !== false && window.LCTabNotify && typeof window.LCTabNotify.pulse === 'function') {
                window.LCTabNotify.pulse(1);
            }
            return 'foreground';
        }

        window.LCNotifyPageHidden = pageIsBackground;
        window.LCNotifyDeliver = deliverClaimedNotify;

        function fireBrowserPush(name, detail, visitorKey, options) {
            options = options || {};
            if (!notifyHostOk()) return;
            if (!window.Notification || Notification.permission !== 'granted') {
                showPermissionBanner();
                return;
            }
            var title = options.title || 'Visitor on site';
            var body = options.body || ((name || 'Visitor') + (detail ? ' — ' + detail : ' is browsing your website'));
            // Stable tag (no Date.now) so OS/browser coalesces if two tabs race
            var tag = String(options.tag || ('lc-visitor-land-' + String(visitorKey || name || 'alert'))).slice(0, 120);
            var targetUrl = options.url || trafficUrl;
            var opts = {
                body: body,
                tag: tag,
                // renotify so a new event with the same tag still surfaces an OS banner
                renotify: true,
                requireInteraction: false,
                data: { url: targetUrl }
            };
            if (options.silent === true) {
                opts.silent = true;
            }

            function autoCloseSwNotification(reg, closeTag) {
                if (!reg || typeof reg.getNotifications !== 'function') return;
                setTimeout(function () {
                    try {
                        reg.getNotifications({ tag: closeTag }).then(function (list) {
                            (list || []).forEach(function (item) {
                                try { item.close(); } catch (eC) {}
                            });
                        }).catch(function () {});
                    } catch (eGet) { /* ignore */ }
                }, 10000);
            }

            var showViaSw = function (reg) {
                if (!reg || typeof reg.showNotification !== 'function') return false;
                try {
                    var shown = reg.showNotification(title, opts);
                    if (shown && typeof shown.then === 'function') {
                        shown.then(function () { autoCloseSwNotification(reg, tag); }).catch(function () {
                            fallbackNotification(title, opts, targetUrl);
                        });
                    } else {
                        autoCloseSwNotification(reg, tag);
                    }
                    return true;
                } catch (eSw) {
                    return false;
                }
            };

            var viaSw = swReg && showViaSw(swReg);
            if (!viaSw && navigator.serviceWorker && navigator.serviceWorker.ready) {
                navigator.serviceWorker.ready.then(function (reg) {
                    swReg = reg;
                    if (!showViaSw(reg)) fallbackNotification(title, opts, targetUrl);
                }).catch(function () {
                    fallbackNotification(title, opts, targetUrl);
                });
            } else if (!viaSw) {
                fallbackNotification(title, opts, targetUrl);
            }
        }

        function fallbackNotification(title, opts, targetUrl) {
            try {
                var n = new Notification(title, opts);
                n.onclick = function () {
                    try { window.focus(); } catch (eF) {}
                    window.location.href = targetUrl || trafficUrl;
                    try { n.close(); } catch (eC) {}
                };
                setTimeout(function () {
                    try { n.close(); } catch (eAuto) {}
                }, 10000);
            } catch (eN) { /* ignore */ }
        }

        function notifyLeft(payload) {
            payload = payload || {};
            if (window.LCNotifyEnabled && !window.LCNotifyEnabled('visitor_left')) {
                return false;
            }
            var leftId = String(payload.visitor_id || payload.visitor_uid || payload.conversation_id || '');
            if (!leftId) {
                leftId = String(payload.name || 'visitor') + '|' + String(payload.page_path || payload.ip || '');
            }
            if (!canNotifyVisitor('left:' + leftId)) return false;
            // Stamp every known alias so traffic.changed + conversation.updated cannot double-fire.
            if (payload.visitor_id) window.LCNotifyStamp('left:' + payload.visitor_id);
            if (payload.visitor_uid) window.LCNotifyStamp('left:' + payload.visitor_uid);
            if (payload.conversation_id) window.LCNotifyStamp('left:' + payload.conversation_id);
            if (payload.visitor_id) unmarkKnown(payload.visitor_id);
            if (payload.visitor_uid) unmarkKnown(payload.visitor_uid);
            var name = payload.name || 'Visitor';
            var detail = payload.page_path || payload.ip || '';
            deliverClaimedNotify({
                soundEvent: 'visitor_left',
                toast: function () { showLandToast(name, detail, 'Visitor left'); },
                browser: {
                    name: name,
                    detail: detail,
                    key: 'left:' + leftId,
                    options: {
                        title: 'Visitor left',
                        body: (name || 'Visitor') + ' left the website' + (detail ? ' — ' + detail : ''),
                        tag: 'lc-visitor-left-' + leftId,
                        url: trafficUrl
                    }
                }
            });
            return true;
        }

        function notifyLand(payload, source) {
            payload = payload || {};
            if (payload.notify === false || payload.notify === 0 || payload.notify === '0') {
                return false;
            }
            var presence = String(payload.presence || 'browsing').toLowerCase();
            if (presence === 'left') {
                return notifyLeft(payload);
            }

            // Require an explicit land/return signal — bare traffic.changed must not alert.
            var explicitLand = payload.notify === true || payload.notify === 1 || payload.notify === '1'
                || payload.is_new === true || payload.is_new === 1 || payload.is_new === '1'
                || payload.returning === true || payload.returning === 1 || payload.returning === '1'
                || payload.is_returning === true || payload.is_returning === 1 || payload.is_returning === '1';
            if (!explicitLand) {
                return false;
            }

            var vid = payload.visitor_id || payload.visitor_uid || '';
            var landReturningEarly = payload.returning === true || payload.returning === 1 || payload.returning === '1'
                || payload.is_returning === true || payload.is_returning === 1 || payload.is_returning === '1'
                || payload.is_new === false || payload.is_new === 0 || payload.is_new === '0';
            if (window.LCNotifyEnabled && !window.LCNotifyEnabled(landReturningEarly ? 'visitor_return' : 'visitor_new')) {
                return false;
            }
            var landKey = vid
                ? ('land:' + vid)
                : ('land:' + (payload.conversation_id || (String(payload.name || 'visitor') + '|' + String(payload.page_path || payload.ip || ''))));
            if (!canNotifyVisitor(landKey)) return false;
            if (vid) window.LCNotifyStamp('land:' + vid);
            if (payload.visitor_uid) window.LCNotifyStamp('land:' + payload.visitor_uid);
            if (payload.conversation_id) window.LCNotifyStamp('land:' + payload.conversation_id);

            markKnown(vid, payload);

            var name = payload.name || 'Visitor';
            var detail = payload.page_path || payload.ip || '';
            var landReturning = landReturningEarly;
            deliverClaimedNotify({
                soundEvent: landReturning ? 'visitor_return' : 'visitor_new',
                toast: function () { showLandToast(name, detail); },
                browser: {
                    name: name,
                    detail: detail,
                    key: landKey,
                    options: {
                        title: landReturning ? 'Returning visitor' : 'Visitor on site',
                        body: (name || 'Visitor') + (detail ? ' — ' + detail : ' is browsing your website'),
                        tag: 'lc-visitor-land-' + landKey,
                        url: trafficUrl
                    }
                }
            });
            return true;
        }
