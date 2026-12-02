/**
 * admin-chat/inbox/filter.js — Single source of truth for tab membership.
 *
 * All: waiting + active (Left Site rows paint under "Left website", not Active)
 *      + closed only while the visitor is still on the site.
 * My chats (active): mine only.
 * Unassigned (waiting): status waiting only — the "N incoming" badge counts the same.
 *
 * Live rows are never purged from memory on presence flicker.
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

    /**
     * Closed row still belongs under "Closed · Still on site". The open thread uses
     * the header badge status (same truth as the Open bar); others use the row,
     * which WS presence patches in place.
     */
    function closedRowStillBrowsing(c) {
        if (!c || String(c.status || '') !== 'closed') return false;
        var id = parseInt(c.id, 10) || 0;
        if (selectedId && id === (parseInt(selectedId, 10) || 0)) {
            var key = selectedVisitorPresenceKey(c);
            return key === 'active' || key === 'minimized' || key === 'away';
        }
        return visitorIsBrowsing(c);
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
            if (status === 'waiting') return true;
            if (status === 'active') {
                return conversationAssignedToMe(c) || otherActiveVisibleOnAll(c);
            }
            if (status !== 'closed') return true;
            return closedRowStillBrowsing(c);
        }
        return true;
    }

    /**
     * Whether a row may be deleted from lastConversations.
     * Selected thread and live All-tab rows are never purged here.
     */
    function inboxRowMayPurge(c, tab) {
        if (!c) return true;
        var id = parseInt(c.id, 10) || 0;
        if (selectedId && id === selectedId) return false;
        if (tab === 'all' && inboxStatusIsLive(c.status)) return false;
        // My chats: never delete a still-active row from memory on presence/message
        // flicker — paint can hide it, HTTP/WS can restore assignee, but purge made
        // chats vanish until the next full inbox load.
        if ((tab || currentTab) === 'active' && String(c.status || '') === 'active') {
            return false;
        }
        // Unassigned: once claimed (active + assignee), purge so peers stop seeing it.
        if ((tab || currentTab) === 'waiting' && String(c.status || '') === 'active'
            && (parseInt(c.agent_id, 10) || 0) > 0) {
            return true;
        }
        if (inboxSearch) return false;
        return !conversationMatchesTab(c, tab || currentTab);
    }

    function digitsOnly(s) {
        return String(s || '').replace(/\D+/g, '');
    }

    function filterConversations(list) {
        // All / search keep the open thread listed so close/left never blanks it there.
        // Unassigned and My chats list strictly their own rows; the open pane stays open.
        var keepSelected = currentTab === 'all' || !!inboxSearch;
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
