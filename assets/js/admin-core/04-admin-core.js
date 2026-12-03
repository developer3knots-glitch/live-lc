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
         * - ALWAYS try OS/browser banner when opts.browser is set (Settings expectation)
         * - foreground → also toast + sound (+ tab pulse)
         * - background → OS banner only (toast skipped)
         * Server push still covers frozen tabs (sw-admin).
         */
        function deliverClaimedNotify(opts) {
            opts = opts || {};
            if (opts.soundEvent && window.LCNotifyEnabled && !window.LCNotifyEnabled(opts.soundEvent)) {
                return 'disabled';
            }
            var bg = pageIsBackground();

            // Desktop/browser notification — independent of toast. Toast working
            // without this path meant OS banners never fired while the tab was focused.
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

            if (!bg) {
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
            return 'background';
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
            // Unique-enough tag so the OS actually surfaces each event (stable base + time).
            var baseTag = String(options.tag || ('lc-visitor-land-' + String(visitorKey || name || 'alert'))).slice(0, 100);
            var tag = (baseTag + '-' + String(Date.now()).slice(-7)).slice(0, 120);
            var targetUrl = options.url || trafficUrl;
            var opts = {
                body: body,
                tag: tag,
                renotify: true,
                requireInteraction: false,
                data: { url: targetUrl }
            };
            if (options.silent === true) {
                opts.silent = true;
            }

            // Page Notification API is the reliable path while this tab's JS is alive.
            // (SW showNotification was preferred before and could "succeed" without a banner,
            // which skipped this fallback — toast still worked via the foreground path.)
            showPageNotification(title, opts, targetUrl);

            // Best-effort mirror via SW (same tag family); ignore failures.
            try {
                if (swReg && typeof swReg.showNotification === 'function') {
                    var p = swReg.showNotification(title, opts);
                    if (p && typeof p.catch === 'function') p.catch(function () {});
                } else if (navigator.serviceWorker && navigator.serviceWorker.ready) {
                    navigator.serviceWorker.ready.then(function (reg) {
                        swReg = reg;
                        if (reg && typeof reg.showNotification === 'function') {
                            var p2 = reg.showNotification(title, opts);
                            if (p2 && typeof p2.catch === 'function') p2.catch(function () {});
                        }
                    }).catch(function () {});
                }
            } catch (eSw) { /* ignore */ }
        }

        function showPageNotification(title, opts, targetUrl) {
            try {
                var n = new Notification(title, opts);
                n.onclick = function () {
                    try { window.focus(); } catch (eF) {}
                    window.location.href = targetUrl || trafficUrl;
                    try { n.close(); } catch (eC) {}
                };
                setTimeout(function () {
                    try { n.close(); } catch (eAuto) {}
                }, 12000);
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
