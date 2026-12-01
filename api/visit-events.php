<?php
/**
 * Browser fallback for visit events — only used while the widget has no live
 * socket (and by sendBeacon on page hide). Same idempotent store as Node's batch.
 * Body: {visitor_uid, brand_key, sent_at, events: [{id, type, at, url, title, referrer, page_event_id, duration}]}
 */
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/visits.php';
lc_cors_headers();

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'OPTIONS') {
    http_response_code(204);
    exit;
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    lc_json(['success' => false, 'error' => 'Method not allowed'], 405);
}

// sendBeacon posts text/plain, so always parse the raw body.
$input = json_decode((string) file_get_contents('php://input'), true);
if (!is_array($input)) {
    lc_json(['success' => false, 'error' => 'Invalid request'], 400);
}
$visitorUid = trim((string) ($input['visitor_uid'] ?? ''));
$brandKey = trim((string) ($input['brand_key'] ?? ''));
$events = is_array($input['events'] ?? null) ? array_slice($input['events'], 0, 50) : [];
if ($visitorUid === '' || strlen($visitorUid) > 80 || $brandKey === '' || !$events) {
    lc_json(['success' => false, 'error' => 'Invalid request'], 400);
}

// Same source as Node's socket IP (Cloudflare's view), so WS and HTTP events
// for one visit never disagree about the network.
$clientIp = lc_client_ip();
if (!lc_rate_limit('uid:' . substr($visitorUid, 0, 80) . ':visit-events', 60, 60)
    || !lc_rate_limit('ip:' . $clientIp . ':visit-events', 3000, 60)) {
    lc_json(['success' => false, 'error' => 'Too many requests'], 429);
}

try {
    $brand = lc_get_brand_by_key($brandKey);
    if (!$brand) {
        lc_json(['success' => false, 'error' => 'Invalid brand key'], 400);
    }
    $nowMs = (int) round(microtime(true) * 1000);
    // Browser clock → server clock, using the send time it reported.
    $sentAt = (int) ($input['sent_at'] ?? 0);
    $offset = $sentAt > 0 ? $nowMs - $sentAt : 0;
    $userAgent = substr((string) ($_SERVER['HTTP_USER_AGENT'] ?? ''), 0, 400);
    $rows = [];
    foreach ($events as $ev) {
        if (!is_array($ev) || ($ev['type'] ?? '') === 'visit_end') {
            continue;
        }
        $at = (int) ($ev['at'] ?? 0);
        $rows[] = [
            'id' => $ev['id'] ?? '',
            'type' => $ev['type'] ?? '',
            'visitor_uid' => $visitorUid,
            'brand_id' => (int) $brand['id'],
            'at' => $at > 0 ? $at + $offset : $nowMs,
            'ip' => $clientIp !== '0.0.0.0' ? $clientIp : '',
            'ua' => $userAgent,
            'url' => $ev['url'] ?? '',
            'title' => $ev['title'] ?? '',
            'referrer' => $ev['referrer'] ?? '',
            'page_event_id' => $ev['page_event_id'] ?? '',
            'duration' => $ev['duration'] ?? 0,
        ];
    }
    $result = lc_visits_ingest(lc_db(), $rows, $nowMs);
    lc_json(['success' => true, 'accepted' => $result['accepted'], 'rejected' => $result['rejected']]);
} catch (Throwable $e) {
    error_log('visit-events: ' . $e->getMessage());
    lc_json(['success' => false, 'error' => 'Server error'], 500);
}
