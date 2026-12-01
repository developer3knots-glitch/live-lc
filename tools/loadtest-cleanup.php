<?php
/**
 * Remove a load-test workspace created by realtime/server/test/load-fullstack.js.
 *
 *   php tools/loadtest-cleanup.php --company="LC Loadtest 1201-1730"            # dry run: counts only
 *   php tools/loadtest-cleanup.php --company="LC Loadtest 1201-1730" --apply    # delete
 *   (--account=<id> works too)
 *
 * Refuses any account whose company name does not start with "LC Loadtest".
 */
if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require_once __DIR__ . '/../includes/db.php';

$opts = getopt('', ['account:', 'company:', 'apply']);
$accountId = (int) ($opts['account'] ?? 0);
$apply = array_key_exists('apply', $opts);
$db = lc_db();
if ($accountId < 1 && !empty($opts['company'])) {
    $byName = $db->prepare('SELECT id FROM accounts WHERE company_name = ? LIMIT 1');
    $byName->execute([(string) $opts['company']]);
    $accountId = (int) $byName->fetchColumn();
}
if ($accountId < 1) {
    fwrite(STDERR, "usage: php tools/loadtest-cleanup.php (--account=<id> | --company=\"LC Loadtest ...\") [--apply]\n");
    exit(2);
}

$acc = $db->prepare('SELECT id, company_name, slug FROM accounts WHERE id = ? LIMIT 1');
$acc->execute([$accountId]);
$account = $acc->fetch();
if (!$account) {
    fwrite(STDERR, "account {$accountId} not found\n");
    exit(1);
}
if (stripos((string) $account['company_name'], 'LC Loadtest') !== 0) {
    fwrite(STDERR, "refusing: account {$accountId} is \"{$account['company_name']}\", not a load-test workspace\n");
    exit(1);
}

$ids = static function (string $sql, array $params) use ($db): array {
    $st = $db->prepare($sql);
    $st->execute($params);
    return array_map('intval', $st->fetchAll(PDO::FETCH_COLUMN));
};

// Test staff share the owner's "lcload-<run>-" email prefix. Admins that were split
// into their own workspace (lc_ensure_agent_workspace) are found through it too.
$ownerEmail = (string) $db->query('SELECT email FROM agents WHERE id = ' . (int) $db->query("SELECT owner_agent_id FROM accounts WHERE id = {$accountId}")->fetchColumn())->fetchColumn();
if (!preg_match('/^(lcload-[a-f0-9]+-)\d+@example\.com$/', $ownerEmail, $pm)) {
    fwrite(STDERR, "refusing: owner email \"{$ownerEmail}\" is not a load-test address\n");
    exit(1);
}
$agentIds = $ids("SELECT id FROM agents WHERE email LIKE ? AND email LIKE '%@example.com'", [$pm[1] . '%']);
$accountIds = [$accountId];
if ($agentIds) {
    $accountIds = array_values(array_unique(array_merge($accountIds, $ids(
        'SELECT id FROM accounts WHERE owner_agent_id IN (' . implode(',', $agentIds) . ')', []
    ))));
}
$accIn = implode(',', $accountIds);
$foreign = $ids("SELECT id FROM agents WHERE account_id IN ({$accIn}) AND email NOT LIKE ?", [$pm[1] . '%']);
if ($foreign) {
    fwrite(STDERR, 'refusing: workspaces contain non-test agents ' . implode(',', $foreign) . "\n");
    exit(1);
}
$brandIds = $ids("SELECT id FROM brands WHERE account_id IN ({$accIn})", []);
$convIds = [];
$visitorIds = [];
if ($brandIds) {
    $in = implode(',', $brandIds);
    $convIds = $ids("SELECT id FROM conversations WHERE brand_id IN ({$in})", []);
    // Only visitors that never chatted with another brand.
    $visitorIds = $ids("
        SELECT DISTINCT c.visitor_id FROM conversations c
        WHERE c.brand_id IN ({$in})
          AND NOT EXISTS (SELECT 1 FROM conversations o WHERE o.visitor_id = c.visitor_id AND (o.brand_id IS NULL OR o.brand_id NOT IN ({$in})))
    ", []);
}
$messageIds = [];
if ($convIds) {
    foreach (array_chunk($convIds, 1000) as $chunk) {
        $messageIds = array_merge($messageIds, $ids('SELECT id FROM messages WHERE conversation_id IN (' . implode(',', $chunk) . ')', []));
    }
}

echo "account {$accountId} \"{$account['company_name']}\" ({$account['slug']}) + " . (count($accountIds) - 1) . " split-off admin workspaces\n";
printf("brands=%d agents=%d conversations=%d visitors=%d messages=%d\n",
    count($brandIds), count($agentIds), count($convIds), count($visitorIds), count($messageIds));

$columns = $db->query("
    SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND COLUMN_NAME IN ('message_id','conversation_id','visitor_id','agent_id','brand_id','account_id')
")->fetchAll();
$byColumn = [];
foreach ($columns as $c) {
    $byColumn[$c['COLUMN_NAME']][] = $c['TABLE_NAME'];
}

$core = ['accounts', 'brands', 'agents', 'visitors', 'conversations', 'messages'];
$plan = [];
$add = static function (string $table, string $col, array $list) use (&$plan): void {
    if ($list) {
        $plan[] = [$table, $col, $list];
    }
};
foreach (['message_id' => $messageIds, 'conversation_id' => $convIds, 'visitor_id' => $visitorIds,
          'agent_id' => $agentIds, 'brand_id' => $brandIds, 'account_id' => $accountIds] as $col => $list) {
    foreach ($byColumn[$col] ?? [] as $table) {
        if (in_array($table, $core, true)) {
            continue;
        }
        $add($table, $col, $list);
    }
}
$add('messages', 'conversation_id', $convIds);
$add('conversations', 'id', $convIds);
$add('visitors', 'id', $visitorIds);
$add('agents', 'id', $agentIds);
$add('brands', 'id', $brandIds);
$add('accounts', 'id', $accountIds);

$total = 0;
foreach ($plan as [$table, $col, $list]) {
    $n = 0;
    foreach (array_chunk($list, 1000) as $chunk) {
        $where = "`{$col}` IN (" . implode(',', $chunk) . ')';
        if ($apply) {
            $n += $db->exec("DELETE FROM `{$table}` WHERE {$where}");
        } else {
            $n += (int) $db->query("SELECT COUNT(*) FROM `{$table}` WHERE {$where}")->fetchColumn();
        }
    }
    if ($n > 0) {
        printf("  %-32s %-16s %6d\n", $table, $col, $n);
    }
    $total += $n;
}
echo ($apply ? "deleted" : "would delete") . " {$total} rows" . ($apply ? '' : ' (dry run, add --apply)') . "\n";
