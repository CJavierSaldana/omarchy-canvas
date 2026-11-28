import assert from 'node:assert/strict';
import test from 'node:test';
import { isPhone, rememberReload, resumeAfterReload } from '../src/launch-policy.mjs';

test('phones wait for a tap in either orientation, computers and tablets start automatically', () => {
  for (const userAgent of ['iPhone; CPU iPhone OS', 'Linux; Android 16; Pixel Mobile Safari']) {
    assert.equal(isPhone({ userAgent }), true);
  }
  assert.equal(isPhone({ userAgent: '', userAgentData: { mobile: true } }), true);
  for (const userAgent of ['Macintosh; Intel Mac OS X', 'Windows NT', 'Linux x86_64', 'iPad', 'Android 15; Tablet']) {
    assert.equal(isPhone({ userAgent, maxTouchPoints: 10 }), false);
  }
});

test('a tap survives only an intended, recent reload of the same launch URL', () => {
  const map = new Map();
  const store = { getItem: (k) => map.get(k), setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
  assert.equal(rememberReload(store, '/demo', 1000), true);
  assert.equal(resumeAfterReload(store, '/full', 'reload', 2000), false);
  assert.equal(resumeAfterReload(store, '/demo', 'reload', 2000), true);
  assert.equal(resumeAfterReload(store, '/demo', 'reload', 2000), false);
  rememberReload(store, '/demo', 1000);
  assert.equal(resumeAfterReload(store, '/demo', 'navigate', 2000), false);
  rememberReload(store, '/demo', 1000);
  assert.equal(resumeAfterReload(store, '/demo', 'reload', 122000), false);
  assert.equal(rememberReload(undefined, '/demo', 1000), false);
});
