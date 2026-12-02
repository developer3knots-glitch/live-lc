<?php
/**
 * Finished visits. The visitors row only holds the current visit, so when a
 * visitor starts a new one the previous visit is copied here first. Traffic's
 * Left tab lists these as their own rows: every visit is a row, never a resume.
 */
function lc_ensure_visit_history_schema(): void
{
    static $done = false;
    if ($done) {
        return;
    }
    $done = true;
    try {
        lc_db()->exec("CREATE TABLE IF NOT EXISTS visitor_visit_history (
            id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
            visitor_id INT UNSIGNED NOT NULL,
            brand_id INT UNSIGNED NOT NULL DEFAULT 0,
            started_at DATETIME NOT NULL,
            ended_at DATETIME NOT NULL,
            page_url VARCHAR(500) NULL,
            UNIQUE KEY uniq_visit_history_visit (visitor_id, started_at),
            KEY idx_visit_history_brand_ended (brand_id, ended_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
    } catch (Throwable $e) {
    }
}

/** Current visit fields, read before anything may restart the visit. */
function lc_visit_history_snapshot(int $visitorId): array
{
    if ($visitorId < 1) {
        return [];
    }
    try {
        $stmt = lc_db()->prepare('SELECT visit_started_at, visit_seen_at, left_site_at, last_seen FROM visitors WHERE id = ? LIMIT 1');
        $stmt->execute([$visitorId]);
        return $stmt->fetch(PDO::FETCH_ASSOC) ?: [];
    } catch (Throwable $e) {
        return [];
    }
}

/** True when the visit in $before has ended, so the next hit may start a new one. */
function lc_visit_history_may_restart(array $before): bool
{
    if (empty($before['visit_started_at'])) {
        return false;
    }
    if (!empty($before['left_site_at'])) {
        return true;
    }
    // Not last_seen: other updates earlier in the same request bump it.
    $seen = (string) (($before['visit_seen_at'] ?? '') ?: $before['visit_started_at']);
    $seenTs = strtotime($seen . ' UTC');
    return $seenTs !== false && (time() - $seenTs) >= 60;
}

/** Store the visit in $before when visit_started_at has moved on since the snapshot. */
function lc_visit_history_archive(int $visitorId, array $before): void
{
    if ($visitorId < 1 || !lc_visit_history_may_restart($before)) {
        return;
    }
    $startedAt = (string) $before['visit_started_at'];
    try {
        $db = lc_db();
        $now = $db->prepare('SELECT visit_started_at FROM visitors WHERE id = ? LIMIT 1');
        $now->execute([$visitorId]);
        if ((string) ($now->fetchColumn() ?: '') === $startedAt) {
            return;
        }
        $endedAt = (string) (($before['left_site_at'] ?? '') ?: ($before['visit_seen_at'] ?? '') ?: ($before['last_seen'] ?? '') ?: gmdate('Y-m-d H:i:s'));
        if (strcmp($endedAt, $startedAt) < 0) {
            $endedAt = $startedAt;
        }
        // Last page of the old visit. The new visit's first page was just recorded,
        // so skip the last few seconds (visited_at is in DB time, like NOW()).
        $page = $db->prepare('
            SELECT brand_id, page_url FROM visitor_page_views
            WHERE visitor_id = ? AND visited_at < DATE_SUB(NOW(), INTERVAL 5 SECOND)
            ORDER BY id DESC LIMIT 1
        ');
        $page->execute([$visitorId]);
        $last = $page->fetch(PDO::FETCH_ASSOC) ?: [];
        lc_ensure_visit_history_schema();
        $db->prepare('
            INSERT IGNORE INTO visitor_visit_history (visitor_id, brand_id, started_at, ended_at, page_url)
            VALUES (?, ?, ?, ?, ?)
        ')->execute([
            $visitorId,
            (int) ($last['brand_id'] ?? 0),
            $startedAt,
            $endedAt,
            isset($last['page_url']) ? mb_substr((string) $last['page_url'], 0, 500) : null,
        ]);
        if (mt_rand(1, 200) === 1) {
            $db->exec('DELETE FROM visitor_visit_history WHERE ended_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 3 DAY)');
        }
    } catch (Throwable $e) {
    }
}

/** Traffic row key for one visit: same value in agent-traffic.php rows and traffic.changed frames. */
function lc_traffic_visit_key(int $visitorId, string $visitStartedAt): string
{
    $ts = $visitStartedAt !== '' ? strtotime($visitStartedAt . ' UTC') : false;
    return $visitorId . '-' . ($ts !== false ? $ts : 0);
}
