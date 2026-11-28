import assert from 'node:assert/strict';
import test from 'node:test';
import { buildIssueURL } from '../src/issue-report.mjs';

test('the GitHub issue link preserves failure text with URL punctuation and Unicode', () => {
  const detail = 'EGL error: surface #2 & sortie café → 外部';
  const url = buildIssueURL({
    message: 'Hyprland ended (status 134).',
    details: '\u001b[31m' + detail + '\u001b[0m',
  });

  assert.ok(url instanceof URL);
  // Read the serialized URL as the browser will receive it.
  const opened = new URL(url.href);
  assert.equal(opened.origin, 'https://github.com');
  assert.equal(opened.pathname, '/CJavierSaldana/omarchy-canvas/issues/new');
  assert.equal(opened.hash, '');
  assert.match(opened.searchParams.get('title'), /134/);
  const body = opened.searchParams.get('body');
  assert.ok(body.includes(detail));
  assert.doesNotMatch(body, /\u001b|\[(?:31|0)m/);
});

test('the report records the failed stage, guest settings and cause', () => {
  const stage = 'Waiting for the desktop wallpaper';
  const elapsed = '2 min 08 s';
  const userAgent = 'Mozilla/5.0 (X11; Linux aarch64) Firefox/160.0';
  const cause = 'Out of memory: Killed process 315 (quickshell)';
  const body = buildIssueURL({
    message: 'Hyprland ended (status 134).', stage, elapsed, userAgent,
    modes: ['diagnostics', 'single'], build: '51bdf7b',
    cpus: 2, memoryMiB: 1536, graphics: '+virgl', details: cause,
  }).searchParams.get('body');

  for (const value of ['134', stage, elapsed, userAgent, '51bdf7b', 'diagnostics', 'single', '+virgl', cause]) {
    assert.ok(body.includes(value), 'missing report field: ' + value);
  }
  assert.match(body, /(?:CPU[^\n\d]{0,20}2\b|\b2[^\n\d]{0,20}CPU)/i);
  assert.match(body, /1536/);
});

test('early failures still have a usable title and body without runtime details', () => {
  const url = buildIssueURL({});
  for (const key of ['title', 'body']) {
    const value = url.searchParams.get(key);
    assert.ok(value?.trim());
    assert.doesNotMatch(value, /\b(?:undefined|NaN|null)\b/);
  }
});

test('private URLs in errors and guest output are omitted from the draft', () => {
  const privateURL = 'https://files.example.invalid/image?token=private-test-value#temporary';
  const url = buildIssueURL({
    message: 'Could not load ' + privateURL,
    details: 'Download failed for ' + privateURL,
  });
  for (const key of ['title', 'body']) {
    assert.doesNotMatch(url.searchParams.get(key), /files\.example|private-test-value|temporary/);
  }
});

test('a long log fits in the encoded URL and preserves the cause among routine messages', () => {
  const noise = Array.from({ length: 350 }, (_, i) => 'Checking desktop output #' + i + '… ✓').join('\n');
  const warnings = Array.from({ length: 15 }, (_, i) =>
    'Failed to load optional output extension ' + i + ' ' + '画面更新'.repeat(50)).join('\n');
  const backtrace = Array.from({ length: 25 }, (_, i) => '#' + i + ' render_frame ' + '输出→'.repeat(60)).join('\n');
  const cause = 'what(): Resource temporarily unavailable';
  const url = buildIssueURL({
    message: 'Hyprland ended (status 134). ' + '出力✓'.repeat(250),
    stage: 'Starting the compositor ' + 'é'.repeat(200),
    userAgent: 'Firefox/160 ' + '表示'.repeat(100),
    details: [noise, warnings, cause, backtrace, noise].join('\n'),
  });
  assert.ok(url.href.length <= 3500, 'encoded length: ' + url.href.length);
  assert.ok(url.searchParams.get('body').includes(cause));
});
