<?php
/** Split from pageviews.php part 1 */
function lc_page_views_table_exists(): bool
{
    try {
        lc_db()->query('SELECT 1 FROM visitor_page_views LIMIT 1');
        return true;
    } catch (Throwable $e) {
        return false;
    }
}

function lc_ensure_page_views_schema(): void
{
    if (lc_page_views_table_exists()) {
        lc_ensure_visitor_presence_schema();
        return;
    }
    lc_db()->exec(file_get_contents(__DIR__ . '/../install/upgrade_page_views.sql'));
    lc_ensure_visitor_presence_schema();
}

function lc_ensure_visitor_presence_schema(): void
{
    static $done = false;
    if ($done) {
        return;
    }
    $done = true;
    try {
        $cols = lc_db()->query('SHOW COLUMNS FROM visitors')->fetchAll(PDO::FETCH_COLUMN);
        if (!in_array('left_site_at', $cols, true)) {
            lc_db()->exec('ALTER TABLE visitors ADD COLUMN left_site_at DATETIME NULL DEFAULT NULL AFTER last_seen');
        }
        if (!in_array('left_reason', $cols, true)) {
            lc_db()->exec('ALTER TABLE visitors ADD COLUMN left_reason VARCHAR(20) NULL DEFAULT NULL AFTER left_site_at');
        }
        if (!in_array('widget_open', $cols, true)) {
            lc_db()->exec('ALTER TABLE visitors ADD COLUMN widget_open TINYINT(1) NOT NULL DEFAULT 0 AFTER left_site_at');
        }
        if (!in_array('page_visible', $cols, true)) {
            lc_db()->exec('ALTER TABLE visitors ADD COLUMN page_visible TINYINT(1) NOT NULL DEFAULT 1 AFTER widget_open');
        }
        if (!in_array('presence_ts', $cols, true)) {
            lc_db()->exec('ALTER TABLE visitors ADD COLUMN presence_ts BIGINT NOT NULL DEFAULT 0 AFTER page_visible');
        }
        if (!in_array('window_focused', $cols, true)) {
            lc_db()->exec('ALTER TABLE visitors ADD COLUMN window_focused TINYINT(1) NOT NULL DEFAULT 1 AFTER presence_ts');
        }
        if (!in_array('visit_started_at', $cols, true)) {
            lc_db()->exec('ALTER TABLE visitors ADD COLUMN visit_started_at DATETIME NULL DEFAULT NULL AFTER created_at');
        }
        if (!in_array('return_known', $cols, true)) {
            lc_db()->exec('ALTER TABLE visitors ADD COLUMN return_known TINYINT(1) NOT NULL DEFAULT 0');
        }
        $seenIdx = lc_db()->query("SHOW INDEX FROM visitors WHERE Key_name = 'idx_visitors_last_seen'")->fetch();
        if (!$seenIdx) {
            lc_db()->exec('ALTER TABLE visitors ADD INDEX idx_visitors_last_seen (last_seen)');
        }
    } catch (Throwable $e) {
    }
}

function lc_mark_visitor_return_known(int $visitorId): void
{
    if ($visitorId < 1) {
        return;
    }
    lc_ensure_visitor_presence_schema();
    try {
        lc_db()->prepare('UPDATE visitors SET return_known = 1 WHERE id = ? AND return_known = 0')
            ->execute([$visitorId]);
    } catch (Throwable $e) {
    }
}

function lc_traffic_visitor_is_returning(array $row): bool
{
    if (!empty($row['return_known'])) {
        return true;
    }
    $createdRaw = trim((string) ($row['visitor_created_at'] ?? ''));
    $startedRaw = trim((string) ($row['visit_started_at'] ?? ''));
    $createdTs = $createdRaw !== '' ? strtotime($createdRaw . ' UTC') : false;
    $startedTs = $startedRaw !== '' ? strtotime($startedRaw . ' UTC') : false;
    if ($createdTs !== false && $startedTs !== false && ($startedTs - $createdTs) >= 30) {
        return true;
    }

    return $createdTs !== false && (time() - $createdTs) > 180;
}

