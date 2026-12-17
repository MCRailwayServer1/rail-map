import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('train-list source icons use a single in-repo Lucide SVG sprite', () => {
  const spritePath = path.join(ROOT, 'worker', 'public', 'icons.svg');
  assert.ok(fs.existsSync(spritePath), 'worker/public/icons.svg must exist');
  const sprite = fs.readFileSync(spritePath, 'utf8');

  for (const id of ['crosshair', 'route', 'radar', 'locate-fixed']) {
    const symbolRe = new RegExp(`<symbol\\s+id="${id}"\\s+viewBox="0 0 24 24"[\\s\\S]*?</symbol>`);
    assert.match(sprite, symbolRe, `sprite must define ${id} symbol`);
  }
  assert.equal((sprite.match(/<symbol\b/g) || []).length, 4, 'sprite must only define the four source icons');
  const spriteMarkup = sprite.replace(/<!--[\s\S]*?-->/g, '').replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, '');
  assert.ok(!/href\s*=|xlink:href|https?:\/\//.test(spriteMarkup), 'sprite must not reference external assets');
});

test('train list renders source icons while detail-card labels stay textual', () => {
  const app = read('worker/public/app.js');

  assert.ok(app.includes("if (tr.hybridStatus === 'observation_lost') return { id: 'radar', label: '観測途絶中' };"));
  assert.ok(app.includes("if (tr.hybridCorrected) return { id: 'crosshair', label: '観測補正済み推定' };"));
  assert.ok(app.includes("return { id: 'route', label: '従来推定' };"));
  assert.ok(app.includes("id: 'locate-fixed'"));
  assert.ok(app.includes('function trainSourceBadgeIconHtml(tr)'));
  assert.ok(app.includes('<use href="/icons.svg#${info.id}"></use>'));
  assert.ok(app.includes('role="img" aria-label="${label}" title="${label}"'));
  assert.ok(app.includes('const badge = trainSourceBadgeIconHtml(t);'));

  // Detail-card templates keep using the existing textual label helper.
  assert.ok(app.includes("const sourceLabel = trainSourceBadgeText(tr);"));
  assert.ok(app.includes(`<span class="jr-source-badge estimate">\${escHtml(trainSourceBadgeText(tr))}</span>`));
  assert.ok(app.includes(`<span class="jr-source-badge actual \${tr.partial ? 'partial' : ''}">\${escHtml(sourceLabel)}</span>`));
  assert.ok(app.includes("function trainSourceBadgeText(tr) {"));

  const css = read('worker/public/style.css');
  assert.match(css, /\.jr-source-icon\s*\{[^}]*width:\s*15px;[^}]*height:\s*15px;/s);
  assert.match(css, /\.jr-source-badge\.badge-icon\s*\{/);
});

test('Lucide license and attribution notices are preserved in app and notices', () => {
  const html = read('worker/public/index.html');
  assert.ok(html.includes('/icons.svg'));
  assert.ok(html.includes('src="/app.js?v=48"'));
  assert.ok(html.includes('href="/style.css?v=30"'));
  assert.ok(html.includes('Lucide Icons'));
  assert.ok(html.includes('ISC License'));
  assert.ok(html.includes('Copyright (c) 2026 Lucide Icons and Contributors'));
  assert.ok(html.includes('Copyright (c) 2013-present Cole Bemis'));
  assert.ok(html.includes('Minecraft Transit Railway (MTR) 4.0.5'), 'existing attribution must remain');

  const notices = read('THIRD_PARTY_NOTICES.md');
  assert.ok(notices.includes('Lucide Icons (`worker/public/icons.svg`)'));
  assert.ok(notices.includes('ISC License'));
  assert.ok(notices.includes('Copyright (c) 2026 Lucide Icons and Contributors'));
  assert.ok(notices.includes('Copyright (c) 2013-present Cole Bemis'));
  assert.ok(notices.includes('Minecraft Transit Railway (MTR)'), 'existing notice must remain');
});
