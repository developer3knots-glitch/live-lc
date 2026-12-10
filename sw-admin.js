/**
 * Admin browser notifications (visitor land / chat alerts).
 * A visible admin tab handles its own toast. A minimized or background
 * tab still gets the phone/browser notification.
 */
self.addEventListener('install', function (event) {
    self.skipWaiting();
});

self.addEventListener('activate', function (event) {
    if (self.location.hostname !== 'livechat.360cloud.site') {
        event.waitUntil(self.registration.unregister());
        return;
    }
    event.waitUntil(self.clients.claim());
});

self.addEventListener('push', function (event) {
    if (self.location.hostname !== 'livechat.360cloud.site') {
        event.waitUntil(self.registration.unregister());
        return;
    }
    var data = {};
    try {
        data = event.data ? event.data.json() : {};
    } catch (e) {
        data = {};
    }
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
            // Only a FOCUSED admin tab owns the alert (in-tab toast + sound).
            // Do NOT skip on visibilityState===visible alone — a visible but
            // unfocused window (another app on top) still needs the OS banner.
            // Unfocused / minimized tabs often have JS frozen, so push must show.
            // Same tag as local banners coalesces doubles when both paths run.
            for (var i = 0; i < clientList.length; i++) {
                var client = clientList[i];
                var url = client && client.url ? client.url : '';
                var onAdmin = url.indexOf('/admin/') !== -1 || url.indexOf('/admin?') !== -1;
                if (!onAdmin) continue;
                if (client.focused === true) {
                    return;
                }
            }
            var target = data.url || '/admin/chats.php';
            var quiet = data.silent === true;
            // Stable tag (no Date.now) — same as page fireBrowserPush / web-push
            // lc-msg-{id} so local + push share one OS banner, never two stacks.
            var options = {
                body: data.body || '',
                tag: String(data.tag || 'lc-push').slice(0, 120),
                timestamp: Date.now(),
                renotify: false,
                data: { url: target }
            };
            if (quiet) {
                options.silent = true;
            }
            return self.registration.showNotification(data.title || 'Live chat', options);
        })
    );
});

self.addEventListener('notificationclick', function (event) {
    event.notification.close();
    var data = event.notification.data || {};
    var raw = data.url || '/admin/chats.php';
    var target;
    try {
        target = new URL(raw, self.location.origin).href;
    } catch (eUrl) {
        target = self.location.origin + '/admin/chats.php';
    }
    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
            var admin = [];
            var i;
            for (i = 0; i < clientList.length; i++) {
                var client = clientList[i];
                var url = client && client.url ? client.url : '';
                if (url.indexOf('/admin/') !== -1 || url.indexOf('/admin?') !== -1) {
                    admin.push(client);
                }
            }
            var chosen = null;
            for (i = 0; i < admin.length; i++) {
                if (admin[i].focused === true) {
                    chosen = admin[i];
                    break;
                }
            }
            if (!chosen && admin.length) {
                chosen = admin[0];
            }
            if (chosen && 'focus' in chosen) {
                return chosen.focus().then(function (focused) {
                    var page = focused || chosen;
                    if (page && typeof page.postMessage === 'function') {
                        page.postMessage({ type: 'lc-open-url', url: target });
                    }
                    return page;
                });
            }
            if (self.clients.openWindow) {
                return self.clients.openWindow(target);
            }
        })
    );
});
