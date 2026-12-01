<?php
require_once __DIR__ . '/../includes/functions.php';
lc_cors_headers();

$raw = file_get_contents('php://input');
$input = json_decode($raw, true);
if (!is_array($input) || !$input) {
    $input = $_POST ?: [];
}
$visitorUid = trim($input['visitor_uid'] ?? '');
$brandKey = trim($input['brand_key'] ?? 'default');
$event = strtolower(trim($input['event'] ?? 'view'));
$pageUrl = trim($input['page_url'] ?? '');
$pageTitle = trim($input['page_title'] ?? '');
$referrer = trim($input['referrer'] ?? '');
$durationSeconds = (int) ($input['duration_seconds'] ?? 0);

if ($visitorUid === '' || $pageUrl === '') {
    lc_json(['success' => false, 'error' => 'Invalid request'], 400);
}

    $identityIp = lc_identity_visitor_ip($input);
    $ip = $identityIp['ip'];
    $reportedIpv4 = $identityIp['from_browser'] ? $ip : null;
    $userAgent = $_SERVER['HTTP_USER_AGENT'] ?? '';

// Per browser, plus a loose per-IP ceiling: offices and mobile carrier NAT put
// many real visitors behind one IP, and a tight IP cap was dropping their visits.
if (!lc_rate_limit('uid:' . substr($visitorUid, 0, 80) . ':pageview', 120, 60)
    || !lc_rate_limit('ip:' . $ip . ':pageview', 3000, 60)) {
    lc_json(['success' => false, 'error' => 'Too many requests. Please wait a moment.'], 429);
}

try {
    lc_ensure_brands_schema();
    lc_ensure_page_views_schema();

    $brand = lc_get_brand_by_key($brandKey);
    if (!$brand) {
        lc_json(['success' => false, 'error' => 'Invalid brand key'], 400);
    }
    $brandId = (int) $brand['id'];

    $db = lc_db();
    $stmt = $db->prepare('SELECT id, ip_address, visitor_uid FROM visitors WHERE visitor_uid = ? ORDER BY id ASC LIMIT 1');
    $stmt->execute([$visitorUid]);
    $visitor = $stmt->fetch();

    $ipBind = function_exists('lc_visitor_for_current_ip')
        ? lc_visitor_for_current_ip($visitor ?: null, $visitorUid, $ip, $identityIp['authoritative'])
        : ['visitor' => $visitor ?: null, 'visitor_uid' => $visitorUid, 'rotated' => false];
    $visitor = $ipBind['visitor'];
    $visitorUid = $ipBind['visitor_uid'];
    $visitorUidRotated = !empty($ipBind['rotated']);
    $isNewVisitor = false;
    $returnKnown = false;

    // A rotated uid may already exist (parallel request from this browser won the insert).
    if (!$visitor && $visitorUidRotated) {
        $stmt->execute([$visitorUid]);
        $visitor = $stmt->fetch() ?: null;
    }

    if (!$visitor) {
        $storedIp = function_exists('lc_visitor_ip_for_storage') ? lc_visitor_ip_for_storage($ip) : $ip;
        // Country is filled by the deferred geo lookup — never block the first hit on it.
        $country = '';
        $created = function_exists('lc_insert_visitor_by_uid')
            ? lc_insert_visitor_by_uid(
                $visitorUid,
                'INSERT INTO visitors (visitor_uid, ip_address, user_agent, page_url, country, last_seen) VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())',
                [$visitorUid, $storedIp, $userAgent ?: null, mb_substr($pageUrl, 0, 500), $country]
            )
            : ['id' => 0, 'created' => false];
        $visitorId = (int) ($created['id'] ?? 0);
        if ($visitorId < 1) {
            lc_json(['success' => false, 'error' => 'Server error'], 500);
        }
        $isNewVisitor = !empty($created['created']);
        if ($isNewVisitor) {
            lc_mark_visitor_visit_started($visitorId);
            if (function_exists('lc_record_visitor_ip') && $ip !== '') {
                lc_record_visitor_ip($visitorId, $ip);
            }
        }
        // Same browser after an IP change, or this IP/email already visited. Notification only.
        $returnKnown = $visitorUidRotated
            || (function_exists('lc_visitor_identity_seen_before') && lc_visitor_identity_seen_before($visitorId, $ip, $brandId));
        if ($returnKnown && function_exists('lc_mark_visitor_return_known')) {
            lc_mark_visitor_return_known($visitorId);
        }
    } else {
        $visitorId = (int) $visitor['id'];
    }

    // Save a browser IPv4 on every event. Presence returns before geo, so an
    // IPv6 from Cloudflare was staying on the row forever.
    if ($reportedIpv4 !== null && $visitorId > 0 && function_exists('lc_record_visitor_ip')) {
        lc_record_visitor_ip($visitorId, $reportedIpv4);
    }

    // Lightweight presence-only pulse (minimize / tab hide / open) — skip geo & traffic.
    if ($event === 'presence' || $event === 'widget') {
        $presenceWasLeft = false;
        $presencePrevSeen = null;
        try {
            $presenceStmt = $db->prepare('SELECT left_site_at, last_seen FROM visitors WHERE id = ? LIMIT 1');
            $presenceStmt->execute([$visitorId]);
            $presenceRow = $presenceStmt->fetch() ?: [];
            $presenceWasLeft = !empty($presenceRow['left_site_at']);
            $presencePrevSeen = $presenceRow['last_seen'] ?? null;
        } catch (Throwable $e) {
        }
        if (function_exists('lc_visitor_pulse_is_stale_after_leave')
            && lc_visitor_pulse_is_stale_after_leave($visitorId, function_exists('lc_client_presence_ms') ? lc_client_presence_ms($input) : 0)) {
            lc_json([
                'success' => true,
                'event' => 'presence',
                'visitor_uid' => $visitorUid,
                'ignored_stale' => true,
            ]);
        }
        if (!$isNewVisitor && $presencePrevSeen) {
            $presencePrevTs = strtotime((string) $presencePrevSeen . ' UTC');
            if ($presencePrevTs !== false && (time() - $presencePrevTs) >= 300 && function_exists('lc_mark_visitor_visit_started')) {
                lc_mark_visitor_visit_started($visitorId);
            }
        }
        lc_mark_visitor_on_site($visitorId);
        if ($isNewVisitor) {
            lc_mark_visitor_visit_started($visitorId);
        }
        $presence = function_exists('lc_apply_visitor_presence_input')
            ? lc_apply_visitor_presence_input($visitorId, $input, $brandId, true)
            : null;
        lc_json([
            'success' => true,
            'event' => 'presence',
            'visitor_uid' => $visitorUid,
            'visitor_uid_rotated' => $visitorUidRotated,
            'visitor_presence' => $presence,
        ]);
    }

    // Page duration only (SPA / in-site navigation). Does not mark visitor as left.
    if ($event === 'leave') {
        lc_update_last_page_view_duration($visitorId, $brandId, $pageUrl, $durationSeconds);
        lc_json([
            'success' => true,
            'event' => 'leave',
            'visitor_uid' => $visitorUid,
            'visitor_uid_rotated' => $visitorUidRotated,
        ]);
    }
