/* assets/js/admin-chat/presence/normalize-parts/02-normalize.js — part 2 of normalize.js.splitting */
    /** Last WS presence per cid — open/supervise seed (HTTP Minimized must not win). */
    var wsPresenceByCid = {};

    function preferVisitorPresence(local, server) {
        var keptLocal = normalizeVisitorPresence(local);
        var keptServer = normalizeVisitorPresence(server);
        if (!keptLocal) return keptServer || null;
        if (!keptServer) return keptLocal;
        var localLeft = presenceMeansLeft(keptLocal);
        var serverLeft = presenceMeansLeft(keptServer);
        var localTs = presenceStamp(keptLocal);
        var serverTs = presenceStamp(keptServer);
        // DB on-site beats a local Left only when it is newer (visitor came back).
        // Both stamps are the visitor's clock; DB can lag a fresh WS Left.
        if (localLeft && !serverLeft) return (localTs && serverTs <= localTs) ? keptLocal : keptServer;
        if (!localLeft && serverLeft && localTs >= serverTs) return keptLocal;
        // Active/Tab/Minimized are WS-owned. HTTP engagement (stale widget_open)
        // must never stomp a live local status — that caused Minimized flashing.
        if (!localLeft && !serverLeft) return keptLocal;
        if (localTs > serverTs) return keptLocal;
        return keptServer;
    }
