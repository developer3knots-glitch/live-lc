<?php
/**
 * Per-visit Traffic rows: visitor_visit_history archiving, against a THROWAWAY database.
 *   LC_TEST_DSN="mysql:host=127.0.0.1;port=3417;dbname=lc_visits_test" php tools/test-visit-history.php
 * Refuses any database whose name does not start with lc_visits_test (drops its tables).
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
        $pdo->exec("SET time_zone = '+00:00'");
    }
    return $pdo;
}

require_once __DIR__ . '/../includes/pageviews/01-part.php';
require_once __DIR__ . '/../includes/pageviews/09-part.php';

$db = lc_db();
$db->exec('DROP TABLE IF EXISTS visitors, visitor_page_views, visitor_visit_history');
$db->exec('CREATE TABLE visitors (id INT AUTO_INCREMENT PRIMARY KEY, created_at DATETIME NULL, last_seen DATETIME NULL)');
$db->exec('CREATE TABLE visitor_page_views (id INT AUTO_INCREMENT PRIMARY KEY, visitor_id INT, brand_id INT, page_url VARCHAR(500), visited_at DATETIME)');
lc_ensure_visitor_presence_schema();

$fail = 0;
function check(string $name, bool $ok, string $detail = ''): void
{
    global $fail;
    echo ($ok ? 'ok   ' : 'FAIL ') . $name . ($ok || $detail === '' ? '' : ' -- ' . $detail) . "\n";
    if (!$ok) {
        $fail++;
    }
}

function ago(int $sec): ?string
{
    return $sec < 0 ? null : gmdate('Y-m-d H:i:s', time() - $sec);
}

function visitor(int $startedAgo, int $seenAgo, int $leftAgo): int
{
    lc_db()->prepare('INSERT INTO visitors (created_at, visit_started_at, last_seen, left_site_at) VALUES (?, ?, ?, ?)')
        ->execute([ago($startedAgo), ago($startedAgo), ago($seenAgo), ago($leftAgo)]);
    return (int) lc_db()->lastInsertId();
}

function row(int $id): array
{
    $s = lc_db()->prepare('SELECT * FROM visitors WHERE id = ?');
    $s->execute([$id]);
    return $s->fetch() ?: [];
}

function history(int $id): array
{
    $s = lc_db()->prepare('SELECT * FROM visitor_visit_history WHERE visitor_id = ? ORDER BY id');
    $s->execute([$id]);
    return $s->fetchAll();
}

// Left 2 minutes ago and comes back: the old visit becomes its own row.
$v = visitor(600, 120, 120);
$oldStart = row($v)['visit_started_at'];
$oldLeft = row($v)['left_site_at'];
$db->prepare('INSERT INTO visitor_page_views (visitor_id, brand_id, page_url, visited_at) VALUES (?, 7, ?, ?)')
    ->execute([$v, 'https://shop.test/pricing', ago(130)]);
lc_mark_visitor_on_site($v);
$h = history($v);
$now = row($v);
check('return after leaving archives the old visit', count($h) === 1, json_encode($h));
check('archived visit keeps its start and end', ($h[0]['started_at'] ?? '') === $oldStart && ($h[0]['ended_at'] ?? '') === $oldLeft, json_encode($h));
check('archived visit has its brand and last page', (int) ($h[0]['brand_id'] ?? 0) === 7 && ($h[0]['page_url'] ?? '') === 'https://shop.test/pricing', json_encode($h));
check('visitor row starts a new visit', $now['visit_started_at'] !== $oldStart && $now['left_site_at'] === null, json_encode($now));
check('visit key changes with the new visit', lc_traffic_visit_clock($v)['visit_key'] !== lc_traffic_visit_key($v, $oldStart));

// Running the same archive again (a concurrent request with the same snapshot) adds nothing.
lc_visit_history_archive($v, ['visit_started_at' => $oldStart, 'left_site_at' => $oldLeft, 'last_seen' => $oldLeft]);
check('duplicate archive is ignored', count(history($v)) === 1);

// Reload the widget saw as a tab close: the reloaded page keeps the visit.
$v = visitor(300, 10, 3);
$start = row($v)['visit_started_at'];
lc_mark_visitor_on_site($v, true);
check('reloaded page keeps the visit', row($v)['visit_started_at'] === $start && history($v) === [] && row($v)['left_site_at'] === null);

// The reload flag does not stretch an old leave: Left 5 min ago is a new visit.
$v = visitor(900, 300, 300);
$start = row($v)['visit_started_at'];
lc_mark_visitor_on_site($v, true);
check('reload after a long leave is a new visit', row($v)['visit_started_at'] !== $start && count(history($v)) === 1);

// Active visitor heartbeat: nothing archived.
$v = visitor(300, 5, -1);
$start = row($v)['visit_started_at'];
lc_mark_visitor_on_site($v);
check('heartbeat keeps the visit', row($v)['visit_started_at'] === $start && history($v) === []);

// Quiet 10 minutes without a leave beacon (reading one page, socket blip): same visit.
$v = visitor(1500, 600, -1);
$start = row($v)['visit_started_at'];
lc_mark_visitor_on_site($v);
check('10 minutes quiet keeps the visit and its clock', row($v)['visit_started_at'] === $start && history($v) === [], json_encode(row($v)));

// Crashed tab (no leave beacon), quiet 40 minutes: old visit ends at last_seen.
$v = visitor(3000, 2400, -1);
$seen = row($v)['last_seen'];
lc_mark_visitor_on_site($v);
$h = history($v);
check('30+ minutes quiet archives the visit ending at last_seen', count($h) === 1 && $h[0]['ended_at'] === $seen, json_encode($h));

// Closed the tab and opened the site again right away: Left ended the visit, new row.
require_once __DIR__ . '/../includes/pageviews/02-part.php';
$v = visitor(86400, 30, -1);
$start = row($v)['visit_started_at'];
lc_mark_visitor_left_site($v, 0, 'tab_closed');
lc_mark_visitor_on_site($v);
$h = history($v);
check('tab closed, back at once: new visit', row($v)['visit_started_at'] !== $start && count($h) === 1 && row($v)['left_reason'] === null, json_encode(row($v)));
check('the ended visit is in the history', ($h[0]['started_at'] ?? '') === $start, json_encode($h));

// Node marked Left (socket gone) and the visitor comes back: also a new visit.
$v = visitor(600, 30, -1);
$start = row($v)['visit_started_at'];
lc_mark_visitor_left_site($v, 0, 'socket_gone');
lc_mark_visitor_on_site($v);
check('socket gone, back: new visit', row($v)['visit_started_at'] !== $start && count(history($v)) === 1);

// Browser close first, Node's socket_gone later: the reason stays tab_closed (and the reverse upgrades).
$v = visitor(600, 30, -1);
lc_mark_visitor_left_site($v, 0, 'tab_closed');
lc_mark_visitor_left_site($v, 0, 'socket_gone');
check('socket_gone does not overwrite tab_closed', row($v)['left_reason'] === 'tab_closed', json_encode(row($v)));
$v = visitor(600, 30, -1);
lc_mark_visitor_left_site($v, 0, 'socket_gone');
lc_mark_visitor_left_site($v, 0, 'site_left');
check('a later browser close upgrades socket_gone', row($v)['left_reason'] === 'site_left', json_encode(row($v)));

// lc_mark_visitor_visit_started (first hit of a brand-new visitor) archives anything before it.
$v = visitor(1200, 400, 400);
$start = row($v)['visit_started_at'];
lc_mark_visitor_visit_started($v);
$h = history($v);
check('visit_started archives the previous visit', count($h) === 1 && $h[0]['started_at'] === $start, json_encode($h));

// Three visits in a row: two history rows plus the live one.
$v = visitor(3000, 2400, 2400);
lc_mark_visitor_on_site($v);
$db->prepare('UPDATE visitors SET visit_started_at = ?, left_site_at = ?, last_seen = ? WHERE id = ?')->execute([ago(1800), ago(1500), ago(1500), $v]);
lc_mark_visitor_on_site($v);
check('each return adds one history row', count(history($v)) === 2, json_encode(history($v)));

// Back after two weeks with no leave beacon. widget-init / geo bump last_seen
// earlier in the same request, so only visit_seen_at shows the silence.
$v = visitor(14 * 86400, 14 * 86400 - 600, -1);
$db->prepare('UPDATE visitors SET visit_seen_at = last_seen, last_seen = UTC_TIMESTAMP() WHERE id = ?')->execute([$v]);
$before = row($v);
lc_mark_visitor_on_site($v);
$h = history($v);
check('back after weeks (last_seen already bumped): new visit', row($v)['visit_started_at'] !== $before['visit_started_at'], json_encode(row($v)));
check('the weeks-old visit ends at its last sign, not now', count($h) === 1 && $h[0]['ended_at'] === $before['visit_seen_at'], json_encode($h));

// Same, for a row from before visit_seen_at existed: the old start decides.
$v = visitor(3 * 86400, 0, -1);
$start = row($v)['visit_started_at'];
lc_mark_visitor_on_site($v);
check('legacy row with fresh last_seen but a days-old start: new visit', row($v)['visit_started_at'] !== $start);

// The Traffic API history query, run as written in api/agent-traffic.php.
$src = (string) file_get_contents(__DIR__ . '/../api/agent-traffic.php');
if (preg_match('/\$histStmt = \$db->prepare\("(.+?)"\);/s', $src, $m)) {
    foreach (['visitor_uid VARCHAR(80)', 'name VARCHAR(80)', 'email VARCHAR(80)', 'ip_address VARCHAR(45)', 'ipv4_address VARCHAR(45)', 'country VARCHAR(80)', 'user_agent VARCHAR(255)', 'page_url VARCHAR(500)'] as $col) {
        $db->exec('ALTER TABLE visitors ADD COLUMN ' . $col . ' NULL');
    }
    $db->exec('DROP TABLE IF EXISTS brands');
    $db->exec('CREATE TABLE brands (id INT PRIMARY KEY, account_id INT, name VARCHAR(80), brand_key VARCHAR(40))');
    $db->exec("INSERT INTO brands VALUES (7, 1, 'Shop', 'shop')");
    $first = history((int) $db->query('SELECT MIN(visitor_id) FROM visitor_visit_history')->fetchColumn())[0];
    $db->prepare("UPDATE visitors SET name = 'Ali' WHERE id = ?")->execute([$first['visitor_id']]);
    $leftSec = 86400;
    foreach ([
        'brand' => ['brand_id = ?', [7], '', []],
        'account + search' => ['brand_id IN (SELECT id FROM brands WHERE account_id = ?)', [1], ' AND (v.name LIKE ? OR v.email LIKE ? OR v.ip_address LIKE ? OR v.country LIKE ? OR v.page_url LIKE ?)', array_fill(0, 5, '%Ali%')],
    ] as $label => [$brandSql, $brandParams, $searchSql, $searchParams]) {
        $sql = str_replace(['{$brandSql}', '{$leftSec}', '{$searchSql}'], [$brandSql, (string) $leftSec, $searchSql], $m[1]);
        try {
            $st = $db->prepare($sql);
            $st->execute(array_merge($brandParams, $searchParams));
            $rows = $st->fetchAll();
            check("traffic history query ($label)", count($rows) === 1 && (int) $rows[0]['archived_visit_id'] === (int) $first['id'] && $rows[0]['brand_name'] === 'Shop', json_encode($rows));
        } catch (Throwable $e) {
            check("traffic history query ($label)", false, $e->getMessage());
        }
    }
} else {
    check('traffic history query found in api/agent-traffic.php', false);
}

// Mobile data: same browser on a new IP stays the same visitor and visit.
require_once __DIR__ . '/../includes/security/01-part.php';
require_once __DIR__ . '/../includes/ip-resume/01-part.php';
$db->exec('DROP TABLE IF EXISTS visitor_ip_history');
$db->exec('CREATE TABLE visitor_ip_history (id INT AUTO_INCREMENT PRIMARY KEY, visitor_id INT, ip_address VARCHAR(45), first_seen DATETIME, last_seen DATETIME, UNIQUE KEY (visitor_id, ip_address))');
$v = visitor(900, 5, -1);
$db->prepare("UPDATE visitors SET visitor_uid = 'v_mobile', ip_address = '39.45.10.20' WHERE id = ?")->execute([$v]);
$start = row($v)['visit_started_at'];
$bind = lc_visitor_for_current_ip(row($v), 'v_mobile', '111.88.1.2', true);
lc_mark_visitor_on_site($v);
$ips = $db->query('SELECT ip_address FROM visitor_ip_history WHERE visitor_id = ' . $v . ' ORDER BY ip_address')->fetchAll(PDO::FETCH_COLUMN);
check('IP change keeps the uid and row', !$bind['rotated'] && $bind['visitor_uid'] === 'v_mobile' && (int) $bind['visitor']['id'] === $v, json_encode($bind));
check('IP change makes the new IP current', row($v)['ip_address'] === '111.88.1.2' && row($v)['ipv4_address'] === '111.88.1.2', json_encode(row($v)));
check('both IPs are in the history', $ips === ['111.88.1.2', '39.45.10.20'], json_encode($ips));
check('IP change keeps the visit clock', row($v)['visit_started_at'] === $start && history($v) === []);

// Node's alive report keeps a live visit going but cannot revive a days-old one.
require_once __DIR__ . '/../includes/visits.php';
$live = visitor(600, 30, -1);
$asleep = visitor(5 * 86400, 5 * 86400, -1);
$db->prepare("UPDATE visitors SET visitor_uid = CONCAT('v_alive_', id), visit_seen_at = last_seen WHERE id IN (?, ?)")->execute([$live, $asleep]);
$staleSeen = row($asleep)['visit_seen_at'];
lc_visits_touch_visitors_seen($db, [0 => ['v_alive_' . $live, 'v_alive_' . $asleep]]);
check('alive report extends a live visit', strtotime(row($live)['visit_seen_at'] . ' UTC') >= time() - 5, json_encode(row($live)));
check('alive report does not revive a sleeping tab', row($asleep)['visit_seen_at'] === $staleSeen && strtotime(row($asleep)['last_seen'] . ' UTC') >= time() - 5, json_encode(row($asleep)));
$start = row($asleep)['visit_started_at'];
lc_mark_visitor_on_site($asleep);
check('the woken tab starts a new visit', row($asleep)['visit_started_at'] !== $start);

echo $fail === 0 ? "\nall passed\n" : "\n$fail failed\n";
exit($fail === 0 ? 0 : 1);
