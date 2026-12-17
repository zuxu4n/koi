#!/usr/bin/env node
// Zero-dependency static file server for the koi pond.
//
//   node server.js                 -> http://localhost:5173 (this computer only)
//   node server.js --port 8080     -> custom port
//   node server.js --host 0.0.0.0  -> also reachable from phones on the same Wi-Fi
//   node server.js --root ./dist   -> serve another folder
//
// ES modules need to be served over http(s); opening index.html from file://
// will not work, which is the only reason this file exists.

import { createServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { createGzip } from 'node:zlib';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(arg('root', HERE));
// No --host: both loopback addresses, so that http://localhost, http://127.0.0.1 and http://[::1]
// all work whichever of them "localhost" means on this machine.
const HOST = arg('host', '');
const PORT = Number(arg('port', process.env.PORT || 5173));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.glsl', '.map', '.webmanifest']);

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(res, 400, 'Bad request');
  }
  if (pathname.includes('\0')) return send(res, 400, 'Bad request');
  // Nothing the page needs lives in a dot-folder or dot-file (.git, .claude, .env …).
  if (/(^|[\\/])\.[^\\/]/.test(pathname)) return send(res, 404, `Not found: ${pathname}`);

  // Resolve inside ROOT only (no path traversal).
  let file = normalize(join(ROOT, pathname));
  if (file !== ROOT && !file.startsWith(ROOT + sep)) return send(res, 403, 'Forbidden');

  try {
    let info = await stat(file);
    if (info.isDirectory()) {
      file = join(file, 'index.html');
      info = await stat(file);
    }
    const ext = extname(file).toLowerCase();
    const squeezable = COMPRESSIBLE.has(ext) && info.size > 1024;
    // Size and modification time to the millisecond: a file saved twice within one second has
    // the same Last-Modified date, and a browser trusting that date would keep the older copy.
    const etag = `W/"${info.size.toString(16)}-${Math.round(info.mtimeMs).toString(16)}"`;
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // Always revalidate: this is a development server, stale shaders are confusing.
      'Cache-Control': 'no-cache',
      ETag: etag,
      'Last-Modified': info.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff',
    };
    if (squeezable) headers['Vary'] = 'Accept-Encoding';

    // The tag decides where the browser sends one back; the date only where it does not.
    const tags = req.headers['if-none-match'];
    const since = req.headers['if-modified-since'];
    const bare = (tag) => tag.trim().replace(/^W\//, '');
    const unchanged = tags
      ? tags.split(',').some((tag) => bare(tag) === '*' || bare(tag) === bare(etag))
      : !!since && Math.floor(info.mtimeMs / 1000) <= Math.floor(new Date(since).getTime() / 1000);
    if (unchanged) {
      res.writeHead(304, headers);
      return res.end();
    }

    const gzip = squeezable && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (gzip) headers['Content-Encoding'] = 'gzip';
    else headers['Content-Length'] = info.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();

    const stream = createReadStream(file);
    stream.on('error', () => res.destroy());
    if (gzip) stream.pipe(createGzip({ level: 6 })).pipe(res);
    else stream.pipe(res);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return send(res, 404, `Not found: ${pathname}`);
    send(res, 500, 'Internal server error');
  }
}

function fatal(err) {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Try: node server.js --port ${PORT + 1}`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
}

function announce() {
  try {
    statSync(join(ROOT, 'index.html'));
  } catch {
    console.warn(`Warning: no index.html found in ${ROOT}`);
  }
  console.log(`\n  Koi pond is swimming at  http://localhost:${PORT}\n`);
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const list of Object.values(networkInterfaces())) {
      for (const net of list || []) {
        if (net.family === 'IPv4' && !net.internal) console.log(`  On your network:         http://${net.address}:${PORT}`);
      }
    }
    console.log('');
  }
}

const server = createServer(handle);
server.on('error', fatal);
if (HOST) {
  server.listen(PORT, HOST, announce);
} else {
  server.listen(PORT, '127.0.0.1', announce);
  // The IPv6 loopback as well, where there is one (a machine without IPv6 simply goes without).
  const six = createServer(handle);
  six.on('error', (err) => {
    if (err.code === 'EADDRINUSE') fatal(err);
  });
  six.listen(PORT, '::1');
}
