<?php
/**
 * Node → PHP batch writer for visits (signed with LC_REALTIME_SECRET).
 * Body: {events: [...], alive: {brand_id: [visitor_uid, ...]}, sweep: bool}
 * Header: X-LC-Signature: hex HMAC-SHA256 of the raw body.
 * Reply lists accepted event ids; Node keeps the rest in its log and retries.
 */
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/realtime.php';
require_once __DIR__ . '/../includes/visits.php';

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    lc_json(['success' => false, 'error' => 'Method not allowed'], 405);
}

$raw = (string) file_get_contents('php://input');
$given = strtolower(trim((string) ($_SERVER['HTTP_X_LC_SIGNATURE'] ?? '')));
$secret = lc_realtime_secret();
if ($secret === '' || $given === '' || !hash_equals(hash_hmac('sha256', $raw, $secret), $given)) {
    lc_json(['success' => false, 'error' => 'Unauthorized'], 401);
}

$input = json_decode($raw, true);
if (!is_array($input)) {
    lc_json(['success' => false, 'error' => 'Invalid request'], 400);
}
$events = is_array($input['events'] ?? null) ? array_slice($input['events'], 0, 2000) : [];
$alive = is_array($input['alive'] ?? null) ? $input['alive'] : [];

try {
    $db = lc_db();
    $result = lc_visits_ingest($db, $events);
    $touched = $alive ? lc_visits_mark_alive($db, $alive) : 0;
    if ($alive) {
        lc_visits_touch_visitors_seen($db, $alive);
    }
    $swept = !empty($input['sweep']) ? lc_visits_sweep_stale($db) : 0;
    lc_json([
        'success' => true,
        'accepted' => $result['accepted'],
        'rejected' => $result['rejected'],
        'alive_touched' => $touched,
        'swept' => $swept,
    ]);
} catch (Throwable $e) {
    error_log('visit-ingest: ' . $e->getMessage());
    lc_json(['success' => false, 'error' => 'Server error'], 500);
}
