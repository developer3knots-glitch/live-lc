/* assets/js/lc-time/01-lc-time.js — part 1 of lc-time.js */
/**
 * LiveChat — UTC timestamps → local display with LiveChat-style relative time.
 * Expects ISO-8601 UTC (…Z) from the API. Legacy MySQL strings are treated as UTC.
 */
(function (global) {
    'use strict';

    var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var fixedTimezone = (typeof global.LC_ADMIN_TIMEZONE === 'string' && global.LC_ADMIN_TIMEZONE) ? global.LC_ADMIN_TIMEZONE : '';
    // Admin pages: "x ago" labels show the full date and time instead (relative goes to the tooltip).
    var fullTimeOnly = global.LC_ADMIN_FULL_TIME === true;
    var registry = new Set();
    var tickTimer = null;
    var scriptSrc = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) || '';
    // Server clock minus this device's clock. Stored times come from the server, so
    // every label is shifted onto the viewer's clock (a fresh message reads "Just now").
    var clockOffsetMs = 0;

    function nowMs() {
        return Date.now() + clockOffsetMs;
    }

    function nowIso() {
        return new Date(nowMs()).toISOString();
    }

    function toViewer(date) {
        return clockOffsetMs ? new Date(date.getTime() - clockOffsetMs) : date;
    }

    function parseTimestamp(value) {
        if (value == null || value === '') {
            return null;
        }
        if (value instanceof Date) {
            return isNaN(value.getTime()) ? null : value;
        }
        if (typeof value === 'number') {
            var ms = value < 1e12 ? value * 1000 : value;
            var numDate = new Date(ms);
            return isNaN(numDate.getTime()) ? null : numDate;
        }

        var s = String(value).trim();
        if (!s) {
            return null;
        }

        if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
            var isoDate = new Date(s);
            return isNaN(isoDate.getTime()) ? null : isoDate;
        }

        if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) {
            var legacy = new Date(s.replace(' ', 'T') + 'Z');
            return isNaN(legacy.getTime()) ? null : legacy;
        }

        var fallback = new Date(s);
        return isNaN(fallback.getTime()) ? null : fallback;
    }

    function toIso(value) {
        var d = parseTimestamp(value);
        return d ? d.toISOString() : '';
    }

    function formatAbsolute(value) {
        var date = parseTimestamp(value);
        return date ? absoluteLabel(toViewer(date)) : '';
    }

    function absoluteLabel(date) {
        if (fixedTimezone) {
            try {
                return date.toLocaleString(undefined, {
                    timeZone: fixedTimezone,
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                    hour12: true
                });
            } catch (e) {}
        }
        var day = String(date.getDate()).padStart(2, '0');
        var month = MONTHS[date.getMonth()];
        var year = date.getFullYear();
        var hours = date.getHours();
        var ampm = hours >= 12 ? 'PM' : 'AM';
        hours = hours % 12 || 12;
        var mins = String(date.getMinutes()).padStart(2, '0');
        return day + ' ' + month + ' ' + year + ', ' + hours + ':' + mins + ' ' + ampm;
    }

    function formatClock(value) {
        var parsed = parseTimestamp(value);
        if (!parsed) {
            return '';
        }
        var date = toViewer(parsed);
        if (fixedTimezone) {
            try {
                return date.toLocaleString(undefined, {
                    timeZone: fixedTimezone,
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: true
                });
            } catch (e) {}
        }
        var day = String(date.getDate()).padStart(2, '0');
        var month = MONTHS[date.getMonth()];
        var year = date.getFullYear();
        var hours = date.getHours();
        var ampm = hours >= 12 ? 'PM' : 'AM';
        hours = hours % 12 || 12;
        var mins = String(date.getMinutes()).padStart(2, '0');
        var secs = String(date.getSeconds()).padStart(2, '0');
        return day + ' ' + month + ' ' + year + ', ' + hours + ':' + mins + ':' + secs + ' ' + ampm;
    }

    function formatRelative(value) {
        return fullTimeOnly ? formatClock(value) : relativeLabel(value);
    }

    function relativeLabel(value) {
        var date = parseTimestamp(value);
        if (!date) {
            return '';
        }

        var diffMs = nowMs() - date.getTime();
        if (diffMs < 0) {
            // A message from the future means the saved offset is stale (server clock was fixed).
            if (diffMs < -60000) {
                requestClockResync();
            }
            return 'Just now';
        }

        var sec = Math.floor(diffMs / 1000);
        if (sec < 60) {
            return 'Just now';
        }

        var min = Math.floor(sec / 60);
        if (min < 60) {
            return min + ' min ago';
        }

        var hr = Math.floor(min / 60);
        if (hr < 24) {
            return hr + ' hr ago';
        }

        var days = Math.floor(hr / 24);
        if (days < 7) {
            return days + (days === 1 ? ' day ago' : ' days ago');
        }

        return absoluteLabel(toViewer(date));
    }

    function formatLocalTime(value) {
        var parsed = parseTimestamp(value);
        if (!parsed) {
            return '';
        }
        var date = toViewer(parsed);
        var opts = { hour: '2-digit', minute: '2-digit' };
        if (fixedTimezone) { opts.timeZone = fixedTimezone; }
        return date.toLocaleTimeString([], opts);
    }

    /** [year, month, day] of a moment in the admin timezone (else this device's). */
    function calendarDay(date) {
        if (fixedTimezone) {
            try {
                var key = date.toLocaleDateString('en-CA', { timeZone: fixedTimezone, year: 'numeric', month: '2-digit', day: '2-digit' });
                var m = /(\d{4})-(\d{2})-(\d{2})/.exec(key);
                if (m) {
                    return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
                }
            } catch (e) {}
        }
        return [date.getFullYear(), date.getMonth() + 1, date.getDate()];
    }

    function formatDateLabel(value) {
        var parsed = parseTimestamp(value);
        if (!parsed) {
            return '';
        }
        var date = toViewer(parsed);
        var now = new Date();
        var today = calendarDay(now);
        var msgDay = calendarDay(date);
        var diff = Math.round((Date.UTC(today[0], today[1] - 1, today[2]) - Date.UTC(msgDay[0], msgDay[1] - 1, msgDay[2])) / 86400000);
        if (diff === 0) {
            return 'Today';
        }
        if (diff === 1) {
            return 'Yesterday';
        }
        var opts = {
            month: 'short',
            day: 'numeric',
            year: msgDay[0] !== today[0] ? 'numeric' : undefined
        };
        if (fixedTimezone) { opts.timeZone = fixedTimezone; }
        return date.toLocaleDateString([], opts);
    }

    function refreshElement(el) {
        var ts = el.getAttribute('data-timestamp');
        if (!ts) {
            return;
        }
        var mode = el.getAttribute('data-time-mode') || 'relative';
        if (mode === 'absolute') {
            el.textContent = formatAbsolute(ts);
        } else if (mode === 'clock') {
            el.textContent = formatClock(ts);
        } else if (mode === 'local-time') {
            el.textContent = formatLocalTime(ts);
        } else {
            el.textContent = formatRelative(ts);
        }
        if (fullTimeOnly && mode !== 'local-time') {
            var ago = relativeLabel(ts);
            if (el.getAttribute('title') !== ago) {
                el.setAttribute('title', ago);
            }
        }
    }

    function refreshAll() {
        registry.forEach(refreshElement);
    }
