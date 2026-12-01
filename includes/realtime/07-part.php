<?php
/** Split from realtime.php part 7 */
function lc_realtime_defer(callable $fn): void
{
    static $registered = false;
    static $queue = [];
    static $draining = false;
    $queue[] = $fn;
    if ($registered) {
        return;
    }
    $registered = true;
    register_shutdown_function(static function () use (&$queue, &$draining): void {
        if (function_exists('fastcgi_finish_request')) {
            @fastcgi_finish_request();
        } elseif (function_exists('litespeed_finish_request')) {
            @litespeed_finish_request();
        } else {
            if (function_exists('session_write_close')) {
                @session_write_close();
            }
            @ob_end_flush();
            @flush();
        }
        $draining = true;
        while ($queue) {
            $cb = array_shift($queue);
            try {
                $cb();
            } catch (Throwable $e) {
                // never break the request after response
            }
        }
        $draining = false;
    });
}

function lc_realtime_publish_agent_presence(array $agent, string $status): void
{
    $channels = [];
    $brandIds = [];
    $brandId = function_exists('lc_agent_brand_id') ? lc_agent_brand_id($agent) : null;
    $accountId = function_exists('lc_agent_account_id') ? (int) lc_agent_account_id($agent) : 0;
    if ($brandId !== null && (int) $brandId > 0) {
        $brandIds[] = (int) $brandId;
        $channels[] = lc_realtime_channel_brand_inbox((int) $brandId);
    } elseif ($accountId > 0) {
        try {
            $stmt = lc_db()->prepare('SELECT id FROM brands WHERE account_id = ? AND is_active = 1');
            $stmt->execute([$accountId]);
            foreach ($stmt->fetchAll() as $row) {
                $id = (int) ($row['id'] ?? 0);
                if ($id > 0) {
                    $brandIds[] = $id;
                    $channels[] = lc_realtime_channel_brand_inbox($id);
                }
            }
        } catch (Throwable $e) {
        }
    }
    if ($channels === []) {
        return;
    }
    lc_realtime_publish_channels($channels, 'agent.presence', [
        'agent_id' => (int) ($agent['id'] ?? 0),
        'status' => $status,
    ], 120);
    // Instant widget Online/Away — no HTTP settings poll
    if (function_exists('lc_realtime_publish_team_presence')) {
        try {
            lc_realtime_publish_team_presence($brandIds, $accountId > 0 ? $accountId : null);
        } catch (Throwable $e) {
        }
    }
}

function lc_realtime_publish_team_presence(array $brandIds, ?int $accountId = null): void
{
    $brandIds = array_values(array_unique(array_filter(array_map('intval', $brandIds))));
    if ($brandIds === []) {
        return;
    }
    foreach ($brandIds as $bid) {
        if ($bid < 1) {
            continue;
        }
        $count = function_exists('lc_get_online_agents_count')
            ? lc_get_online_agents_count($bid, $accountId)
            : 0;
        lc_realtime_publish_channels(
            [lc_realtime_channel_brand_presence($bid)],
            'team.presence',
            [
                'brand_id' => $bid,
                'agents_online' => (int) $count,
            ],
            120
        );
    }
}

function lc_realtime_publish_traffic(int $brandId, string $presence, array $extra = []): void
{
    if ($brandId < 1) {
        return;
    }
    lc_realtime_publish(lc_realtime_channel_brand_inbox($brandId), 'traffic.changed', array_merge([
        'brand_id' => $brandId,
        'presence' => $presence,
    ], $extra));
    if (empty($extra['notify']) && empty($extra['is_incoming'])) {
        return;
    }
    if (!function_exists('lc_realtime_defer')) {
        return;
    }
    lc_realtime_defer(static function () use ($brandId, $presence, $extra): void {
        try {
            if (!function_exists('lc_web_push_on_traffic')) {
                $file = __DIR__ . '/../web-push.php';
                if (is_file($file)) {
                    require_once $file;
                }
            }
            if (function_exists('lc_web_push_on_traffic')) {
                lc_web_push_on_traffic($brandId, $presence, $extra);
            }
        } catch (Throwable $e) {
        }
    });
}

/**
 * Visitor left / came back without a page view (socket gone, socket back) → Traffic row now.
 * Brand: the chat's brand when known, else the visitor's latest page view.
 */
function lc_realtime_publish_traffic_presence(int $visitorId, bool $left, int $brandId = 0): void
{
    if ($visitorId < 1) {
        return;
    }
    try {
        $db = lc_db();
        if ($brandId < 1) {
            $b = $db->prepare('SELECT brand_id FROM visitor_page_views WHERE visitor_id = ? ORDER BY id DESC LIMIT 1');
            $b->execute([$visitorId]);
            $brandId = (int) ($b->fetchColumn() ?: 0);
        }
        if ($brandId < 1) {
            return;
        }
        $u = $db->prepare('SELECT visitor_uid FROM visitors WHERE id = ? LIMIT 1');
        $u->execute([$visitorId]);
        $clock = function_exists('lc_traffic_visit_clock') ? lc_traffic_visit_clock($visitorId) : [];
        lc_realtime_publish_traffic($brandId, $left ? 'left' : 'browsing', $clock + [
            'visitor_id' => $visitorId,
            'visitor_uid' => trim((string) ($u->fetchColumn() ?: '')),
        ]);
    } catch (Throwable $e) {
    }
}

