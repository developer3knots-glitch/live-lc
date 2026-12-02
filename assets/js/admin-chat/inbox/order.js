/**
 * admin-chat/inbox/order.js — Start-time order + safe collapse.
 *
 * Identity: every row keys by visitor_uid/visitor_id (never IP/email) so
 * two office visitors never wipe each other. Closed rows may collapse
 * into the same visitor's live row.
 *
 * Display order: newest started_at first (All / My chats / Unassigned).
 * Messages never change started_at, so they do not reshuffle the list.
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
     * Newest chat start first. Same sort on every refresh so a brand-new
     * conversation always lands above older ones (All + My chats).
     */
    function applyStableInboxOrder(list) {
        var out = (list || []).filter(function (row) { return !!row; });
        out.sort(function (a, b) {
            var d = inboxCreatedStamp(b) - inboxCreatedStamp(a);
            if (d !== 0) return d;
            return (parseInt(b.id, 10) || 0) - (parseInt(a.id, 10) || 0);
        });
        inboxStableIds = out.map(function (row) {
            return parseInt(row.id, 10) || 0;
        }).filter(function (id) { return id > 0; });
        return out;
    }

    /** Force a chat to the top (missing started_at / just assigned). */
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
        // Ensure sort puts it first even if started_at was missing on the wire.
        if (!row.started_at && !row.created_at) {
            row = Object.assign({}, row, { started_at: serverNowIso() });
        }
        lastConversations = applyStableInboxOrder([row].concat(rest));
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
