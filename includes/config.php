<?php
/**
 * LiveChat - Core Configuration
 * Live: https://livechat.360cloud.site/
 * ERP path install: https://livechat.360cloud.site/WSlivechat/
 */

define('LC_APP_NAME', '3Knots LiveChat');
define('LC_VERSION', '1.0.0');

/** Fallback when request host is missing (CLI). Live request host always wins in lc_base_url(). */
define('LC_PUBLIC_BASE_URL', 'https://livechat.360cloud.site');

$protocol = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ? 'https' : 'http';
if (!empty($_SERVER['HTTP_X_FORWARDED_PROTO'])) {
    $fwd = strtolower(trim(explode(',', (string) $_SERVER['HTTP_X_FORWARDED_PROTO'])[0]));
    if ($fwd === 'http' || $fwd === 'https') {
        $protocol = $fwd;
    }
}
$host = $_SERVER['HTTP_HOST'] ?? 'livechat.360cloud.site';
$scriptDir = str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? ''));
$basePath = preg_replace('#/(admin|api|widget|install|superadmin)(/.*)?$#', '', $scriptDir);
$basePath = rtrim($basePath, '/');

$detected = $protocol . '://' . $host . $basePath;
if ($host === '' || $host === 'localhost' || $host === '127.0.0.1') {
    define('LC_BASE_URL', LC_PUBLIC_BASE_URL);
} else {
    if (stripos($host, '360cloud.site') !== false) {
        define('LC_BASE_URL', 'https://' . $host . $basePath);
    } else {
        define('LC_BASE_URL', $detected);
    }
}
define('LC_BASE_PATH', dirname(__DIR__));

define('LC_DB_HOST', 'localhost');
define('LC_DB_NAME', 'lc');
define('LC_DB_USER', 'lc');
define('LC_DB_PASS', 'cBRDPFXKLJ54Frca');
define('LC_DB_CHARSET', 'utf8mb4');

define('LC_SESSION_NAME', 'livechat_session');
define('LC_POLL_INTERVAL', 1500);

// aaPanel: Node realtime on :6001, Nginx path /lc-realtime
define('LC_REALTIME_MODE', 'ws');
define('LC_REALTIME_WS_URL', 'wss://livechat.360cloud.site/lc-realtime');
define('LC_REALTIME_PUBLISH_URL', 'https://livechat.360cloud.site/lc-realtime/publish');
define('LC_REALTIME_SECRET', 'local-dev-realtime-secret');
define('LC_SUPERADMIN_NAME', 'Super Admin');
define('LC_SUPERADMIN_EMAIL', 'superadmin@360cloud.site');
define('LC_SUPERADMIN_PASSWORD', 'SuperAdmin@123');

// Application logic uses UTC. MySQL session is set to +00:00 in db.php.
// APIs return ISO-8601; browsers display in the visitor/agent local timezone.