function lc_visitor_return_known(int $visitorId): bool
{
    if ($visitorId < 1) {
        return false;
    }
    lc_ensure_visitor_presence_schema();
    try {
        $stmt = lc_db()->prepare('SELECT return_known FROM visitors WHERE id = ? LIMIT 1');
        $stmt->execute([$visitorId]);
        return (int) $stmt->fetchColumn() === 1;
    } catch (Throwable $e) {
        return false;
    }
}

function lc_mark_visitor_visit_started(int $visitorId): void
{
    if ($visitorId < 1) {
        return;
    }
    lc_ensure_visitor_presence_schema();
    $before = lc_visit_history_snapshot($visitorId);
    try {
        lc_db()->prepare('UPDATE visitors SET visit_started_at = UTC_TIMESTAMP() WHERE id = ?')
            ->execute([$visitorId]);
    } catch (Throwable $e) {
    }
    lc_visit_history_archive($visitorId, $before);
}

/**
 * Visit clock for live Traffic pushes — same rule as api/agent-traffic.php:
 * seconds since visit_started_at, stopped at left_site_at once the visitor left.
 *
 * @return array{time_on_pages_seconds: int, visitor_left: bool, visit_key?: string}
 */
function lc_traffic_visit_clock(int $visitorId): array
{
    $out = ['time_on_pages_seconds' => 0, 'visitor_left' => false];
    if ($visitorId < 1) {
        return $out;
    }
    try {
        $stmt = lc_db()->prepare('SELECT visit_started_at, left_site_at FROM visitors WHERE id = ? LIMIT 1');
        $stmt->execute([$visitorId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC) ?: [];
    } catch (Throwable $e) {
        return $out;
    }
    $startedRaw = trim((string) ($row['visit_started_at'] ?? ''));
    $leftRaw = trim((string) ($row['left_site_at'] ?? ''));
    $startTs = $startedRaw !== '' ? strtotime($startedRaw . ' UTC') : false;
    $endTs = $leftRaw !== '' ? strtotime($leftRaw . ' UTC') : time();
    if ($startTs !== false && $endTs !== false) {
        $out['time_on_pages_seconds'] = max(0, $endTs - $startTs);
    }
    $out['visitor_left'] = $leftRaw !== '';
    $out['visit_key'] = lc_traffic_visit_key($visitorId, $startedRaw);
    return $out;
}

function lc_mark_visitor_on_site(int $visitorId): void
{
    if ($visitorId < 1) {
        return;
    }
    lc_ensure_visitor_presence_schema();
    $before = lc_visit_history_snapshot($visitorId);
    try {
        // Back after the browser said the tab closed / went to another site:
        // a new visit once 15 s have passed (a reload the widget could not
        // detect, e.g. Safari's toolbar button, comes back faster than that).
        // Left inferred by Node (socket gone — phone switched apps, network
        // blip): same visit if back within a minute.
        // No leave at all (phone killed the tab, crash): a new visit only after
        // 30 minutes of silence — the same idle rule as includes/visits.php.
        // last_seen stays fresh from Node's 60 s alive report while connected.
        lc_db()->prepare('
            UPDATE visitors
            SET visit_started_at = IF(
                    visit_started_at IS NULL
                    OR (
                        left_site_at IS NOT NULL
                        AND left_site_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 60 SECOND)
                    )
                    OR (
                        left_site_at IS NOT NULL
                        AND left_reason IN (\'tab_closed\', \'site_left\')
                        AND left_site_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 15 SECOND)
                    )
                    OR (
                        last_seen IS NOT NULL
                        AND last_seen < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1800 SECOND)
                    ),
                    UTC_TIMESTAMP(),
                    visit_started_at
                ),
                left_site_at = NULL,
                left_reason = NULL,
                last_seen = UTC_TIMESTAMP()
            WHERE id = ?
        ')->execute([$visitorId]);
    } catch (Throwable $e) {
    }
    lc_visit_history_archive($visitorId, $before);
}
