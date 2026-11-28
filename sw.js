// The image endpoint and all local requests are relative to this Pages project.
const scope = new URL(self.registration.scope);
const imageURL = new URL('images/omarchy.erofs', scope);
const manifestURL = new URL('image-manifest.json', scope);
let manifestPromise;
let selected;
let discovery;
const blockCache = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

function manifest() {
  if (!manifestPromise) {
    manifestPromise = fetch(manifestURL, { cache: 'no-cache' }).then(async (res) => {
      if (res.status === 404) return null;
      if (!res.ok) throw new Error('Could not load the image manifest (' + res.status + ').');
      const m = await res.json();
      if (m.version !== 1 || !Number.isSafeInteger(m.size) || m.size <= 0 ||
          !Number.isSafeInteger(m.blockSize) || m.blockSize <= 0 ||
          !Number.isSafeInteger(m.partSize) || m.partSize < m.blockSize || m.partSize % m.blockSize ||
          m.blockHashes?.length !== Math.ceil(m.size / m.blockSize) ||
          m.parts?.length !== Math.ceil(m.size / m.partSize) ||
          !m.parts.every((part, index) => /^[\w.-]+$/.test(part.name) &&
            part.size === Math.min(m.partSize, m.size - index * m.partSize))) {
        throw new Error('The image manifest is invalid.');
      }
      return m;
    }).catch((error) => { manifestPromise = undefined; throw error; });
  }
  return manifestPromise;
}

function validateSource(candidate, m) {
  if (!m) throw new Error('The local image requires image-manifest.json.');
  if (typeof candidate?.base === 'string') {
    const base = new URL(candidate.base);
    if (base.protocol !== 'https:' && !(base.origin === scope.origin && base.protocol === 'http:')) {
      throw new Error('Use an HTTPS directory for the image parts.');
    }
    if (base.username || base.password || base.search || base.hash) throw new Error('Use a plain directory URL.');
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    return { base: base.href };
  }
  const files = candidate?.files;
  if (!Array.isArray(files) || !files.every((file) => file instanceof Blob)) {
    throw new Error('Select the EROFS image or all its release parts.');
  }
  if (files.length === 1 && files[0].size === m.size) return { full: files[0] };
  const byName = new Map(files.map((file) => [file.name, file]));
  if (byName.size !== m.parts.length || files.length !== m.parts.length ||
      m.parts.some((part) => byName.get(part.name)?.size !== part.size)) {
    throw new Error('Select all ' + m.parts.length + ' image parts together, or the complete ' + m.name + ' file.');
  }
  return { files: byName };
}

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'omarchy-set-image') return;
  event.waitUntil((async () => {
    try {
      // A page can stay open while the first image release is published.
      if (!await manifest()) manifestPromise = undefined;
      selected = validateSource(event.data.source, await manifest());
      blockCache.clear();
      event.ports[0]?.postMessage({ ok: true });
    } catch (error) {
      event.ports[0]?.postMessage({ ok: false, error: error.message });
    }
  })());
});

function askTab(client) {
  const channel = new MessageChannel();
  return new Promise((resolve) => {
    function finish(value) {
      clearTimeout(timer);
      channel.port1.close();
      resolve(value);
    }
    const timer = setTimeout(() => finish(null), 1500);
    channel.port1.onmessage = ({ data }) => finish(data);
    try { client.postMessage({ type: 'omarchy-discover-image' }, [channel.port2]); }
    catch { finish(null); }
  });
}

async function sourceFor(m) {
  if (selected) return selected;
  if (!discovery) {
    discovery = (async () => {
      const clients = await self.clients.matchAll({ type: 'window' });
      const sources = await Promise.all(clients.map(askTab));
      for (const saved of sources) {
        if (saved) return validateSource(saved, m);
      }
      return m.assetBase ? validateSource({ base: m.assetBase }, m) : null;
    })();
  }
  const restored = await discovery;
  // A user can select files while the other tabs respond.
  return selected || restored;
}

function readRange(header, size) {
  if (header === null) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  let start;
  let end;
  if (match[1]) {
    start = Number(match[1]);
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  } else {
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) return null;
  return { start, end, partial: true };
}