/**
 * Chat closed → Traffic row leaves "Chatting" now, not on the page's next reconcile.
 * Skipped while the visitor still has another open chat on this brand.
 */
function lc_realtime_publish_traffic_chat_ended(int $conversationId, string $closedBy = ''): void
{
    if ($conversationId < 1) {
        return;
    }
    try {
        $db = lc_db();
        $stmt = $db->prepare('
            SELECT c.brand_id, c.visitor_id, v.visitor_uid, v.left_site_at,
                   TIMESTAMPDIFF(SECOND, v.last_seen, UTC_TIMESTAMP()) AS since_seen
            FROM conversations c
            LEFT JOIN visitors v ON v.id = c.visitor_id
            WHERE c.id = ?
            LIMIT 1
        ');
        $stmt->execute([$conversationId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        if (!$row) {
            return;
        }
        $brandId = (int) ($row['brand_id'] ?? 0);
        $visitorId = (int) ($row['visitor_id'] ?? 0);
        if ($brandId < 1 || $visitorId < 1) {
            return;
        }
        $open = $db->prepare("
            SELECT 1 FROM conversations
            WHERE visitor_id = ? AND brand_id = ? AND status IN ('waiting', 'active')
            LIMIT 1
        ");
        $open->execute([$visitorId, $brandId]);
        if ($open->fetchColumn()) {
            return;
        }
        // Same online window as api/agent-traffic.php.
        $gone = !empty($row['left_site_at']) || (int) ($row['since_seen'] ?? 999999) > 120;
        $clock = function_exists('lc_traffic_visit_clock') ? lc_traffic_visit_clock($visitorId) : [];
        lc_realtime_publish_traffic($brandId, $gone ? 'left' : 'browsing', $clock + [
            'visitor_id' => $visitorId,
            'visitor_uid' => trim((string) ($row['visitor_uid'] ?? '')),
            'chat_ended' => true,
            'ended_conversation_id' => $conversationId,
            'closed_by' => $closedBy,
        ]);
    } catch (Throwable $e) {
    }
}

function lc_realtime_publish_incoming_chat(int $conversationId, array $extra = []): void
{
    if ($conversationId < 1) {
        return;
    }
    $conv = lc_get_conversation($conversationId);
    if (is_array($conv) && function_exists('lc_enrich_returning_visitor_flags')) {
        $conv = lc_enrich_returning_visitor_flags($conv);
    }
    $status = is_array($conv) ? (string) ($conv['status'] ?? '') : '';
    $allowActive = !empty($extra['allow_active']);
    if (!$conv || ($status !== 'waiting' && !($allowActive && $status === 'active'))) {
        return;
    }
    $brandId = (int) ($conv['brand_id'] ?? 0);
    if ($brandId < 1) {
        return;
    }
    $visitorId = (int) ($conv['visitor_id'] ?? 0);
    $visitorUid = '';
    $visitorName = 'Visitor';
    $pagePath = '';
    if ($visitorId > 0) {
        try {
            $vStmt = lc_db()->prepare('SELECT visitor_uid, name, page_url FROM visitors WHERE id = ? LIMIT 1');
            $vStmt->execute([$visitorId]);
            $vRow = $vStmt->fetch() ?: [];
            $visitorUid = trim((string) ($vRow['visitor_uid'] ?? ''));
            $name = trim((string) ($vRow['name'] ?? ''));
            if ($name !== '') {
                $visitorName = $name;
            }
            $pageUrl = trim((string) ($vRow['page_url'] ?? ''));
            if ($pageUrl !== '') {
                $parsed = parse_url($pageUrl);
                if (is_array($parsed) && !empty($parsed['path'])) {
                    $pagePath = (string) $parsed['path'];
                    if (!empty($parsed['query'])) {
                        $pagePath .= '?' . $parsed['query'];
                    }
                } else {
                    $pagePath = $pageUrl;
                }
            }
        } catch (Throwable $e) {
        }
    }
    $clock = function_exists('lc_traffic_visit_clock') ? lc_traffic_visit_clock($visitorId) : [];
    lc_realtime_publish_traffic($brandId, $status === 'active' ? 'chatting' : 'queued', array_merge($clock, [
        'visitor_id' => $visitorId,
        'visitor_uid' => $visitorUid,
        'conversation_id' => $conversationId,
        'name' => $visitorName,
        'page_path' => $pagePath,
        'status' => $status === 'active' ? 'active' : 'waiting',
        'notify' => true,
        'is_incoming' => true,
        'returning' => !empty($conv['is_returning']),
        'continued' => !empty($extra['continued']),
        'queued' => ((int) ($conv['agent_id'] ?? 0)) < 1,
    ], $extra));
}
