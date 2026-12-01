<?php
/**
 * Shadow-mode check: legacy page views (visitor_page_views) vs the new
 * durable pipeline (visit_page_views), per hour and brand.
 *
 *   php tools/visits-shadow-report.php [hours=24] [brand_id]
 *
 * Both tables are written in UTC (db.php sets time_zone +00:00).
 * "new_only" > 0 is expected (legacy drops views behind rate limits / failed
 * requests); "legacy_only" > 0 means the new pipeline is missing views.
 */
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
require_once __DIR__ . '/../includes/functions.php';
require_once __DIR__ . '/../includes/visits.php';

$hours = max(1, min(24 * 14, (int) ($argv[1] ?? 24)));
$brandId = (int) ($argv[2] ?? 0);
$db = lc_db();
lc_visits_ensure_schema($db);

$brandSql = $brandId > 0 ? ' AND brand_id = ' . $brandId : '';
$since = gmdate('Y-m-d H:00:00', time() - ($hours - 1) * 3600);

$rows = [];
$legacy = $db->prepare("
    SELECT brand_id, DATE_FORMAT(visited_at, '%Y-%m-%d %H:00') AS h,
           COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS visitors
    FROM visitor_page_views
    WHERE visited_at >= ? {$brandSql}
    GROUP BY brand_id, h
");
$legacy->execute([$since]);
foreach ($legacy->fetchAll(PDO::FETCH_ASSOC) as $r) {
    $rows[$r['brand_id'] . '|' . $r['h']] = [
        'brand' => (int) $r['brand_id'], 'hour' => $r['h'],
        'legacy_views' => (int) $r['views'], 'legacy_visitors' => (int) $r['visitors'],
        'new_views' => 0, 'new_visits' => 0, 'new_visitors' => 0,
    ];
}
$fresh = $db->prepare("
    SELECT pv.brand_id, DATE_FORMAT(pv.viewed_at, '%Y-%m-%d %H:00') AS h,
           COUNT(*) AS views, COUNT(DISTINCT pv.visit_id) AS visits, COUNT(DISTINCT v.visitor_uid) AS visitors
    FROM visit_page_views pv
    JOIN visits v ON v.id = pv.visit_id
    WHERE pv.viewed_at >= ? " . ($brandId > 0 ? ' AND pv.brand_id = ' . $brandId : '') . "
    GROUP BY pv.brand_id, h
");
$fresh->execute([$since]);
foreach ($fresh->fetchAll(PDO::FETCH_ASSOC) as $r) {
    $key = $r['brand_id'] . '|' . $r['h'];
    if (!isset($rows[$key])) {
        $rows[$key] = [
            'brand' => (int) $r['brand_id'], 'hour' => $r['h'],
            'legacy_views' => 0, 'legacy_visitors' => 0,
        ];
    }
    $rows[$key]['new_views'] = (int) $r['views'];
    $rows[$key]['new_visits'] = (int) $r['visits'];
    $rows[$key]['new_visitors'] = (int) $r['visitors'];
}
uasort($rows, static function ($a, $b) {
    return [$a['brand'], $a['hour']] <=> [$b['brand'], $b['hour']];
});

printf("%-6s %-17s %13s %10s %15s %16s %11s\n", 'brand', 'hour (UTC)', 'legacy_views', 'new_views', 'legacy_visitors', 'new_uid_visitors', 'new_visits');
$tot = ['legacy_views' => 0, 'new_views' => 0, 'new_visits' => 0];
foreach ($rows as $r) {
    printf("%-6d %-17s %13d %10d %15d %16d %11d\n", $r['brand'], $r['hour'], $r['legacy_views'], $r['new_views'],
        $r['legacy_visitors'], $r['new_visitors'], $r['new_visits']);
    foreach ($tot as $k => $_) {
        $tot[$k] += $r[$k];
    }
}
printf("\nTotal: legacy views %d, new views %d (%+d), new visits %d\n", $tot['legacy_views'], $tot['new_views'],
    $tot['new_views'] - $tot['legacy_views'], $tot['new_visits']);

$open = $db->query("SELECT COUNT(*) FROM visits WHERE ended_at IS NULL" . $brandSql)->fetchColumn();
$reasons = $db->prepare("SELECT COALESCE(end_reason, 'open') AS r, COUNT(*) AS n FROM visits WHERE started_at >= ? {$brandSql} GROUP BY r");
$reasons->execute([$since]);
echo "Open visits now: {$open}\nVisit endings in window: ";
echo implode(', ', array_map(static function ($r) {
    return $r['r'] . '=' . $r['n'];
}, $reasons->fetchAll(PDO::FETCH_ASSOC))) . "\n";
