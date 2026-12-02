/**
 * admin-chat/inbox/filter.js — Single source of truth for tab membership.
 *
 * All: live work stays listed even after Left site —
 *      waiting (on-site only) / active (mine / supervised / admin) /
 *      closed-still-browsing. Closed+left never listed.
 * My chats (active): mine only (LEFT SITE still listed — chat is not closed).
 * Unassigned (waiting): status waiting only — the "N incoming" badge counts the same.
 *
 * Live browsing rows are never purged from memory on presence flicker.
 */
    function inboxStatusIsLive(status) {
        status = String(status || '');
        return status === 'waiting' || status === 'active';
    }

    function conversationAssignedToMe(c) {
        if (!c) return false;
        return String(c.status || '') === 'active'
            && (parseInt(c.agent_id, 10) || 0) === myAgentId;
    }

    function conversationIsUnassigned(c) {
        if (!c) return false;
        return String(c.status || '') === 'waiting';
    }

    /** Another agent's (or an orphaned) active chat: admins always, agents only after Supervise. */
    function otherActiveVisibleOnAll(c) {
        if (isAdmin) return true;
        var assignedId = parseInt(c.agent_id, 10) || 0;
        return assignedId > 0 && !!c.is_supervising;
    }

    /** True while visitor is Active / Minimized / Tab. Closed + unknown presence ≠ browsing. */
    function inboxVisitorStillBrowsing(c) {
        if (!c) return false;
        var id = parseInt(c.id, 10) || 0;
        if (selectedId && id === (parseInt(selectedId, 10) || 0) && lastPresenceStatusKey) {
            return lastPresenceStatusKey === 'active'
                || lastPresenceStatusKey === 'minimized'
                || lastPresenceStatusKey === 'away';
        }
        var presence = normalizeVisitorPresence(c.visitor_presence);
        // Live rows keep their seat during the presence gate; closed ghosts must not.
        if (!presence) return String(c.status || '') !== 'closed';
        return !presenceMeansLeft(presence);
    }

    /**
     * Closed row still belongs under "Closed · Still on site". The open thread uses
     * the header badge status (same truth as the Open bar); others use the row,
     * which WS presence patches in place.
     */
    function closedRowStillBrowsing(c) {
        if (!c || String(c.status || '') !== 'closed') return false;
        return inboxVisitorStillBrowsing(c);
    }

    function conversationMatchesTab(c, tab) {
        if (!c) return false;
        var status = String(c.status || '');

        if (tab === 'active') {
            return conversationAssignedToMe(c);
        }
        if (tab === 'waiting') {
            return conversationIsUnassigned(c);
        }
        if (tab === 'all') {
            // Active work stays on All even after LEFT SITE (chat is still open).
            if (status === 'active') {
                return conversationAssignedToMe(c) || otherActiveVisibleOnAll(c);
            }
            // Waiting + closed: only while visitor is still on site.
            if (!inboxVisitorStillBrowsing(c)) return false;
            if (status === 'waiting') return true;
            if (status !== 'closed') return true;
            return closedRowStillBrowsing(c);
        }
        return true;
    }

    /**
     * Whether a row may be deleted from lastConversations.
     * Selected thread and browsing live All-tab rows are never purged here.
     */
    function inboxRowMayPurge(c, tab) {
        if (!c) return true;
        var id = parseInt(c.id, 10) || 0;
        if (selectedId && id === selectedId) return false;
        tab = tab || currentTab;
        // All: active chats never purge on Left; waiting/closed left-site may leave.
        if (tab === 'all') {
            if (String(c.status || '') === 'active') return false;
            if (!inboxVisitorStillBrowsing(c)) return true;
            if (inboxStatusIsLive(c.status)) return false;
        }
        // My chats: never delete a still-active row from memory on presence/message
        // flicker — paint can hide it, HTTP/WS can restore assignee, but purge made
        // chats vanish until the next full inbox load.
        if (tab === 'active' && String(c.status || '') === 'active') {
            return false;
        }
        // Unassigned: once claimed (active + assignee), purge so peers stop seeing it.
        if (tab === 'waiting' && String(c.status || '') === 'active'
            && (parseInt(c.agent_id, 10) || 0) > 0) {
            return true;
        }
        if (inboxSearch) return false;
        return !conversationMatchesTab(c, tab);
    }

    function digitsOnly(s) {
        return String(s || '').replace(/\D+/g, '');
    }

    function filterConversations(list) {
        // Search may keep the open thread listed.
        // Unassigned and My chats list strictly their own rows; the open pane stays open.
        var keepSelected = !!inboxSearch;
        list = (list || []).filter(function (c) {
            if (!c) return false;
            var id = parseInt(c.id, 10) || 0;
            if (keepSelected && selectedId && id === selectedId) {
                return true;
            }
            if (!inboxSearch && !conversationMatchesTab(c, currentTab)) {
                return false;
            }
            if (c.ip_blocked) return false;
            return true;
        });
        if (!inboxSearch) {
            return list;
        }
        var q = inboxSearch.toLowerCase();
        var qDigits = digitsOnly(inboxSearch);
        return list.filter(function (c) {
            var hay = [
                c.visitor_name || '',
                c.visitor_email || '',
                c.visitor_phone || '',
                c.visitor_ip || '',
                c.last_message || '',
                c.brand_name || '',
                c.agent_name || '',
                c.reference || '',
                String(c.id || '')
            ].join(' ').toLowerCase();
            if (hay.indexOf(q) !== -1) {
                return true;
            }
            if (qDigits.length >= 3) {
                var phoneDigits = digitsOnly(c.visitor_phone || '');
                if (phoneDigits && phoneDigits.indexOf(qDigits) !== -1) {
                    return true;
                }
            }
            return false;
        });
    }
