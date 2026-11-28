import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
const site = fileURLToPath(new URL('../build/site/', import.meta.url));
const image = process.env.OMARCHY_IMAGE || fileURLToPath(new URL('../build/images/omarchy.erofs', import.meta.url));
const mime = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css', '.webp': 'image/webp' };
const port = Number(process.env.PORT || 4190);
createServer(async (req, res) => {
  try {
    if (!['HEAD', 'GET'].includes(req.method)) { res.writeHead(405).end(); return; }
    const url = new URL(req.url, 'http://localhost');
    const file = resolve(site, '.' + (url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(resolve(site) + sep)) { res.writeHead(404).end(); return; }
    const source = url.pathname === '/images/omarchy.erofs' ? image : file;
    const info = await stat(source);
    if (!info.isFile()) { res.writeHead(404).end(); return; }
    const headers = {
      'Content-Type': mime[extname(file)] || 'application/octet-stream',
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
      'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache',
    };
    const range = req.headers.range;
    let start = 0, end = info.size - 1;
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (match) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      }
      if (!match || !Number.isSafeInteger(start) || start > end) {
        res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + info.size }).end(); return;
      }
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + info.size;
    }
    res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD' || !info.size) { res.end(); return; }
    await pipeline(createReadStream(source, { start, end }), res);
  } catch (error) {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(error.code === 'ENOENT' ? 404 : 400).end();
  }
}).listen(port, '127.0.0.1', () => console.log('Omarchy Canvas at http://127.0.0.1:' + port));
