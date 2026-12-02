    // Assign / inbox AFTER the bubble (and after reopen event already sent)
    if (function_exists('lc_realtime_defer')) {
        lc_realtime_defer(static function () use ($conversationId, $publishStatus, $publishReopened, $publishIncoming, $msgPayload, $messageId): void {
            try {
                try {
                    lc_clear_typing($conversationId, 'visitor');
                } catch (Throwable $eClear) {
                }
                $db = lc_db();
                $alertIncoming = $publishIncoming;
                $statusRow = $db->query("SELECT status, agent_id FROM conversations WHERE id = {$conversationId}")->fetch(PDO::FETCH_ASSOC) ?: [];
                $status = (string) ($statusRow['status'] ?? $publishStatus);
                $assignedAgentId = (int) ($statusRow['agent_id'] ?? 0);
                if ($status === 'closed') {
                    $db->prepare("UPDATE conversations SET status = 'waiting', agent_id = NULL, closed_at = NULL, last_message_at = NOW() WHERE id = ?")
                        ->execute([$conversationId]);
                    $status = 'waiting';
                    $assignedAgentId = 0;
                    $alertIncoming = true;
                    if (function_exists('lc_realtime_publish_conversation_event')) {
                        lc_realtime_publish_conversation_event($conversationId, 'conversation.updated', [
                            'status' => 'waiting',
                            'agent_id' => 0,
                            'reopened_by' => 'visitor',
                        ]);
                    }
                }
                // Stay Unassigned / Connecting — agent Assigns manually (no auto-join on visitor hi).
                if (function_exists('lc_realtime_publish_conversation_event')) {
                    // Refresh status for agents. Active must keep real agent_id —
                    // null was coerced to 0 on the client and yanked chats off My chats.
                    if (!$publishReopened || $status !== 'waiting') {
                        $statusPayload = [
                            'status' => $status,
                            'reopened_by' => $publishReopened ? 'visitor' : null,
                        ];
                        if ($status === 'waiting') {
                            $statusPayload['agent_id'] = 0;
                        } elseif ($assignedAgentId > 0) {
                            $statusPayload['agent_id'] = $assignedAgentId;
                        }
                        lc_realtime_publish_conversation_event($conversationId, 'conversation.updated', $statusPayload);
                    }
                    $inboxPayload = $msgPayload;
                    if (!$alertIncoming && $status === 'active') {
                        $inboxPayload['alert'] = 'message';
                    }
                    lc_realtime_publish_conversation_event($conversationId, 'message.new', $inboxPayload, [
                        'inbox_only' => true,
                    ]);
                }
                if ($alertIncoming && function_exists('lc_realtime_publish_incoming_chat')) {
                    lc_realtime_publish_incoming_chat($conversationId, [
                        'continued' => $publishReopened,
                        'allow_active' => true,
                    ]);
                } elseif (!$alertIncoming && $status === 'active') {
                    if (!function_exists('lc_web_push_on_visitor_message')) {
                        $pushFile = __DIR__ . '/../includes/web-push.php';
                        if (is_file($pushFile)) {
                            require_once $pushFile;
                        }
                    }
                    if (function_exists('lc_web_push_on_visitor_message')) {
                        lc_web_push_on_visitor_message($conversationId, $messageId);
                    }
                }
            } catch (Throwable $e) {
            }
        });
    } else {
        // No auto-assign on visitor send — queue stays waiting until agent Assigns.
        if (function_exists('lc_realtime_publish_conversation_event')) {
            if (!$reopened || $status !== 'waiting') {
                $liveAgentId = (int) ($conv['agent_id'] ?? 0);
                $statusPayload = [
                    'status' => $status,
                    'reopened_by' => $reopened ? 'visitor' : null,
                ];
                if ($status === 'waiting') {
                    $statusPayload['agent_id'] = 0;
                } elseif ($liveAgentId > 0) {
                    $statusPayload['agent_id'] = $liveAgentId;
                }
                lc_realtime_publish_conversation_event($conversationId, 'conversation.updated', $statusPayload);
            }
            $inboxPayload = $msgPayload;
            if (!$publishIncoming && $status === 'active') {
                $inboxPayload['alert'] = 'message';
            }
            lc_realtime_publish_conversation_event($conversationId, 'message.new', $inboxPayload, [
                'inbox_only' => true,
            ]);
        }
        if ($publishIncoming && function_exists('lc_realtime_publish_incoming_chat')) {
            lc_realtime_publish_incoming_chat($conversationId, [
                'continued' => $reopened,
                'allow_active' => true,
            ]);
        } elseif (!$publishIncoming && $status === 'active') {
            if (!function_exists('lc_web_push_on_visitor_message')) {
                $pushFile = __DIR__ . '/../includes/web-push.php';
                if (is_file($pushFile)) {
                    require_once $pushFile;
                }
            }
            if (function_exists('lc_web_push_on_visitor_message')) {
                lc_web_push_on_visitor_message($conversationId, $messageId);
            }
        }
    }

    lc_json([
        'success' => true,
        'message_id' => $messageId,
        'status' => $publishStatus,
        'reopened' => $reopened,
    ]);
} catch (Throwable $e) {
    lc_json(['success' => false, 'error' => 'Server error'], 500);
}
