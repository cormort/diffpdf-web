import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const html = readFileSync(resolve('index.html'), 'utf8');
const sw = readFileSync(resolve('sw.js'), 'utf8');
const manifestRaw = readFileSync(resolve('manifest.webmanifest'), 'utf8');
const readme = readFileSync(resolve('README.md'), 'utf8');

test('index.html declares strict CSP with worker-src and object-src none', () => {
  const m = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  assert.ok(m, 'CSP meta tag must exist');
  const csp = m[1];
  assert.match(csp, /default-src\s+'self'/);
  assert.match(csp, /object-src\s+'none'/);
  assert.match(csp, /worker-src\s+'self'\s+blob:/);
  assert.match(csp, /base-uri\s+'self'/);
});

test('all external library CDN scripts and modulepreload links carry SHA-384 SRI and crossorigin=anonymous', () => {
  const extScripts = [...html.matchAll(/<script\b[^>]*\bsrc="(https:\/\/[^"]+)"[^>]*>/gi)];
  const libScripts = extScripts.filter(m => !m[1].includes('googletagmanager.com'));
  assert.equal(libScripts.length, 3, 'Expected 3 library CDN scripts (jspdf, xlsx, mammoth)');

  for (const m of libScripts) {
    const tag = m[0];
    assert.match(tag, /\bintegrity="sha384-[A-Za-z0-9+/=]{64}"/, `Missing SHA-384 SRI on ${m[1]}`);
    assert.match(tag, /\bcrossorigin="anonymous"/, `Missing crossorigin=anonymous on ${m[1]}`);
  }

  const preloads = [...html.matchAll(/<link\b[^>]*rel="modulepreload"[^>]*>/gi)];
  assert.ok(preloads.length >= 1, 'Expected modulepreload for pdf.js');
  for (const m of preloads) {
    assert.match(m[0], /\bintegrity="sha384-[A-Za-z0-9+/=]{64}"/);
    assert.match(m[0], /\bcrossorigin="anonymous"/);
  }
});

test('every DOM ID referenced via $(...) in js/app.js and js/viewer.js exists in index.html', () => {
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  for (const file of ['js/app.js', 'js/viewer.js']) {
    const src = readFileSync(resolve(file), 'utf8');
    const refs = [...src.matchAll(/\$\(\s*'([^']+)'\s*\)/g)].map(m => m[1]);
    for (const id of refs) {
      assert.ok(htmlIds.has(id), `DOM id "#${id}" referenced in ${file} is missing in index.html`);
    }
  }
});

test('PWA manifest.webmanifest is valid and contains required install fields', () => {
  const m = JSON.parse(manifestRaw);
  assert.equal(m.name, 'DiffPDF Web');
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url, './');
  assert.match(html, /<link\s+rel="manifest"\s+href="\.\/manifest\.webmanifest"/);
});

test('Service Worker caches every module in js/ and explicitly bypasses Google Analytics', () => {
  const jsFiles = readdirSync(resolve('js')).filter(f => f.endsWith('.js'));
  for (const f of jsFiles) {
    assert.ok(sw.includes(`./js/${f}`), `sw.js APP_SHELL must cache ./js/${f}`);
  }
  assert.match(sw, /googletagmanager\.com/);
  assert.match(sw, /google-analytics\.com/);
});

test('README.md correctly maps 逐字 (Characters) and 逐詞 (Words) and documents test command', () => {
  assert.match(readme, /逐字（Characters）/);
  assert.match(readme, /逐詞（Words）/);
  assert.match(readme, /node --test/);
});

test('pdf.js and its worker are served from this site, preloaded with matching SRI, and cached offline', async () => {
  const { createHash } = await import('node:crypto');
  const app = readFileSync(resolve('js/app.js'), 'utf8');
  assert.doesNotMatch(app, /https?:\/\/[^'"]*pdfjs-dist/, 'pdf.js must not load from a CDN');
  for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
    assert.ok(app.includes(`../vendor/pdfjs/${f}`), `app.js must load vendor/pdfjs/${f}`);
    assert.ok(sw.includes(`./vendor/pdfjs/${f}`), `sw.js must cache vendor/pdfjs/${f}`);
  }
  const sri = 'sha384-' + createHash('sha384').update(readFileSync(resolve('vendor/pdfjs/pdf.min.mjs'))).digest('base64');
  assert.match(html, new RegExp(`href="\\./vendor/pdfjs/pdf\\.min\\.mjs" integrity="${sri.replace(/[+/]/g, '\\$&')}"`));
});
