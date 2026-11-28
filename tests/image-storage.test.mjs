import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { File } from 'node:buffer';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { packageImage } from '../scripts/package-image.mjs';

const scope = 'https://example.test/nested/project/';
const endpoint = scope + 'images/omarchy.erofs';
const bytes = Uint8Array.from({ length: 55 }, (_, i) => i);
const workerCode = await readFile(new URL('../sw.js', import.meta.url), 'utf8');

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'omarchy-storage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'input');
  await writeFile(input, bytes);
  const m = await packageImage(input, dir, path.join(dir, 'manifest.json'), { partSize: 16, blockSize: 8 });
  const parts = await Promise.all(m.parts.map(async (p) => new File([await readFile(path.join(dir, p.name))], p.name)));
  return { m, parts };
}

function mockWorker(m, remote, tabs = []) {
  const listeners = {};
  let remoteReads = 0;
  const fetch = async (input, init) => {
    const url = new URL(input.url ?? input);
    if (url.href === scope + 'image-manifest.json') return m ? Response.json(m) : new Response('', { status: 404 });
    if (url.href === endpoint) return remote?.(input, init) || new Response('', { status: 404 });
    if (url.origin === 'https://parts.test') {
      remoteReads++;
      return remote(input, init);
    }
    return remote?.(input, init) || new Response('page', { headers: { 'Content-Type': 'text/html' } });
  };
  vm.runInNewContext(workerCode, {
    self: {
      registration: { scope }, clients: { matchAll: async () => tabs },
      addEventListener: (name, listener) => { listeners[name] = listener; }
    },
    fetch, Headers, Response, URL, ReadableStream, crypto: webcrypto, Blob, Uint8Array, MessageChannel, setTimeout, clearTimeout
  });
  return {
    get remoteReads() { return remoteReads; },
    read(range, method = 'GET', url = endpoint) {
      let result;
      const headers = range ? { Range: range } : {};
      listeners.fetch({ request: new Request(url, { method, headers }), respondWith: (r) => { result = r; } });
      return result;
    },
    async select(source) {
      let task, result;
      listeners.message({
        data: { type: 'omarchy-set-image', source }, ports: [{ postMessage: (r) => { result = r; } }],
        waitUntil: (r) => { task = r; }
      });
      await task;
      return result;
    }
  };
}

test('the first compact disk range reuses its cache and retries a temporary failure once', async () => {
  const url = scope + 'images/demo-' + 'a'.repeat(64) + '.erofs';
  for (const cause of ['unavailable', 'offline', 'missing']) {
    const calls = [];
    const worker = mockWorker(null, (request, options) => {
      calls.push([request.headers.get('Range'), options.cache]);
      if (cause === 'missing') return new Response(null, { status: 404 });
      if (calls.length === 1) {
        if (cause === 'offline') throw new TypeError('Connection was lost');
        return new Response(null, { status: 503 });
      }
      return new Response(bytes, { status: 206, headers: { 'Content-Range': 'bytes 0-54/55' } });
    });
    const response = await worker.read('bytes=0-54', 'GET', url);
    if (cause === 'missing') {
      assert.equal(response.status, 404);
      assert.equal(calls.length, 1);
    } else {
      assert.equal(response.status, 206);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
      assert.deepEqual(calls, [['bytes=0-54', 'default'], ['bytes=0-54', 'reload']]);
    }
  }
});

test('a compact image keeps its validator when Pages changes the origin ETag', async (t) => {
  const { m } = await fixture(t);
  const url = scope + 'images/demo-' + m.sha256 + '.erofs';
  let originETag = '"first-deployment"';
  const w = mockWorker(null, (request) => {
    const range = request.headers.has('Range');
    const headers = new Headers({ ETag: originETag });
    if (range) headers.set('Content-Range', 'bytes 0-0/' + bytes.length);
    return new Response(range ? bytes.subarray(0, 1) : bytes, { status: range ? 206 : 200, headers });
  });
  const full = await w.read(null, 'GET', url);
  assert.equal(full.status, 200);
  assert.ok(full.headers.get('ETag')?.includes(m.sha256));
  originETag = '"second-deployment"';
  const partial = await w.read('bytes=0-0', 'GET', url);
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('ETag'), full.headers.get('ETag'));
  const unrelated = await w.read(null, 'GET', scope + 'images/demo.erofs');
  assert.equal(unrelated.headers.get('ETag'), originETag);
});

