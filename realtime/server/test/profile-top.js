'use strict';

/** Print top self-time functions from the newest test/profiles/*.cpuprofile. */
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, 'profiles');
const files = fs.readdirSync(dir).filter(function (f) { return f.endsWith('.cpuprofile'); })
  .map(function (f) { return { f: f, t: fs.statSync(path.join(dir, f)).mtimeMs }; })
  .sort(function (a, b) { return b.t - a.t; });
if (!files.length) {
  console.log('no profiles in ' + dir);
  process.exit(1);
}
const prof = JSON.parse(fs.readFileSync(path.join(dir, files[0].f), 'utf8'));
const byId = new Map();
prof.nodes.forEach(function (n) { byId.set(n.id, n); });
const self = new Map();
const deltas = prof.timeDeltas || [];
prof.samples.forEach(function (id, i) {
  const n = byId.get(id);
  const cf = n.callFrame;
  const key = (cf.functionName || '(anonymous)') + ' ' + path.basename(cf.url || '') + ':' + (cf.lineNumber + 1);
  self.set(key, (self.get(key) || 0) + (deltas[i] || 0));
});
let total = 0;
self.forEach(function (v) { total += v; });
const rows = Array.from(self.entries()).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 25);
console.log('profile ' + files[0].f + ' total ' + Math.round(total / 1000) + 'ms');
rows.forEach(function (r) {
  console.log((Math.round(r[1] / 1000) + 'ms').padStart(8) + '  ' + (r[1] / total * 100).toFixed(1).padStart(5) + '%  ' + r[0]);
});