async function loadBlock(m, source, index) {
  const start = index * m.blockSize;
  const length = Math.min(m.blockSize, m.size - start);
  const part = m.parts[Math.floor(start / m.partSize)];
  const inside = start % m.partSize;
  let bytes;
  if (source.full || source.files) {
    const file = source.full || source.files.get(part.name);
    const offset = source.full ? start : inside;
    bytes = await file.slice(offset, offset + length).arrayBuffer();
  } else {
    const url = new URL(part.name, source.base);
    const response = await fetch(url, {
      headers: { Range: 'bytes=' + inside + '-' + (inside + length - 1) },
      mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer'
    });
    const isWholePart = inside === 0 && length === part.size;
    if (response.status !== 206 && !(isWholePart && response.status === 200)) {
      await response.body?.cancel();
      throw new Error('The image host did not serve the requested byte range.');
    }
    bytes = await response.arrayBuffer();
  }
  if (bytes.byteLength !== length) throw new Error('The selected image block has the wrong size.');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (hex !== m.blockHashes[index]) throw new Error('Image integrity check failed for block ' + index + '.');
  return new Uint8Array(bytes);
}

function verifiedBlock(m, source, index) {
  let pending = blockCache.get(index);
  blockCache.delete(index);
  if (!pending) {
    pending = loadBlock(m, source, index).catch((error) => {
      if (blockCache.get(index) === pending) blockCache.delete(index);
      throw error;
    });
  }
  blockCache.set(index, pending);
  // 128 verified blocks hold 32 MiB at the SDK's default 256 KiB disk granularity.
  while (blockCache.size > 128) blockCache.delete(blockCache.keys().next().value);
  return pending;
}

async function imageResponse(request) {
  try {
    const m = await manifest();
    if (!m) return fetch(request);
    const range = readRange(request.headers.get('Range'), m.size);
    const headers = new Headers({
      'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
      ETag: '"' + m.sha256 + '"'
    });
    if (!range) {
      headers.set('Content-Range', 'bytes */' + m.size);
      return new Response(null, { status: 416, headers });
    }
    const { start, end, partial } = range;
    const status = partial ? 206 : 200;
    headers.set('Content-Length', String(end - start + 1));
    if (partial) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + m.size);
    if (request.method === 'HEAD') return new Response(null, { status, headers });
    const source = await sourceFor(m);
    if (!source) {
      // Development servers can serve the complete file at its native path.
      const response = await fetch(request);
      if (response.status === 206 || (!partial && response.ok)) return response;
      await response.body?.cancel();
      throw new Error('Select the complete EROFS image or its release parts.');
    }
    let offset = start;
    // Check the first block before sending success status, including for a one-byte probe.
    let block = await verifiedBlock(m, source, Math.floor(offset / m.blockSize));
    return new Response(new ReadableStream({
      async pull(controller) {
        if (!block) block = await verifiedBlock(m, source, Math.floor(offset / m.blockSize));
        const inside = offset % m.blockSize;
        const count = Math.min(end - offset + 1, block.length - inside);
        controller.enqueue(block.subarray(inside, inside + count));
        offset += count;
        block = null;
        if (offset > end) controller.close();
      }
    }), { headers, status });
  } catch (error) {
    return new Response(error.message, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

async function firstDiskRange(request) {
  // A cold Pages edge can take over a minute to serve the first range. The
  // content hash in the URL identifies the bytes across deployments.
  let response;
  try {
    response = await fetch(request, { cache: 'default' });
  } catch (error) {
    if (request.signal.aborted) throw error;
  }
  if (response && response.status !== 408 && response.status !== 429 && response.status < 500) return response;
  await response?.body?.cancel();
  return fetch(request, { cache: 'reload' });
}

async function isolatedResponse(request) {
  // Use a regular same-origin fetch. Redirected navigate responses cannot be replayed.
  const init = request.mode === 'navigate' ? { redirect: 'follow' } : undefined;
  const relativePath = new URL(request.url).pathname.slice(scope.pathname.length);
  const disk = /^images\/demo-([0-9a-f]{64})\.erofs$/.exec(relativePath);
  const first = disk && request.method === 'GET' && /^bytes=0-\d+$/.test(request.headers.get('Range'));
  const response = first ? await firstDiskRange(request) : await fetch(request, init);
  if (response.status === 0 || response.status === 304) return response;
  const headers = new Headers(response.headers);
  if (disk && (response.status === 200 || response.status === 206)) {
    // Pages generates an ETag from the deployment time, even for unchanged bytes.
    // The builder hashes the actual image before giving it this immutable name.
    headers.set('ETag', '"' + disk[1] + '"');
  }
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (!['HEAD', 'GET'].includes(request.method) || url.origin !== scope.origin ||
      !url.pathname.startsWith(scope.pathname)) return;
  event.respondWith(url.pathname === imageURL.pathname ? imageResponse(request) : isolatedResponse(request));
});