test('local files, ranges, digest validation, and isolation under a Pages subpath', async (t) => {
  const { m, parts } = await fixture(t);
  const w = mockWorker(m);
  const head = await w.read(null, 'HEAD');
  assert.equal(head.headers.get('Content-Length'), '55');
  assert.equal(head.headers.get('ETag'), '"' + m.sha256 + '"');
  assert.equal((await w.read('bytes=0-0')).status, 503);
  assert.equal((await w.select({ files: parts.slice(1) })).ok, false);
  assert.equal((await w.select({ files: parts.reverse() })).ok, true);
  for (const [range, start, end] of [['bytes=0-0', 0, 0], ['bytes=13-19', 13, 19], ['bytes=-6', 49, 54], ['bytes=49-', 49, 54], ['bytes=49-999', 49, 54], [null, 0, 54]]) {
    const response = await w.read(range);
    assert.equal(response.status, range ? 206 : 200);
    if (range) assert.equal(response.headers.get('Content-Range'), 'bytes ' + start + '-' + end + '/55');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(start, end + 1));
  }
  for (const range of ['bytes=55-', 'bytes=1-0', 'bytes=-0', 'bytes=1-2,5-7']) {
    const response = await w.read(range);
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('Content-Range'), 'bytes */55');
  }
  assert.equal((await w.select({ files: [new File([bytes], 'disk.erofs')] })).ok, true);
  assert.equal((await w.read('bytes=5-6')).status, 206);
  assert.equal((await w.select({ files: [new File([new Uint8Array(55)], 'wrong.erofs')] })).ok, true);
  const corrupt = await w.read('bytes=0-7');
  assert.equal(corrupt.status, 503);
  assert.match(await corrupt.text(), /integrity/);
  const page = await w.read(null, 'GET', scope + 'index.html');
  assert.equal(page.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
  assert.equal(page.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
});

test('CORS range source reads exact blocks, verifies data, and shares overlapping requests', async (t) => {
  const { m, parts } = await fixture(t);
  const w = mockWorker(m, async (input, init) => {
    const name = new URL(input).pathname.split('/').pop();
    const file = parts.find((p) => p.name === name);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
    assert.equal(init.mode, 'cors');
    assert.equal(init.credentials, 'omit');
    return new Response(file.slice(Number(start), Number(end) + 1), { status: 206 });
  });
  assert.equal((await w.select({ base: 'https://parts.test/disk' })).ok, true);
  const [a, b] = await Promise.all([w.read('bytes=13-17'), w.read('bytes=14-16')]);
  assert.deepEqual(new Uint8Array(await a.arrayBuffer()), bytes.slice(13, 18));
  assert.deepEqual(new Uint8Array(await b.arrayBuffer()), bytes.slice(14, 17));
  assert.equal(w.remoteReads, 2);
  assert.equal((await w.read('bytes=15-15')).status, 206);
  assert.equal(w.remoteReads, 2);
});

test('worker recovers the file selection from a surviving tab and passes through a native dev image', async (t) => {
  const { m } = await fixture(t);
  // Node's MessagePort clones File as Blob on some releases. A full image only needs size.
  const full = { postMessage: (msg, ports) => {
    assert.equal(msg.type, 'omarchy-discover-image');
    ports[0].postMessage({ files: [new File([bytes], 'disk.erofs')] });
    ports[0].close();
  } };
  const recovered = mockWorker(m, undefined, [full]);
  assert.equal((await recovered.read('bytes=0-0')).status, 206);
  const direct = mockWorker(null, (input) => new Response('local', { status: input.headers.has('Range') ? 206 : 200 }));
  assert.equal(await (await direct.read('bytes=0-4')).text(), 'local');
});
