/**
 * admin-chat/inbox/order.js — Stable create-order + safe collapse.
 *
 * Identity: every row keys by visitor_uid/visitor_id (never IP/email) so
 * two office visitors never wipe each other. Closed rows may collapse
 * into the same visitor's live row.
 *
 * Display order: brand-new chats always prepend (top of All / My chats).
 * Existing rows keep their seat; message activity never reorders them.
 */
    function inboxRowIsLive(row) {
        var status = String((row && row.status) || '');
        return status === 'waiting' || status === 'active';
    }

    function inboxIdentityKeys(row) {
        var keys = [];
        var uid = String((row && row.visitor_uid) || '').trim();
        var vid = parseInt((row && row.visitor_id) || 0, 10) || 0;
        var id = parseInt((row && row.id) || 0, 10) || 0;

        // Never IP/email-merge: shared office IPs hid other actives and other visitors'
        // still-on-site closed chats. A closed row only folds into the same visitor.
        if (uid) keys.push('uid:' + uid);
        if (vid > 0) keys.push('vid:' + vid);
        if (!keys.length) keys.push('id:' + id);
        return keys;
    }

    function inboxIdentityKey(row) {
        return inboxIdentityKeys(row)[0];
    }

    function inboxRowRank(row) {
        var status = String((row && row.status) || '');
        // Prefer live over closed when collapsing duplicates — NOT display order.
        var statusRank = status === 'waiting' ? 0 : (status === 'active' ? 1 : 2);
        var id = parseInt((row && row.id) || 0, 10) || 0;
        return [statusRank, -id];
    }

    function rankBetter(a, b) {
        var ra = inboxRowRank(a);
        var rb = inboxRowRank(b);
        for (var i = 0; i < ra.length; i++) {
            if (ra[i] < rb[i]) return true;
            if (ra[i] > rb[i]) return false;
        }
        return false;
    }

    function inboxCreatedStamp(row) {
        var raw = String((row && (row.started_at || row.created_at)) || '');
        var t = Date.parse(raw);
        if (!isNaN(t)) return t;
        return parseInt((row && row.id) || 0, 10) || 0;
    }

    /**
     * Keep chats glued in place. Existing ids stay where they were;
     * only brand-new chats are prepended (newest started first among newcomers).
     * Message activity never reorders.
     */
    function applyStableInboxOrder(list) {
        list = list || [];
        var byId = {};
        list.forEach(function (row) {
            if (!row) return;
            var id = parseInt(row.id, 10) || 0;
            if (id > 0) byId[id] = row;
        });
        var out = [];
        var seen = {};
        (inboxStableIds || []).forEach(function (id) {
            id = parseInt(id, 10) || 0;
            if (id > 0 && byId[id] && !seen[id]) {
                out.push(byId[id]);
                seen[id] = true;
            }
        });
        var newcomers = [];
        list.forEach(function (row) {
            if (!row) return;
            var id = parseInt(row.id, 10) || 0;
            if (id > 0 && !seen[id]) {
                newcomers.push(row);
                seen[id] = true;
            }
        });
        // Newest started chat first — top of All / My chats / Unassigned.
        newcomers.sort(function (a, b) {
            return inboxCreatedStamp(b) - inboxCreatedStamp(a);
        });
        out = newcomers.concat(out);
        inboxStableIds = out.map(function (row) {
            return parseInt(row.id, 10) || 0;
        }).filter(function (id) { return id > 0; });
        return out;
    }

    /** Force a chat to the top (new start / just assigned to me). */
    function promoteInboxConversationToTop(conversationId) {
        var id = parseInt(conversationId, 10) || 0;
        if (!id || !lastConversations || !lastConversations.length) return false;
        var row = null;
        var rest = [];
        lastConversations.forEach(function (r) {
            if (!r) return;
            if ((parseInt(r.id, 10) || 0) === id) row = r;
            else rest.push(r);
        });
        if (!row) return false;
        lastConversations = [row].concat(rest);
        inboxStableIds = lastConversations.map(function (r) {
            return parseInt(r.id, 10) || 0;
        }).filter(function (x) { return x > 0; });
        return true;
    }

    function collapseInboxConversations(list) {
        list = list || [];
        var parent = [];
        var i;
        for (i = 0; i < list.length; i++) {
            parent[i] = i;
        }
        function find(x) {
            return parent[x] === x ? x : (parent[x] = find(parent[x]));
        }
        function union(a, b) {
            a = find(a);
            b = find(b);
            if (a === b) return;
            // Never merge two live chats — both must stay in All.
            if (inboxRowIsLive(list[a]) && inboxRowIsLive(list[b])) {
                return;
            }
            parent[b] = a;
        }
        var keyMap = {};
        list.forEach(function (row, idx) {
            if (!row) return;
            inboxIdentityKeys(row).forEach(function (key) {
                if (keyMap[key] !== undefined) {
                    union(keyMap[key], idx);
                } else {
                    keyMap[key] = idx;
                }
            });
        });
        var best = {};
        list.forEach(function (row, idx) {
            if (!row) return;
            var g = find(idx);
            if (!best[g] || rankBetter(row, best[g])) {
                best[g] = row;
            }
        });
        var collapsed = Object.keys(best).map(function (k) { return best[k]; });
        return applyStableInboxOrder(collapsed);
    }
