<?php
/** Split from pageviews.php part 2 */
function lc_presence_ts_ms_sql(string $column = 'presence_ts'): string
{
    return '(CASE'
        . ' WHEN COALESCE(' . $column . ', 0) >= 100000000000000 THEN COALESCE(' . $column . ', 0) DIV 1000'
        . ' WHEN COALESCE(' . $column . ', 0) >= 100000000000 THEN COALESCE(' . $column . ', 0)'
        . ' WHEN COALESCE(' . $column . ', 0) >= 1000000000 THEN COALESCE(' . $column . ', 0) * 1000'
        . ' ELSE COALESCE(' . $column . ', 0) END)';
}

function lc_normalize_presence_ts(int $ts): int
{
    if ($ts < 1) {
        return 0;
    }
    if ($ts >= 100000000000000) {
        return intdiv($ts, 1000);
    }
    if ($ts >= 100000000000) {
        return $ts;
    }
    if ($ts >= 1000000000) {
        return $ts * 1000;
    }
    return $ts;
}

/** tab_closed / site_left (the browser said so) or socket_gone (Node inferred it). */
function lc_normalize_left_reason(string $reason): ?string
{
    $reason = strtolower(trim($reason));
    return in_array($reason, ['tab_closed', 'site_left', 'socket_gone'], true) ? $reason : null;
}

