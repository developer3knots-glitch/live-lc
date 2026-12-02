<?php
/** Split from ip-resume.php part 1 */
function lc_ip_usable_for_identity(string $ip): bool
{
    $ip = trim($ip);
    if ($ip === '' || $ip === '0.0.0.0' || $ip === '127.0.0.1' || $ip === '::1') {
        return false;
    }

    return filter_var($ip, FILTER_VALIDATE_IP) !== false;
}

function lc_visitor_ip_for_storage(string $ip): ?string
{
    $ip = trim($ip);
    if ($ip === '' || !lc_ip_usable_for_identity($ip) || (function_exists('lc_is_local_ip') && lc_is_local_ip($ip))) {
        return null;
    }
    if (function_exists('lc_valid_public_ipv4')) {
        $public = lc_valid_public_ipv4($ip);
        if ($public !== null) {
            return $public;
        }
    }

    return $ip;
}

function lc_identity_ip(string $ip): ?string
{
    $ip = trim($ip);
    if ($ip === '' || !lc_ip_usable_for_identity($ip)) {
        return null;
    }
    if (function_exists('lc_valid_public_ipv4')) {
        $v4 = lc_valid_public_ipv4($ip);
        if ($v4 !== null) {
            return $v4;
        }
    }
    if (function_exists('lc_ipv4_from_any')) {
        $mapped = lc_ipv4_from_any($ip);
        if ($mapped !== null) {
            return $mapped;
        }
    }
    // Keep usable non-v4 only if filter_var already passed in lc_ip_usable_for_identity
    return $ip;
}

function lc_visitor_for_current_ip($visitor, string $visitorUid, string $currentIp, bool $reportedByBrowser = true): array
{
    $visitorUid = trim($visitorUid);
    if (!$visitor || !is_array($visitor)) {
        return ['visitor' => null, 'visitor_uid' => $visitorUid, 'rotated' => false];
    }
    if (!$reportedByBrowser) {
        return ['visitor' => $visitor, 'visitor_uid' => $visitorUid, 'rotated' => false];
    }

    $storedRaw = trim((string) ($visitor['ip_address'] ?? ''));
    $stored = lc_identity_ip($storedRaw);
    $current = lc_identity_ip($currentIp);

    // No usable stored IP yet — keep this visitor and let first IP bind.
    if ($stored === null || $current === null) {
        return ['visitor' => $visitor, 'visitor_uid' => $visitorUid, 'rotated' => false];
    }

    if ($stored === $current) {
        return ['visitor' => $visitor, 'visitor_uid' => $visitorUid, 'rotated' => false];
    }

    // Same browser, dual stack: IPv6 from Cloudflare and IPv4 from the browser
    // are one visitor. Keep the row so the dotted IPv4 can replace the IPv6.
    $storedIsV6 = filter_var($storedRaw, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false;
    $currentIsV6 = filter_var(trim($currentIp), FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false;
    $storedV4 = function_exists('lc_valid_public_ipv4') ? lc_valid_public_ipv4($storedRaw) : null;
    $currentV4 = function_exists('lc_valid_public_ipv4') ? lc_valid_public_ipv4($currentIp) : null;
    if (($storedIsV6 && $currentV4 !== null) || ($currentIsV6 && $storedV4 !== null)) {
        return ['visitor' => $visitor, 'visitor_uid' => $visitorUid, 'rotated' => false];
    }

    // Same browser on a new network (mobile data can change IP on every refresh):
    // same visitor and same visit. The new address becomes the current one; both
    // stay in the IP history.
    $visitorId = (int) ($visitor['id'] ?? 0);
    if ($visitorId > 0) {
        try {
            $db = lc_db();
            $v4 = function_exists('lc_valid_public_ipv4') ? lc_valid_public_ipv4($current) : null;
            $db->prepare('UPDATE visitors SET ip_address = ?, ipv4_address = COALESCE(?, ipv4_address) WHERE id = ?')
                ->execute([$current, $v4, $visitorId]);
            if (function_exists('lc_ensure_visitor_ip_history_schema')) {
                lc_ensure_visitor_ip_history_schema();
            }
            $hist = $db->prepare('
                INSERT INTO visitor_ip_history (visitor_id, ip_address, first_seen, last_seen)
                VALUES (?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())
                ON DUPLICATE KEY UPDATE last_seen = UTC_TIMESTAMP()
            ');
            $hist->execute([$visitorId, $stored]);
            $hist->execute([$visitorId, $current]);
        } catch (Throwable $e) {
        }
        $visitor['ip_address'] = $current;
        if ($v4 ?? null) {
            $visitor['ipv4_address'] = $v4;
        }
    }

    return ['visitor' => $visitor, 'visitor_uid' => $visitorUid, 'rotated' => false];
}

function lc_ensure_visitor_uid_schema(): void
{
    static $done = false;
    if ($done) {
        return;
    }
    try {
        $db = lc_db();
        $pending = true;
        for ($i = 0; $i < 8 && $pending; $i++) {
            $pending = lc_collapse_duplicate_visitor_uids(40);
        }
        if ($pending) {
            return;
        }
        $has = $db->query("SHOW INDEX FROM visitors WHERE Column_name = 'visitor_uid' AND Non_unique = 0")->fetch();
        if (!$has) {
            $db->exec('ALTER TABLE visitors ADD UNIQUE KEY uniq_visitor_uid (visitor_uid)');
        }
        $done = true;
    } catch (Throwable $e) {
    }
}

function lc_collapse_duplicate_visitor_uids(int $limit = 40): bool
{
    $limit = max(1, min(100, $limit));
    $db = lc_db();
    $uids = $db->query("
        SELECT visitor_uid
        FROM visitors
        WHERE visitor_uid IS NOT NULL AND TRIM(visitor_uid) <> ''
        GROUP BY visitor_uid
        HAVING COUNT(*) > 1
        LIMIT {$limit}
    ")->fetchAll(PDO::FETCH_COLUMN);
    if (!$uids) {
        return false;
    }
    foreach ($uids as $uid) {
        $stmt = $db->prepare('SELECT id FROM visitors WHERE visitor_uid = ? ORDER BY last_seen DESC, id DESC');
        $stmt->execute([(string) $uid]);
        $ids = array_map('intval', $stmt->fetchAll(PDO::FETCH_COLUMN) ?: []);
        if (count($ids) < 2) {
            continue;
        }
        $keep = $ids[0];
        $drop = array_values(array_filter(array_slice($ids, 1)));
        if ($keep < 1 || $drop === []) {
            continue;
        }
        $ph = implode(',', array_fill(0, count($drop), '?'));
        foreach (['conversations', 'visitor_page_views'] as $table) {
            try {
                $db->prepare("UPDATE {$table} SET visitor_id = ? WHERE visitor_id IN ({$ph})")
                    ->execute(array_merge([$keep], $drop));
            } catch (Throwable $e) {
            }
        }
        try {
            $db->prepare("DELETE FROM visitor_ip_history WHERE visitor_id IN ({$ph})")->execute($drop);
        } catch (Throwable $e) {
        }
        $db->prepare("DELETE FROM visitors WHERE id IN ({$ph})")->execute($drop);
    }

    $more = $db->query("
        SELECT visitor_uid
        FROM visitors
        WHERE visitor_uid IS NOT NULL AND TRIM(visitor_uid) <> ''
        GROUP BY visitor_uid
        HAVING COUNT(*) > 1
        LIMIT 1
    ")->fetchColumn();

    return $more !== false && $more !== null;
}
