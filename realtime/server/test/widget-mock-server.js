'use strict';

/**
 * Dev harness: serves the real widget against stubbed APIs so entry screens can be
 * checked in a browser without PHP/MySQL.
 *
 *   node test/widget-mock-server.js [port]
 *   http://127.0.0.1:PORT/page/<build>/<scenario>
 *     build:    new (widget/embed-app.js) | old (git HEAD version)
 *     scenario: new | rotated | rotated-late | offline | prechat | comes-online
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..', '..');
const PORT = parseInt(process.argv[2] || process.env.PORT || '8765', 10);

let oldApp = null;
function oldEmbedApp() {
  if (oldApp === null) {
    oldApp = execSync('git show HEAD:widget/embed-app.js', { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
  }
  return oldApp;
}

function lcRealtimeBundle() {
  const dir = path.join(ROOT, 'assets', 'js', 'lc-realtime');
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'modules.json'), 'utf8'));
  return (m.modules || m).map(function (x) { return fs.readFileSync(path.join(dir, typeof x === 'string' ? x : x.file), 'utf8'); }).join('\n');
}

const pageServedAt = {};

function agentsFor(scenario) {
  if (scenario === 'offline') return 0;
  // comes-online: away at first, an agent logs in 5s after the page loads.
  if (scenario === 'comes-online') return (Date.now() - (pageServedAt[scenario] || 0)) > 5000 ? 1 : 0;
  return 1;
}

function settingsFor(scenario, uid) {
  return {
    success: true,
    visitor_uid: uid,
    visitor_uid_rotated: scenario === 'rotated',
    agents_online: agentsFor(scenario),
    settings: {
      site_name: 'American Books Wizard',
      widget_color: '#b3122e',
      welcome_message: '',
      offline_message: '',
      prechat_form_enabled: scenario === 'prechat' ? 1 : 0,
    },
    realtime: { mode: 'poll', wsUrl: '', backupPollMs: 0 },
  };
}

function json(res, body, delay) {
  setTimeout(function () {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body));
  }, delay || 0);
}

function page(build, scenario) {
  const site = 'http://127.0.0.1:' + PORT + '/s/' + build + '/' + scenario;
  return '<!doctype html><html><head><meta charset="utf-8"><title>' + build + ' / ' + scenario + '</title></head>' +
    '<body style="font-family:sans-serif;background:#0d1b3e;color:#fff;min-height:100vh;margin:0;padding:24px">' +
    '<h2>Widget entry screen — build: ' + build + ', scenario: ' + scenario + '</h2>' +
    '<script>try{sessionStorage.clear();localStorage.clear();localStorage.setItem("lc_debug","1")}catch(e){}</script>' +
    // window.__lcSeq: what the visitor could actually see, sampled every 30ms after the boot shield lifts.
    '<script>(function(){var $=function(i){return document.getElementById(i)};var vis=function(e){return !!e&&!e.hidden&&getComputedStyle(e).display!=="none"};' +
    'var seq=window.__lcSeq=[];var t0=Date.now();var iv=setInterval(function(){var r=$("lc-widget-root");if(!r||r.classList.contains("lcw-booting"))return;' +
    'var p=$("lc-panel-prechat");var s=vis($("lc-idle-intro"))?"IDLE":vis($("lc-panel-ended"))?"ENDED":vis(p)?(p.classList.contains("is-away")?"AWAY":"PRECHAT"):vis($("lc-panel-compose"))?"COMPOSER":vis($("lc-panel-messages"))?"MESSAGES-ONLY":"BLANK";' +
    'var role=($("lc-panel-agent-role")||{}).textContent||"";var k=s+"|"+role;if(!seq.length||seq[seq.length-1].k!==k)seq.push({k:k,ms:Date.now()-t0})},30);setTimeout(function(){clearInterval(iv)},9000)})();</script>' +
    '<script src="' + site + '/widget/embed-app.js" data-site="' + site + '" data-brand="demo" charset="utf-8"></script>' +
    '</body></html>';
}

const server = http.createServer(function (req, res) {
  const url = new URL(req.url, 'http://x');
  let m = url.pathname.match(/^\/page\/(new|old)\/([a-z-]+)\/?$/);
  if (m) {
    pageServedAt[m[2]] = Date.now();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(page(m[1], m[2]));
    return;
  }
  m = url.pathname.match(/^\/s\/(new|old)\/([a-z-]+)(\/.*)$/);
  if (!m) { res.writeHead(404); res.end(); return; }
  const build = m[1];
  const scenario = m[2];
  const rest = m[3];
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' });
    res.end();
    return;
  }
  let body = '';
  req.on('data', function (c) { body += c; });
  req.on('end', function () {
    const uid = 'v_mock_' + scenario;
    if (rest === '/widget/embed-app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(build === 'old' ? oldEmbedApp() : fs.readFileSync(path.join(ROOT, 'widget', 'embed-app.js'), 'utf8'));
      return;
    }
    if (rest.indexOf('/assets/js/lc-realtime') === 0) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(lcRealtimeBundle());
      return;
    }
    if (rest.indexOf('/api/') === 0) {
      const name = rest.slice(5);
      if (name === 'widget-access.php') return json(res, { success: true, allowed: true });
      if (name === 'widget-init.php') {
        let p = {};
        try { p = JSON.parse(body || '{}'); } catch (e) { /* ignore */ }
        if (p.settings_only) return json(res, settingsFor(scenario, uid), 150);
        return json(res, { success: true, conversation_id: 9001, chat_token: 'tok', status: 'waiting', agent: null, messages: [], visitor_uid: uid });
      }
      if (name === 'visitor-pageview.php') {
        // rotated-late: the page-view answer arrives after the first routing with a new identity.
        if (scenario === 'rotated-late') return json(res, { success: true, visitor_uid: uid + '_r', visitor_uid_rotated: true }, 1200);
        return json(res, { success: true, visitor_uid: uid, visitor_uid_rotated: scenario === 'rotated' });
      }
      if (name === 'realtime-token.php') return json(res, { success: false });
      return json(res, { success: true });
    }
    const file = path.join(ROOT, rest.replace(/\?.*$/, ''));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const ext = path.extname(file);
    const type = ext === '.css' ? 'text/css' : ext === '.js' ? 'application/javascript' : ext === '.svg' ? 'image/svg+xml' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
});

server.listen(PORT, '127.0.0.1', function () {
  console.log('widget mock on http://127.0.0.1:' + PORT + '/page/new/new');
});
