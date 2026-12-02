<?php
/**
 * Durable visit store (Phase 1, shadow mode).
 *
 * One row per visit in `visits`, one row per page view in `visit_page_views`.
 * Events carry a browser-generated event_id, so a resend (outbox retry, Node
 * log replay, beacon + WS both landing) never creates a second row.
 *
 * A new visit starts on: first event for this browser, a different IP,
 * 30 minutes without activity, or a return more than a minute after the
 * visit ended. Each browser (visitor_uid) is its own visit, even on one IP.
 */

const LC_VISIT_IDLE_SECONDS = 1800;
/** Reload / slow page hop. Same rule as the Traffic clock (lc_mark_visitor_on_site). */
const LC_VISIT_REOPEN_SECONDS = 60;
/** Node reports live visitors every 60 s; a visit with no report for this long ended. */
const LC_VISIT_ALIVE_TIMEOUT_SECONDS = 180;

function lc_visits_ensure_schema(PDO $db): void
{
    static $done = [];
    $key = spl_object_id($db);
    if (!empty($done[$key])) {
        return;
    }
    $db->exec("CREATE TABLE IF NOT EXISTS visits (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        visitor_uid VARCHAR(80) NOT NULL,
        brand_id INT UNSIGNED NOT NULL,
        visitor_id INT UNSIGNED NULL,
        ip_address VARCHAR(45) NULL,
        user_agent VARCHAR(400) NULL,
        landing_url VARCHAR(500) NULL,
        referrer VARCHAR(500) NULL,
        started_at DATETIME NOT NULL,
        last_seen DATETIME NOT NULL,
        ended_at DATETIME NULL,
        end_reason VARCHAR(20) NULL,
        page_count INT UNSIGNED NOT NULL DEFAULT 0,
        KEY idx_visits_uid_brand (visitor_uid, brand_id, id),
        KEY idx_visits_brand_started (brand_id, started_at),
        KEY idx_visits_open (ended_at, last_seen)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
    $db->exec("CREATE TABLE IF NOT EXISTS visit_page_views (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        event_id VARCHAR(64) NOT NULL,
        visit_id BIGINT UNSIGNED NOT NULL,
        brand_id INT UNSIGNED NOT NULL,
        page_url VARCHAR(500) NULL,
        page_title VARCHAR(255) NULL,
        referrer VARCHAR(500) NULL,
        viewed_at DATETIME NOT NULL,
        duration_seconds INT UNSIGNED NULL,
        UNIQUE KEY uniq_visit_pv_event (event_id),
        KEY idx_visit_pv_visit (visit_id),
        KEY idx_visit_pv_brand_time (brand_id, viewed_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4");
    $done[$key] = true;
}

function lc_visits_clean_str($value, int $max): ?string
{
    $value = trim((string) $value);
    if ($value === '') {
        return null;
    }
    return function_exists('mb_substr') ? mb_substr($value, 0, $max) : substr($value, 0, $max);
}

/** Event time in ms → UTC DATETIME, clamped to the last 24 h (never in the future). */
function lc_visits_event_time(array $event, int $nowMs): string
{
    $at = (int) ($event['at'] ?? 0);
    if ($at <= 0 || $at > $nowMs) {
        $at = $nowMs;
    }
    if ($at < $nowMs - 86400000) {
        $at = $nowMs - 86400000;
    }
    return gmdate('Y-m-d H:i:s', intdiv($at, 1000));
}

/** Normalize one raw event. Returns null for anything we cannot store. */
function lc_visits_normalize_event(array $raw): ?array
{
    $id = preg_replace('/[^A-Za-z0-9_-]/', '', (string) ($raw['id'] ?? ''));
    $type = (string) ($raw['type'] ?? '');
    $uid = trim((string) ($raw['visitor_uid'] ?? ''));
    $brandId = (int) ($raw['brand_id'] ?? 0);
    if ($id === '' || strlen($id) > 64 || $uid === '' || strlen($uid) > 80 || $brandId < 1) {
        return null;
    }
    if (!in_array($type, ['page_view', 'page_leave', 'visit_end'], true)) {
        return null;
    }
    $ip = trim((string) ($raw['ip'] ?? ''));
    if ($ip !== '' && filter_var($ip, FILTER_VALIDATE_IP) === false) {
        $ip = '';
    }
    return [
        'id' => $id,
        'type' => $type,
        'visitor_uid' => $uid,
        'brand_id' => $brandId,
        'at' => (int) ($raw['at'] ?? 0),
        'ip' => $ip,
        'ua' => lc_visits_clean_str($raw['ua'] ?? '', 400),
        'url' => lc_visits_clean_str($raw['url'] ?? '', 500),
        'title' => lc_visits_clean_str($raw['title'] ?? '', 255),
        'referrer' => lc_visits_clean_str($raw['referrer'] ?? '', 500),
        'page_event_id' => preg_replace('/[^A-Za-z0-9_-]/', '', (string) ($raw['page_event_id'] ?? '')),
        'duration' => max(0, min(86400, (int) ($raw['duration'] ?? 0))),
        'reason' => preg_replace('/[^a-z_]/', '', strtolower((string) ($raw['reason'] ?? 'left'))) ?: 'left',
    ];
}

/** Network identity: IPv4 as is, IPv6 by /64 (privacy addresses rotate inside it). */
function lc_visits_ip_key(string $ip): string
{
    $ip = trim($ip);
    if ($ip === '' || strpos($ip, ':') === false) {
        return $ip;
    }
    $bin = @inet_pton($ip);
    if ($bin === false || strlen($bin) !== 16) {
        return $ip;
    }
    return bin2hex(substr($bin, 0, 8)) . '/64';
}

function lc_visits_latest(PDO $db, string $uid, int $brandId): ?array
{
    $stmt = $db->prepare('SELECT * FROM visits WHERE visitor_uid = ? AND brand_id = ? ORDER BY id DESC LIMIT 1');
    $stmt->execute([$uid, $brandId]);
    $row = $stmt->fetch(PDO::FETCH_ASSOC);
    return $row ?: null;
}

function lc_visits_lookup_visitor_id(PDO $db, string $uid): ?int
{
    try {
        $stmt = $db->prepare('SELECT id FROM visitors WHERE visitor_uid = ? ORDER BY id ASC LIMIT 1');
        $stmt->execute([$uid]);
        $id = (int) ($stmt->fetchColumn() ?: 0);
        return $id > 0 ? $id : null;
    } catch (Throwable $e) {
        return null;
    }
}

/**
 * Visit this page view belongs to — reuse, reopen, or start a new one.
 * $visit is the cached latest row for (uid, brand) and is updated in place.
 */
function lc_visits_resolve_for_page_view(PDO $db, ?array &$visit, array $e, string $at): int
{
    $atTs = strtotime($at . ' UTC');
    if ($visit) {
        $sameIp = $e['ip'] === '' || (string) $visit['ip_address'] === ''
            || lc_visits_ip_key((string) $visit['ip_address']) === lc_visits_ip_key($e['ip']);
        $lastTs = strtotime($visit['last_seen'] . ' UTC');
        $endedTs = $visit['ended_at'] !== null ? strtotime($visit['ended_at'] . ' UTC') : null;
        if ($sameIp && $endedTs === null && ($atTs - $lastTs) <= LC_VISIT_IDLE_SECONDS) {
            return (int) $visit['id'];
        }
        if ($sameIp && $endedTs !== null && ($atTs - $endedTs) <= LC_VISIT_REOPEN_SECONDS) {
            $db->prepare('UPDATE visits SET ended_at = NULL, end_reason = NULL WHERE id = ?')->execute([(int) $visit['id']]);
            $visit['ended_at'] = null;
            $visit['end_reason'] = null;
            return (int) $visit['id'];
        }
        if ($endedTs === null) {
            $reason = $sameIp ? 'idle' : 'ip_change';
            $db->prepare('UPDATE visits SET ended_at = last_seen, end_reason = ? WHERE id = ? AND ended_at IS NULL')
                ->execute([$reason, (int) $visit['id']]);
        }
    }
    $db->prepare('
        INSERT INTO visits (visitor_uid, brand_id, visitor_id, ip_address, user_agent, landing_url, referrer, started_at, last_seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ')->execute([
        $e['visitor_uid'],
        $e['brand_id'],
        lc_visits_lookup_visitor_id($db, $e['visitor_uid']),
        $e['ip'] !== '' ? $e['ip'] : null,
        $e['ua'],
        $e['url'],
        $e['referrer'],
        $at,
        $at,
    ]);
    $id = (int) $db->lastInsertId();
    $visit = lc_visits_latest($db, $e['visitor_uid'], $e['brand_id']);
    return $id;
}

/**
 * Store a batch. Returns the ids that are durably stored (including ones that
 * were already stored before — a resend must still be acked).
 *
 * @return array{accepted: string[], rejected: string[]}
 */
function lc_visits_ingest(PDO $db, array $rawEvents, ?int $nowMs = null): array
{
    lc_visits_ensure_schema($db);
    $nowMs = $nowMs ?? (int) round(microtime(true) * 1000);
    $events = [];
    $rejected = [];
    foreach ($rawEvents as $raw) {
        $e = is_array($raw) ? lc_visits_normalize_event($raw) : null;
        if ($e === null) {
            $rid = is_array($raw) ? (string) ($raw['id'] ?? '') : '';
            if ($rid !== '') {
                $rejected[] = $rid;
            }
            continue;
        }
        $events[] = $e;
    }
    usort($events, static function (array $a, array $b): int {
        return [$a['at'], $a['type'] === 'visit_end' ? 1 : 0] <=> [$b['at'], $b['type'] === 'visit_end' ? 1 : 0];
    });

    $accepted = [];
    $cache = [];
    $locks = [];
    foreach ($events as $e) {
        $key = $e['visitor_uid'] . '|' . $e['brand_id'];
        if (!array_key_exists($key, $cache)) {
            // Node and the browser fallback can carry the same visitor at once.
            $lockName = 'lcv:' . md5($key);
            $got = (int) $db->query('SELECT GET_LOCK(' . $db->quote($lockName) . ', 5)')->fetchColumn();
            if ($got !== 1) {
                continue;
            }
            $locks[] = $lockName;
            $cache[$key] = lc_visits_latest($db, $e['visitor_uid'], $e['brand_id']);
        }
        $at = lc_visits_event_time($e, $nowMs);
        try {
            if ($e['type'] === 'page_view') {
                $exists = $db->prepare('SELECT visit_id FROM visit_page_views WHERE event_id = ? LIMIT 1');
                $exists->execute([$e['id']]);
                if ($exists->fetchColumn()) {
                    $accepted[] = $e['id'];
                    continue;
                }
                $visitId = lc_visits_resolve_for_page_view($db, $cache[$key], $e, $at);
                $ins = $db->prepare('
                    INSERT IGNORE INTO visit_page_views (event_id, visit_id, brand_id, page_url, page_title, referrer, viewed_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                ');
                $ins->execute([$e['id'], $visitId, $e['brand_id'], $e['url'], $e['title'], $e['referrer'], $at]);
                if ($ins->rowCount() > 0) {
                    $db->prepare('UPDATE visits SET page_count = page_count + 1, last_seen = GREATEST(last_seen, ?) WHERE id = ?')
                        ->execute([$at, $visitId]);
                    if ($cache[$key] && (int) $cache[$key]['id'] === $visitId && strcmp($at, (string) $cache[$key]['last_seen']) > 0) {
                        $cache[$key]['last_seen'] = $at;
                    }
                }
            } elseif ($e['type'] === 'page_leave') {
                if ($e['page_event_id'] !== '') {
                    $db->prepare('
                        UPDATE visit_page_views
                        SET duration_seconds = GREATEST(COALESCE(duration_seconds, 0), ?)
                        WHERE event_id = ?
                    ')->execute([$e['duration'], $e['page_event_id']]);
                }
                if ($cache[$key] && $cache[$key]['ended_at'] === null) {
                    $db->prepare('UPDATE visits SET last_seen = GREATEST(last_seen, ?) WHERE id = ?')
                        ->execute([$at, (int) $cache[$key]['id']]);
                }
            } else {
                $visit = $cache[$key];
                if ($visit && $visit['ended_at'] === null && strcmp($at, (string) $visit['started_at']) >= 0) {
                    $db->prepare('
                        UPDATE visits
                        SET ended_at = GREATEST(last_seen, ?), last_seen = GREATEST(last_seen, ?), end_reason = ?
                        WHERE id = ? AND ended_at IS NULL
                    ')->execute([$at, $at, substr($e['reason'], 0, 20), (int) $visit['id']]);
                    $cache[$key] = lc_visits_latest($db, $e['visitor_uid'], $e['brand_id']);
                }
            }
            $accepted[] = $e['id'];
        } catch (Throwable $ex) {
            // Not acked → the sender keeps it and retries.
            error_log('lc_visits_ingest: ' . $ex->getMessage());
        }
    }
    foreach ($locks as $lockName) {
        try {
            $db->query('SELECT RELEASE_LOCK(' . $db->quote($lockName) . ')');
        } catch (Throwable $e) {
        }
    }

    return ['accepted' => $accepted, 'rejected' => $rejected];
}

/**
 * Node's live-visitor report: keep their visits open and fresh.
 * A visit closed only by timeout (Node restart, missed report) is reopened.
 *
 * @param array<int, string[]> $uidsByBrand brand_id → visitor_uids
 */
function lc_visits_mark_alive(PDO $db, array $uidsByBrand): int
{
    lc_visits_ensure_schema($db);
    $touched = 0;
    foreach ($uidsByBrand as $brandId => $uids) {
        $brandId = (int) $brandId;
        $uids = array_values(array_unique(array_filter(array_map(static function ($u) {
            $u = trim((string) $u);
            return strlen($u) <= 80 ? $u : '';
        }, (array) $uids))));
        if ($brandId < 1 || !$uids) {
            continue;
        }
        foreach (array_chunk($uids, 500) as $chunk) {
            $ph = implode(',', array_fill(0, count($chunk), '?'));
            $ids = $db->prepare("SELECT MAX(id) FROM visits WHERE brand_id = ? AND visitor_uid IN ({$ph}) GROUP BY visitor_uid");
            $ids->execute(array_merge([$brandId], $chunk));
            $visitIds = array_map('intval', $ids->fetchAll(PDO::FETCH_COLUMN) ?: []);
            if (!$visitIds) {
                continue;
            }
            $vph = implode(',', array_fill(0, count($visitIds), '?'));
            $upd = $db->prepare("
                UPDATE visits
                SET last_seen = UTC_TIMESTAMP(), ended_at = NULL, end_reason = NULL
                WHERE id IN ({$vph})
                  AND (
                      ended_at IS NULL
                      OR (end_reason = 'timeout' AND ended_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 15 MINUTE))
                  )
            ");
            $upd->execute($visitIds);
            $touched += $upd->rowCount();
        }
    }
    return $touched;
}

/**
 * Same alive report keeps the Traffic page's visitors.last_seen fresh, so a
 * visitor reading one page for minutes stays online without any browser ping.
 * Visitors marked Left are not touched (Node reports their return separately).
 *
 * @param array<int, string[]> $uidsByBrand brand_id → visitor_uids
 */
function lc_visits_touch_online(PDO $db, array $uidsByBrand): int
{
    $uids = [];
    foreach ($uidsByBrand as $list) {
        foreach ((array) $list as $u) {
            $u = trim((string) $u);
            if ($u !== '' && strlen($u) <= 80) {
                $uids[$u] = true;
            }
        }
    }
    $touched = 0;
    foreach (array_chunk(array_keys($uids), 500) as $chunk) {
        $ph = implode(',', array_fill(0, count($chunk), '?'));
        try {
            $stmt = $db->prepare("
                UPDATE visitors SET last_seen = UTC_TIMESTAMP()
                WHERE visitor_uid IN ({$ph}) AND left_site_at IS NULL
            ");
            $stmt->execute($chunk);
            $touched += $stmt->rowCount();
        } catch (Throwable $e) {
            error_log('lc_visits_touch_online: ' . $e->getMessage());
        }
    }
    return $touched;
}

/**
 * Live sockets keep the Traffic row online (visitors.last_seen) without any browser
 * heartbeat. Visitors marked Left are not touched — their return is its own event.
 *
 * @param array<int, string[]> $uidsByBrand brand_id → visitor_uids
 */
function lc_visits_touch_visitors_seen(PDO $db, array $uidsByBrand): int
{
    $uids = [];
    foreach ($uidsByBrand as $list) {
        foreach ((array) $list as $u) {
            $u = trim((string) $u);
            if ($u !== '' && strlen($u) <= 80) {
                $uids[$u] = true;
            }
        }
    }
    if (function_exists('lc_ensure_visitor_presence_schema')) {
        lc_ensure_visitor_presence_schema();
    }
    $touched = 0;
    foreach (array_chunk(array_keys($uids), 500) as $chunk) {
        $ph = implode(',', array_fill(0, count($chunk), '?'));
        try {
            // visit_seen_at only extends a live visit: a tab waking from days of sleep
            // must still look idle when its next hit reaches lc_mark_visitor_on_site.
            $stmt = $db->prepare("
                UPDATE visitors
                SET last_seen = UTC_TIMESTAMP(),
                    visit_seen_at = IF(visit_seen_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1800 SECOND), UTC_TIMESTAMP(), visit_seen_at)
                WHERE visitor_uid IN ({$ph}) AND left_site_at IS NULL
            ");
            $stmt->execute($chunk);
        } catch (PDOException $e) {
            // visit_seen_at not added yet (pageviews schema not loaded in this request).
            $stmt = $db->prepare("UPDATE visitors SET last_seen = UTC_TIMESTAMP() WHERE visitor_uid IN ({$ph}) AND left_site_at IS NULL");
            $stmt->execute($chunk);
        }
        $touched += $stmt->rowCount();
    }
    return $touched;
}

/** Close visits nobody reported alive. Ended at their last activity, not now. */
function lc_visits_sweep_stale(PDO $db, int $limit = 500): int
{
    lc_visits_ensure_schema($db);
    $limit = max(1, min(5000, $limit));
    $stmt = $db->prepare("
        UPDATE visits
        SET ended_at = last_seen, end_reason = 'timeout'
        WHERE ended_at IS NULL
          AND last_seen < DATE_SUB(UTC_TIMESTAMP(), INTERVAL " . LC_VISIT_ALIVE_TIMEOUT_SECONDS . " SECOND)
        LIMIT {$limit}
    ");
    $stmt->execute();
    return $stmt->rowCount();
}
