    $visitors = [];
    $supervisedIds = [];
    if (function_exists('lc_ensure_supervisors_schema')) {
        lc_ensure_supervisors_schema();
        try {
            $supStmt = $db->prepare('
                SELECT conversation_id
                FROM conversation_supervisors
                WHERE agent_id = ? AND dismissed_at IS NULL
            ');
            $supStmt->execute([(int) $agent['id']]);
            foreach ($supStmt->fetchAll(PDO::FETCH_COLUMN) as $supConvId) {
                $supervisedIds[(int) $supConvId] = true;
            }
        } catch (Throwable $e) {
            $supervisedIds = [];
        }
    }
    foreach ($rows as $row) {
        $rowIp = trim((string) ($row['visitor_ip'] ?? ''));
        $rowBlocked = false;
        foreach ([
            $row['visitor_ip'] ?? '',
            $row['visitor_ipv4'] ?? '',
            $row['conversation_client_ip'] ?? '',
        ] as $candidateIp) {
            $candidateIp = trim((string) $candidateIp);
            if ($candidateIp !== '' && !empty($blockedSet[$candidateIp])) {
                $rowBlocked = true;
                break;
            }
        }
        if ($rowBlocked) {
            continue;
        }

        $convStatus = (string) ($row['conversation_status'] ?? '');
        $since = (int) ($row['seconds_since_seen'] ?? 999999);
        $leftSite = !empty($row['left_site_at']);
        $pageVisible = (int) ($row['page_visible'] ?? 1) === 1;
        $tabHidden = false;
        if ($convStatus === 'waiting') {
            $status = 'queued';
        } elseif ($convStatus === 'active') {
            $status = 'chatting';
        } elseif (!$leftSite && $since <= $onlineSec) {
            // Background tab / switched app is still on the site — never drop the visit.
            $status = 'browsing';
            $tabHidden = !$pageVisible;
        } else {
            $status = 'left';
        }

        // Another device on this IP is its own visit: link its chat, never borrow its status.
        $rowBrand = $trafficBrandId($row);
        $ipBrandKey = ($rowIp !== '' && $rowBrand > 0) ? ($rowIp . ':' . $rowBrand) : '';
        $mirrorChat = false;
        $sharedChat = null;

        if ($countryFilter !== '' && lc_traffic_country_bucket((string) ($row['visitor_country'] ?? '')) !== $countryFilter) {
            continue;
        }

        $onSite = $status !== 'left';
        if ($onSite) {
            $counts['all']++;
        }
        if (isset($counts[$status])) {
            $counts[$status]++;
        }
        if ($tab === 'all') {
            if (!$onSite) {
                continue;
            }
        } elseif ($status !== $tab) {
            continue;
        }

        $name = trim((string) ($row['visitor_name'] ?? ''));
        if ($name === '') {
            $name = 'Visitor';
        }

        $openPage = 0;
        $onSite = $status !== 'left';
        // This visit only. A return (new visit_started_at) starts the clock again.
        $startedRaw = trim((string) ($row['visit_started_at'] ?? ''));
        $startedTs = $startedRaw !== '' ? strtotime($startedRaw . ' UTC') : false;
        $endTs = time();
        // Chat still open but the visitor closed the site: clock stops at the leave.
        $visitorGone = $onSite && $status !== 'browsing' && ($leftSite || $since > $onlineSec);
        if (!$onSite || $visitorGone) {
            $endRaw = !empty($row['left_site_at']) ? (string) $row['left_site_at'] : (string) ($row['last_seen'] ?? '');
            $parsedEnd = $endRaw !== '' ? strtotime($endRaw . ' UTC') : false;
            if ($parsedEnd !== false) {
                $endTs = $parsedEnd;
            }
        }
        $archivedVisitId = (int) ($row['archived_visit_id'] ?? 0);
        if ($startedTs !== false && $archivedVisitId > 0) {
            $timeSec = max(0, $endTs - $startedTs);
        } elseif ($startedTs !== false) {
            $visitorIdForBurst = (int) ($row['visitor_id'] ?? 0);
            if ($visitorIdForBurst > 0 && isset($visitBursts[$visitorIdForBurst]) && $visitBursts[$visitorIdForBurst] > $startedTs + 300) {
                $startedTs = $visitBursts[$visitorIdForBurst];
                try {
                    $db->prepare('UPDATE visitors SET visit_started_at = ? WHERE id = ?')
                        ->execute([gmdate('Y-m-d H:i:s', $startedTs), $visitorIdForBurst]);
                } catch (Throwable $e) {
                }
            }
            $timeSec = max(0, $endTs - $startedTs);
            // Hung tabs can pulse for a day without ever sending Left. Cap the
            // browsing clock and rewrite visit_started so Traffic is not stuck
            // on "20h" forever.
            if ($status === 'browsing' && $timeSec > 21600) {
                $freshStart = isset($visitBursts[$visitorIdForBurst])
                    ? (int) $visitBursts[$visitorIdForBurst]
                    : max($startedTs, $endTs - max(60, $since));
                if ($freshStart > $startedTs + 300) {
                    $startedTs = $freshStart;
                    $timeSec = max(0, $endTs - $startedTs);
                    try {
                        $db->prepare('UPDATE visitors SET visit_started_at = ? WHERE id = ?')
                            ->execute([gmdate('Y-m-d H:i:s', $startedTs), $visitorIdForBurst]);
                    } catch (Throwable $e) {
                    }
                } else {
                    $timeSec = 21600;
                }
            }
        } else {
            $timeSec = $onSite ? $openPage : 0;
        }

        $pageUrl = (string) ($row['page_url'] ?: ($row['chat_page_url'] ?? ''));
        $pagePath = $pageUrl;
        $parsed = $pageUrl !== '' ? parse_url($pageUrl) : false;
        if (is_array($parsed) && !empty($parsed['path'])) {
            $pagePath = $parsed['path'];
            if (!empty($parsed['query'])) {
                $pagePath .= '?' . $parsed['query'];
            }
        }

        $country = (string) ($row['visitor_country'] ?? '');
        $countryCode = '';
        if (preg_match('/\(([A-Z]{2})\)\s*$/', $country, $m)) {
            $countryCode = $m[1];
        } elseif ($country !== '' && function_exists('lc_country_code_from_label')) {
            $countryCode = lc_country_code_from_label($country);
        }

        $activity = 'Left website';
        if ($status === 'queued') {
            $activity = 'Incoming chat';
        } elseif ($status === 'chatting') {
            $activity = $visitorGone ? 'Chatting (left website)' : 'Chatting';
        } elseif ($status === 'browsing') {
            $activity = $tabHidden ? 'Browsing (tab in background)' : 'Browsing';
        }

        $device = function_exists('lc_parse_user_agent')
            ? lc_parse_user_agent((string) ($row['visitor_user_agent'] ?? ''))
            : [
                'device' => 'Unknown',
                'os' => 'Unknown',
                'browser' => 'Unknown',
                'label' => 'Unknown',
                'raw' => '',
            ];

        $resolvedBrandId = (int) ($row['conversation_brand_id'] ?? 0);
        $resolvedBrandKey = (string) ($row['brand_key'] ?? '');
        if ($resolvedBrandId < 1) {
            $pageBrand = $pageBrandByVisitor[(int) ($row['visitor_id'] ?? 0)] ?? null;
            if ($pageBrand) {
                $resolvedBrandId = (int) $pageBrand['id'];
                if ($resolvedBrandKey === '') {
                    $resolvedBrandKey = (string) $pageBrand['key'];
                }
            }
        }

        $ip = trim((string) ($row['visitor_ip'] ?? ''));
        if (function_exists('lc_valid_public_ipv4')) {
            $preferV4 = lc_valid_public_ipv4((string) ($row['visitor_ipv4'] ?? ''))
                ?: lc_valid_public_ipv4($ip)
                ?: lc_valid_public_ipv4((string) ($row['conversation_client_ip'] ?? ''));
            if ($preferV4) {
                $ip = $preferV4;
            }
        }
        $ipBlocked = $ip !== '' && !empty($blockedSet[$ip]);
