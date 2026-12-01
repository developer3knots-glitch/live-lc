<?php
/**
 * Visit store checks against a THROWAWAY database.
 *   LC_TEST_DSN="mysql:host=127.0.0.1;port=3417;dbname=lc_visits_test" php tools/test-visits-ingest.php
 * Refuses any database whose name does not start with lc_visits_test (drops its tables).
 */
require_once __DIR__ . '/../includes/visits.php';

$dsn = (string) getenv('LC_TEST_DSN');
if (!preg_match('/dbname=(lc_visits_test\w*)/', $dsn, $m)) {
    fwrite(STDERR, "LC_TEST_DSN must point at a dbname starting with lc_visits_test\n");
    exit(2);
}
$user = (string) (getenv('LC_TEST_DB_USER') ?: 'root');
$pass = (string) getenv('LC_TEST_DB_PASS');

function test_db(string $dsn, string $user, string $pass): PDO
{
    return new PDO($dsn, $user, $pass, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
}

// Worker mode: one concurrent ingest call (used by the race check).
if (($argv[1] ?? '') === 'worker') {
    $events = json_decode((string) $argv[2], true);
    $res = lc_visits_ingest(test_db($dsn, $user, $pass), $events);
    echo json_encode($res);
    exit(0);
}

$db = test_db($dsn, $user, $pass);
$db->exec('DROP TABLE IF EXISTS visits, visit_page_views, visitors');
$db->exec('CREATE TABLE visitors (id INT AUTO_INCREMENT PRIMARY KEY, visitor_uid VARCHAR(80), last_seen DATETIME NULL, left_site_at DATETIME NULL)');
lc_visits_ensure_schema($db);

$fail = 0;
$seq = 0;
function check(string $name, bool $ok, string $detail = ''): void
{
    global $fail;
    echo ($ok ? 'ok   ' : 'FAIL ') . $name . ($ok || $detail === '' ? '' : ' — ' . $detail) . "\n";
    if (!$ok) {
        $fail++;
    }
}
function ev(string $type, string $uid, int $agoSec, array $extra = []): array
{
    global $seq;
    return array_merge([
        'id' => 'ev' . (++$seq) . bin2hex(random_bytes(4)),
        'type' => $type,
        'visitor_uid' => $uid,
        'brand_id' => 1,
        'at' => (int) round(microtime(true) * 1000) - $agoSec * 1000,
        'ip' => '203.0.113.10',
        'ua' => 'UA',
        'url' => 'https://shop.test/p' . $seq,
    ], $extra);
}
function visits(PDO $db, string $uid): array
{
    $s = $db->prepare('SELECT * FROM visits WHERE visitor_uid = ? ORDER BY id');
    $s->execute([$uid]);
    return $s->fetchAll(PDO::FETCH_ASSOC);
}

// Same browser, same IP, within 30 min → one visit; a resend is acked but not stored twice.
$a = ev('page_view', 'u-a', 600);
$b = ev('page_view', 'u-a', 300);
$r = lc_visits_ingest($db, [$a, $b]);
$r2 = lc_visits_ingest($db, [$b]);
$v = visits($db, 'u-a');
check('one visit for two page views', count($v) === 1 && (int) $v[0]['page_count'] === 2, json_encode($v));
check('resend acked', in_array($b['id'], $r2['accepted'], true));
check('resend not double counted', (int) $db->query("SELECT COUNT(*) FROM visit_page_views")->fetchColumn() === 2);
check('visit starts at first page view', $v[0]['started_at'] === gmdate('Y-m-d H:i:s', intdiv($a['at'], 1000)));

// Duration from page_leave.
lc_visits_ingest($db, [ev('page_leave', 'u-a', 200, ['page_event_id' => $a['id'], 'duration' => 42])]);
$d = $db->prepare('SELECT duration_seconds FROM visit_page_views WHERE event_id = ?');
$d->execute([$a['id']]);
check('page_leave stores duration', (int) $d->fetchColumn() === 42);

// Different IP → new visit, previous closed as ip_change.
lc_visits_ingest($db, [ev('page_view', 'u-a', 100, ['ip' => '198.51.100.7'])]);
$v = visits($db, 'u-a');
check('IP change starts a new visit', count($v) === 2 && $v[0]['end_reason'] === 'ip_change', json_encode(array_column($v, 'end_reason')));

// Same IP, different browser → its own visit.
lc_visits_ingest($db, [ev('page_view', 'u-b', 100, ['ip' => '198.51.100.7'])]);
check('other browser on same IP is a separate visit', count(visits($db, 'u-b')) === 1 && count(visits($db, 'u-a')) === 2);

// IPv6 privacy address rotation inside one /64 → same visit.
lc_visits_ingest($db, [
    ev('page_view', 'u-c', 300, ['ip' => '2001:db8:1:2::aaaa']),
    ev('page_view', 'u-c', 200, ['ip' => '2001:db8:1:2:1234:5678:9abc:def0']),
]);
check('IPv6 same /64 is one visit', count(visits($db, 'u-c')) === 1);
lc_visits_ingest($db, [ev('page_view', 'u-c', 100, ['ip' => '2001:db8:1:3::1'])]);
check('IPv6 other /64 is a new visit', count(visits($db, 'u-c')) === 2);

// 31 min idle → new visit.
lc_visits_ingest($db, [ev('page_view', 'u-d', 3000), ev('page_view', 'u-d', 3000 - 1860)]);
$v = visits($db, 'u-d');
check('30 min idle starts a new visit', count($v) === 2 && $v[0]['end_reason'] === 'idle');

// visit_end then back within a minute (reload) → same visit reopened; later → new visit.
lc_visits_ingest($db, [ev('page_view', 'u-e', 1200), ev('visit_end', 'u-e', 1100, ['reason' => 'socket_gone'])]);
$v = visits($db, 'u-e');
check('visit_end closes the visit', $v[0]['ended_at'] !== null && $v[0]['end_reason'] === 'socket_gone');
lc_visits_ingest($db, [ev('page_view', 'u-e', 1070)]);
$v = visits($db, 'u-e');
check('return within a minute reopens', count($v) === 1 && $v[0]['ended_at'] === null);
lc_visits_ingest($db, [ev('visit_end', 'u-e', 900), ev('page_view', 'u-e', 780)]);
check('return after a minute is a new visit', count(visits($db, 'u-e')) === 2);

// A replayed old visit_end must not close the newer visit.
lc_visits_ingest($db, [ev('visit_end', 'u-e', 1150)]);
$v = visits($db, 'u-e');
check('old visit_end replay leaves the current visit open', $v[1]['ended_at'] === null);

// Sweep closes unreported visits at their last activity; alive reopens a recent timeout.
lc_visits_ingest($db, [ev('page_view', 'u-f', 600)]);
$swept = lc_visits_sweep_stale($db);
$v = visits($db, 'u-f');
check('sweep closes stale visit as timeout', $swept >= 1 && $v[0]['end_reason'] === 'timeout' && $v[0]['ended_at'] === $v[0]['last_seen']);
$touched = lc_visits_mark_alive($db, [1 => ['u-f']]);
$v = visits($db, 'u-f');
check('alive report reopens a fresh timeout', $touched === 1 && $v[0]['ended_at'] === null);

// Alive report keeps Traffic's last_seen fresh, but never for a visitor marked Left.
$db->exec("INSERT INTO visitors (visitor_uid, last_seen, left_site_at) VALUES
    ('t-on', UTC_TIMESTAMP() - INTERVAL 10 MINUTE, NULL),
    ('t-left', UTC_TIMESTAMP() - INTERVAL 10 MINUTE, UTC_TIMESTAMP() - INTERVAL 9 MINUTE)");
$n = lc_visits_touch_visitors_seen($db, [1 => ['t-on', 't-left'], 2 => ['t-on']]);
$age = static function (PDO $db, string $uid): int {
    return (int) $db->query("SELECT TIMESTAMPDIFF(SECOND, last_seen, UTC_TIMESTAMP()) FROM visitors WHERE visitor_uid = " . $db->quote($uid))->fetchColumn();
};
check('alive touches online visitor last_seen', $n === 1 && $age($db, 't-on') < 5);
check('alive leaves a Left visitor alone', $age($db, 't-left') >= 590);

// Bad input is rejected (dropped by sender), not retried forever.
$bad = ['id' => 'badone', 'type' => 'page_view', 'visitor_uid' => '', 'brand_id' => 1];
$r = lc_visits_ingest($db, [$bad, ['id' => 'badtwo', 'type' => 'nope', 'visitor_uid' => 'x', 'brand_id' => 1]]);
check('invalid events rejected', $r['rejected'] === ['badone', 'badtwo'] && $r['accepted'] === []);

// Future / ancient timestamps are clamped.
$fut = ev('page_view', 'u-g', -7200);
lc_visits_ingest($db, [$fut]);
$v = visits($db, 'u-g');
check('future time clamped to now', strtotime($v[0]['started_at'] . ' UTC') <= time() + 1);

// Concurrent writers (Node batch + browser fallback) for one new visitor → one visit.
$procs = [];
for ($i = 0; $i < 6; $i++) {
    $events = [ev('page_view', 'u-race', 10 - $i)];
    $cmd = [PHP_BINARY, __FILE__, 'worker', json_encode($events)];
    $procs[] = proc_open($cmd, [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes[$i]);
}
foreach ($procs as $i => $p) {
    stream_get_contents($pipes[$i][1]);
    $err = stream_get_contents($pipes[$i][2]);
    if ($err !== '') {
        echo $err;
    }
    proc_close($p);
}
$v = visits($db, 'u-race');
check('parallel ingest makes one visit', count($v) === 1 && (int) $v[0]['page_count'] === 6, count($v) . ' visits, pages ' . ($v[0]['page_count'] ?? '?'));

echo $fail ? "\n{$fail} failed\n" : "\nall passed\n";
exit($fail ? 1 : 0);
