/**
 * admin-chat/19-inbox-paint.js — Inbox HTML paint
 */
    function conversationItemSignature(c) {
        // Presence stays off this key — applyVisitorPresenceToInbox patches badges in place.
        // Including it caused replaceWith blink on every Active/Tab/Minimized hop.
        return [
            c.id,
            c.status || '',
            c.unread || 0,
            (c.last_message || '').slice(0, 160),
            c.visitor_name || '',
            c.agent_name || '',
            c.agent_id || 0,
            c.reference || '',
            c.brand_name || '',
            c.visitor_email || '',
            c.visitor_phone || '',
            isReturningVisitor(c) ? '1' : '0',
            isTransferredToMe(c) ? '1' : '0',
            c.ip_blocked ? '1' : '0',
            c.is_supervising ? '1' : '0',
            // Normalized so ISO vs MySQL strings don't thrash the list
            activityStamp(c.last_message_at),
            // Closed rows move between "Still on site" and "Left website" — only that flip repaints.
            c.status === 'closed' ? (closedRowStillBrowsing(c) ? 'b' : 'l') : ''
        ].join('\u001f');
    }

    function inboxListPaintKey(conversations) {
        return (conversations || []).map(function (c) {
            return conversationItemSignature(c);
        }).join('|');
    }

    function inboxOrderKey(conversations) {
        var unassigned = [];
        var mine = [];
        var supervised = [];
        var other = [];
        var closed = [];
        conversations.forEach(function (c) {
            var assignedId = parseInt(c.agent_id || 0, 10);
            var cid = parseInt(c.id, 10) || 0;
            var status = String(c.status || '');
            var isMine = status === 'active' && assignedId === myAgentId;
            // Only true Supervise flag — selecting a row must not reshuffle sections (blink).
            var isSupervised = status === 'active' && assignedId > 0 && assignedId !== myAgentId
                && !!c.is_supervising;
            if (status === 'waiting') {
                unassigned.push(c.id);
            } else if (status === 'closed') {
                closed.push(c.id + (closedRowStillBrowsing(c) ? '' : 'L'));
            } else if (status === 'active' && inboxRowVisitorLeft(c)) {
                closed.push(c.id + 'L');
            } else if (isMine) {
                mine.push(c.id);
            } else if (isSupervised) {
                supervised.push(c.id);
            } else {
                other.push(c.id);
            }
        });
        if (currentTab === 'waiting') {
            return 'w:' + unassigned.join(',');
        }
        if (currentTab === 'active') {
            return 'a:' + mine.join(',');
        }
        return 'w:' + unassigned.join(',') + '|s:' + supervised.join(',') + '|a:' + mine.join(',') + '|o:' + other.join(',') + '|c:' + closed.join(',');
    }

    /** All-tab Active buckets are for live visitors only — Left Site belongs under Left website. */
    function inboxRowVisitorLeft(c) {
        if (!c) return false;
        var id = parseInt(c.id, 10) || 0;
        if (selectedId && id === (parseInt(selectedId, 10) || 0) && lastPresenceStatusKey) {
            return lastPresenceStatusKey === 'left';
        }
        var presence = normalizeVisitorPresence(c.visitor_presence);
        return !!(presence && presenceMeansLeft(presence));
    }

    function buildInboxHtml(conversations) {
        var unassigned = [];
        var mine = [];
        var supervised = [];
        var other = [];
        var closed = [];
        var closedLeft = [];
        conversations.forEach(function (c) {
            var assignedId = parseInt(c.agent_id || 0, 10);
            var status = String(c.status || '');
            var isMine = status === 'active' && assignedId === myAgentId;
            var isSupervised = status === 'active' && assignedId > 0 && assignedId !== myAgentId
                && !!c.is_supervising;
            if (status === 'waiting') {
                unassigned.push(c);
            } else if (status === 'closed') {
                // Search lists every closed match together; All splits browsing vs left.
                if (inboxSearch || closedRowStillBrowsing(c)) closed.push(c);
                else closedLeft.push(c);
            } else if (status === 'active' && inboxRowVisitorLeft(c)) {
                // Still assigned/open in DB, but visitor left — never keep under Active.
                closedLeft.push(c);
            } else if (isMine) {
                mine.push(c);
            } else if (isSupervised) {
                supervised.push(c);
            } else if (status === 'active') {
                other.push(c);
            } else {
                other.push(c);
            }
        });

        function section(label, items, meta) {
            if (!items.length) {
                return '';
            }
            var html = '<div class="lc-inbox-group">';
            html += '<div class="lc-inbox-group-head"><span class="lc-inbox-group-label"><i class="ti ti-chevron-down"></i> '
                + esc(label) + ' (' + items.length + ')</span>';
            if (meta) {
                html += '<span class="lc-inbox-group-meta">' + esc(meta) + '</span>';
            }
            html += '</div>';
            items.forEach(function (c) {
                html += renderConversationItem(c);
            });
            html += '</div>';
            return html;
        }

        var html = '';
        if (currentTab === 'waiting') {
            html = section('Unassigned', unassigned, 'Incoming');
        } else if (currentTab === 'active') {
            html = section('My chats', mine, 'Active');
        } else {
            // 'all' tab or search fallback
            html += section('Unassigned', unassigned, 'Incoming');
            if (supervised.length) {
                html += section('Supervising', supervised, 'Live');
            }
            html += section('My chats', mine, 'Active');
            if (other.length) {
                html += section('Active', other, 'Other agents');
            }
            if (closed.length && (inboxSearch || currentTab === 'all')) {
                html += section('Closed', closed, inboxSearch ? '' : 'Still on site');
            }
            // Closed+left, or still-active but visitor left site (and the open thread).
            if (closedLeft.length && currentTab === 'all') {
                html += section('Left website', closedLeft, 'Not browsing');
            }
        }
        if (!html) {
            conversations.forEach(function (c) {
                if (!inboxSearch && String(c.status || '') === 'closed' && currentTab !== 'all') {
                    return;
                }
                html += renderConversationItem(c);
            });
        }
        return html;
    }