function lc_mark_visitor_left_site(int $visitorId, int $signalTs = 0, string $reason = ''): bool
{
    if ($visitorId < 1) {
        return false;
    }
    lc_ensure_visitor_presence_schema();
    $signalTs = lc_normalize_presence_ts($signalTs);
    $norm = lc_presence_ts_ms_sql('presence_ts');
    $reason = lc_normalize_left_reason($reason);
    // Before left_site_at: MySQL evaluates SET left to right. A new leave takes this
    // reason; on an existing one the browser's own close outranks Node's socket_gone.
    $reasonSql = 'left_reason = CASE
                WHEN left_site_at IS NULL OR (last_seen IS NOT NULL AND last_seen > left_site_at) THEN ?
                WHEN ? IN (\'tab_closed\', \'site_left\') THEN ?
                ELSE left_reason
            END,';
    try {
        if ($signalTs > 0) {
            $stmt = lc_db()->prepare('
                UPDATE visitors
                SET ' . $reasonSql . '
                    left_site_at = IF(
                        left_site_at IS NULL OR (last_seen IS NOT NULL AND last_seen > left_site_at),
                        UTC_TIMESTAMP(),
                        left_site_at
                    ),
                    widget_open = 0,
                    page_visible = 0,
                    presence_ts = ?
                WHERE id = ?
                  AND ' . $norm . ' <= ?
            ');
            $stmt->execute([$reason, $reason, $reason, $signalTs, $visitorId, $signalTs]);
            if ($stmt->rowCount() > 0) {
                return true;
            }
            $check = lc_db()->prepare('SELECT left_site_at, presence_ts FROM visitors WHERE id = ? LIMIT 1');
            $check->execute([$visitorId]);
            $row = $check->fetch(PDO::FETCH_ASSOC) ?: [];
            if (empty($row['left_site_at'])) {
                return false;
            }
            $stored = lc_normalize_presence_ts((int) ($row['presence_ts'] ?? 0));
            return $stored <= $signalTs;
        }
        lc_db()->prepare('
            UPDATE visitors
            SET ' . $reasonSql . '
                left_site_at = IF(
                    left_site_at IS NULL OR (last_seen IS NOT NULL AND last_seen > left_site_at),
                    UTC_TIMESTAMP(),
                    left_site_at
                ),
                widget_open = 0,
                page_visible = 0
            WHERE id = ?
        ')->execute([$reason, $reason, $reason, $visitorId]);
        return true;
    } catch (Throwable $e) {
        return false;
    }
}

function lc_client_presence_ms(array $input): int
{
    $ts = (int) ($input['client_ts'] ?? $input['presence_ts'] ?? $input['ts'] ?? 0);
    return lc_normalize_presence_ts($ts);
}

function lc_presence_now_ms(): int
{
    return (int) floor(microtime(true) * 1000);
}

function lc_note_visitor_presence_ts(int $visitorId, int $clientTs): void
{
    $clientTs = lc_normalize_presence_ts($clientTs);
    if ($visitorId < 1 || $clientTs < 1) {
        return;
    }
    $norm = lc_presence_ts_ms_sql('presence_ts');
    try {
        lc_db()->prepare('UPDATE visitors SET presence_ts = ? WHERE id = ? AND ' . $norm . ' < ?')
            ->execute([$clientTs, $visitorId, $clientTs]);
    } catch (Throwable $e) {
    }
}

/**
 * Visitors who stopped pinging never send Left (crash / killed tab / missed beacon).
 * Mark them left so Traffic + Closed·Still-on-site share the same ~2–3 min window.
 */
function lc_sweep_stale_visitor_left(int $staleSec = 180, int $limit = 100): int
{
    $staleSec = max(60, min(600, $staleSec));
    $limit = max(1, min(500, $limit));
    if (!function_exists('lc_ensure_visitor_presence_schema')) {
        return 0;
    }
    lc_ensure_visitor_presence_schema();
    try {
        $db = lc_db();
        $stmt = $db->prepare("
            SELECT id FROM visitors
            WHERE left_site_at IS NULL
              AND (
                  last_seen IS NULL
                  OR last_seen < DATE_SUB(UTC_TIMESTAMP(), INTERVAL {$staleSec} SECOND)
              )
            ORDER BY id ASC
            LIMIT {$limit}
        ");
        $stmt->execute();
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC) ?: [];
    } catch (Throwable $e) {
        return 0;
    }
    $marked = 0;
    foreach ($rows as $row) {
        $visitorId = (int) ($row['id'] ?? 0);
        if ($visitorId < 1) {
            continue;
        }
        if (!lc_mark_visitor_left_site($visitorId, 0, 'socket_gone')) {
            continue;
        }
        $marked++;
        $presence = [
            'status' => 'left',
            'label' => 'Left website',
            'widget_open' => false,
            'page_visible' => false,
            'window_focused' => false,
            'left_site' => true,
            'presence_ts' => function_exists('lc_presence_now_ms') ? lc_presence_now_ms() : (int) floor(microtime(true) * 1000),
        ];
        if (function_exists('lc_realtime_publish_visitor_presence')) {
            lc_realtime_publish_visitor_presence($visitorId, $presence, null);
        }
        if (function_exists('lc_realtime_publish_traffic_presence')) {
            lc_realtime_publish_traffic_presence($visitorId, true, 0);
        }
    }
    return $marked;
}

function lc_visitor_pulse_is_stale_after_leave(int $visitorId, int $clientTs): bool
{
    if ($visitorId < 1) {
        return false;
    }
    $clientTs = lc_normalize_presence_ts($clientTs);
    try {
        $stmt = lc_db()->prepare('SELECT left_site_at, last_seen, presence_ts FROM visitors WHERE id = ? LIMIT 1');
        $stmt->execute([$visitorId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC) ?: [];
    } catch (Throwable $e) {
        return false;
    }
    if (empty($row['left_site_at'])) {
        return false;
    }
    $leftTs = lc_presence_timestamp((string) $row['left_site_at']);
    $seenTs = lc_presence_timestamp(isset($row['last_seen']) ? (string) $row['last_seen'] : null);
    if ($seenTs !== null && $leftTs !== null && $seenTs > $leftTs) {
        return false;
    }
    $stored = lc_normalize_presence_ts((int) ($row['presence_ts'] ?? 0));
    if ($clientTs > 0 && $stored > 0 && $clientTs <= $stored) {
        return true;
    }
    if ($clientTs < 1 && $leftTs !== null && (time() - $leftTs) >= 0 && (time() - $leftTs) < 12) {
        return true;
    }
    return false;
}

function lc_visitor_signal_is_older_than_presence(int $visitorId, int $signalTs): bool
{
    if ($visitorId < 1) {
        return false;
    }
    $signalTs = lc_normalize_presence_ts($signalTs);
    if ($signalTs < 1) {
        return false;
    }
    try {
        $stmt = lc_db()->prepare('SELECT presence_ts FROM visitors WHERE id = ? LIMIT 1');
        $stmt->execute([$visitorId]);
        $stored = lc_normalize_presence_ts((int) ($stmt->fetchColumn() ?: 0));
    } catch (Throwable $e) {
        return false;
    }
    return $stored > 0 && $signalTs <= $stored;
}
