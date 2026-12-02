<?php
/**
 * Server clock for LCTime. Message times are stamped by MySQL, so now_ms is MySQL's
 * clock; php_utc is shown next to it so a drifting DB host is easy to spot.
 * GET → { now_ms, db_utc, php_utc }
 */
require_once __DIR__ . '/../includes/functions.php';
lc_cors_headers();
if (!headers_sent()) {
    header('Cache-Control: no-store');
}

$phpMs = (int) round(microtime(true) * 1000);
$dbMs = null;
try {
    $v = lc_db()->query('SELECT ROUND(UNIX_TIMESTAMP(NOW(3)) * 1000)')->fetchColumn();
    if ($v !== false && $v !== null) {
        $dbMs = (int) $v;
    }
} catch (Throwable $e) {
    $dbMs = null;
}
$nowMs = $dbMs ?? $phpMs;

lc_json([
    'success' => true,
    'now_ms' => $nowMs,
    'db_utc' => $dbMs !== null ? gmdate('Y-m-d H:i:s', intdiv($dbMs, 1000)) . 'Z' : null,
    'php_utc' => gmdate('Y-m-d H:i:s', intdiv($phpMs, 1000)) . 'Z',
]);
