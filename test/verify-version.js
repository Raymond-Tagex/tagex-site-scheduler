#!/usr/bin/env node
// The version shown in the header (index.html #appVersion) is package.json's "version".
// Raymond, 7 Dec 2026: the app must carry a version number. One number in two places drifts,
// so this fails the moment they differ -- bump both with every release.
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const m = html.match(/<span id="appVersion"[^>]*>v([^<]+)<\/span>/);
const shown = m ? m[1].trim() : null;
let bad = 0;
const t = (name, ok, detail) => { if (!ok) bad++; console.log((ok ? '  \x1b[32mpass\x1b[0m  ' : '  \x1b[31mFAIL\x1b[0m  ') + name + (ok ? '' : '\n          ' + detail)); };
t('the header shows a version', !!shown, 'no <span id="appVersion">v…</span> in public/index.html');
t('package.json has a semantic version', /^\d+\.\d+\.\d+$/.test(pkg || ''), 'got ' + pkg);
t('they are the same number', shown === pkg, 'header v' + shown + ', package.json ' + pkg);
console.log('\n' + (bad ? '\x1b[31m\x1b[1m  ' + bad + ' FAILED\x1b[0m' : '  3 passed'));
process.exit(bad ? 1 : 0);
