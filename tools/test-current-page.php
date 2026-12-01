<?php
/**
 * Traffic "Current page": only the page the visitor is looking at may replace it.
 * Runs against a THROWAWAY database:
 *   LC_TEST_DSN="mysql:host=127.0.0.1;port=3417;dbname=lc_visits_test" php tools/test-current-page.php
 */
$dsn = (string) getenv('LC_TEST_DSN');
if (!preg_match('/dbname=(lc_visits_test\w*)/', $dsn)) {
    fwrite(STDERR, "LC_TEST_DSN must point at a dbname starting with lc_visits_test\n");
    exit(2);
}

function lc_db(): PDO
{
    static $pdo = null;
    if ($pdo === null) {
        $pdo = new PDO((string) getenv('LC_TEST_DSN'), (string) (getenv('LC_TEST_DB_USER') ?: 'root'), (string) getenv('LC_TEST_DB_PASS'), [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        ]);
    }
    return $pdo;
}

// Geo / IP history are out of scope here.
function lc_record_visitor_ip(int $visitorId, string $ip): void
{
}
function lc_realtime_defer(callable $fn): void
{
}

require_once __DIR__ . '/../includes/security/01-part.php';
require_once __DIR__ . '/../includes/security/05-part.php';

$db = lc_db();
$db->exec('DROP TABLE IF EXISTS visitors');
$db->exec('CREATE TABLE visitors (id INT AUTO_INCREMENT PRIMARY KEY, user_agent VARCHAR(255) NULL, page_url VARCHAR(500) NULL, last_seen DATETIME NULL)');

$fail = 0;
function check(string $name, bool $ok, string $detail = ''): void
{
    global $fail;
    echo ($ok ? 'ok   ' : 'FAIL ') . $name . ($ok || $detail === '' ? '' : ' -- ' . $detail) . "\n";
    if (!$ok) {
        $fail++;
    }
}

function page(int $id): ?string
{
    $s = lc_db()->prepare('SELECT page_url FROM visitors WHERE id = ?');
    $s->execute([$id]);
    $v = $s->fetchColumn();
    return $v === false ? null : $v;
}

$db->exec("INSERT INTO visitors (page_url) VALUES ('https://site.test/pricing')");
$id = (int) $db->lastInsertId();

lc_update_visitor_geo($id, '39.45.10.20', 'UA', 'https://site.test/old-tab', 5, false);
check('background tab does not replace the current page', page($id) === 'https://site.test/pricing', (string) page($id));

lc_update_visitor_geo($id, '39.45.10.20', 'UA', 'https://site.test/checkout', 5, true);
check('visible page view replaces it', page($id) === 'https://site.test/checkout', (string) page($id));

lc_update_visitor_geo($id, '39.45.10.20', 'UA', '', 5, true);
check('empty URL never wipes it', page($id) === 'https://site.test/checkout', (string) page($id));

$db->exec('INSERT INTO visitors (page_url) VALUES (NULL)');
$blank = (int) $db->lastInsertId();
lc_update_visitor_geo($blank, '39.45.10.20', 'UA', 'https://site.test/landing', 5, false);
check('chat poll / background tab fills an empty page', page($blank) === 'https://site.test/landing', (string) page($blank));

$long = 'https://site.test/' . str_repeat('a', 600);
lc_update_visitor_geo($id, '39.45.10.20', 'UA', $long, 5, true);
check('long URL is cut to the column size', page($id) === mb_substr($long, 0, 500));

echo $fail === 0 ? "\nall passed\n" : "\n$fail failed\n";
exit($fail === 0 ? 0 : 1);
