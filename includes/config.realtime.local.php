<?php
/**
 * Live aaPanel: WebSocket on same host via Nginx /lc-realtime → Node :6001
 */
return [
    'mode' => 'ws',
    'ws_url' => 'wss://livechat.360cloud.site/lc-realtime',
    'publish_url' => 'https://livechat.360cloud.site/lc-realtime/publish',
    'secret' => 'local-dev-realtime-secret',
];