import http from 'http';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import { createTempChatCore, setSecurityHeaders } from './core.js';

export type { Room, Participant, Message, TypingUser } from './core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.resolve(
  fs.existsSync(path.resolve(__dirname, '../dist'))
    ? path.resolve(__dirname, '../dist')
    : path.resolve(process.cwd(), 'dist')
);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.json', '.svg']);

function resolveStaticPath(rawUrlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawUrlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;

  const normalized = path.posix.normalize(decoded);
  if (normalized.split('/').includes('..')) return null;

  const rel = normalized === '/' ? 'index.html' : normalized.replace(/^\/+/, '');
  const resolved = path.resolve(DIST_DIR, rel);
  if (resolved !== DIST_DIR && !resolved.startsWith(DIST_DIR + path.sep)) {
    return null;
  }
  return resolved;
}

async function serveFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
  stat: fs.Stats
): Promise<void> {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = MIME_TYPES[ext] || 'application/octet-stream';
  const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;

  setSecurityHeaders(res);
  res.setHeader('ETag', etag);

  if (ext === '.html') {
    res.setHeader('Cache-Control', 'no-cache');
  } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else {
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }

  if (req.headers['if-none-match'] === etag) {
    res.statusCode = 304;
    res.end();
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Type', mimeType);

  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const shouldGzip = COMPRESSIBLE_EXTS.has(ext) && stat.size > 512 && /\bgzip\b/i.test(acceptEncoding);

  if (req.method === 'HEAD') {
    if (shouldGzip) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
    } else {
      res.setHeader('Content-Length', stat.size);
    }
    res.end();
    return;
  }

  if (shouldGzip) {
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    const stream = fs.createReadStream(filePath);
    const gzip = zlib.createGzip();
    stream.on('error', () => {
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
    stream.pipe(gzip).pipe(res);
    return;
  }

  res.setHeader('Content-Length', stat.size);
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
  stream.pipe(res);
}

const core = createTempChatCore();
export const wss = core.wss;

export const server = http.createServer(async (req, res) => {
  const rawUrl = req.url || '/';
  const rawPath = rawUrl.split('?')[0];

  if (await core.handleApiRequest(req, res)) {
    return;
  }

  // Only serve static files for GET/HEAD
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    setSecurityHeaders(res);
    res.statusCode = 405;
    res.end('Method Not Allowed');
    return;
  }

  const candidate = resolveStaticPath(rawPath);
  if (candidate === null) {
    setSecurityHeaders(res);
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fsp.stat(candidate);
    if (stat.isFile()) {
      await serveFile(req, res, candidate, stat);
      return;
    }
  } catch {
    // Fall through to SPA fallback for extensionless client routes
  }

  // Do not return index.html for missing static assets with file extensions
  if (path.extname(rawPath) && rawPath !== '/') {
    setSecurityHeaders(res);
    res.statusCode = 404;
    res.end('Not Found');
    return;
  }

  const indexPath = path.join(DIST_DIR, 'index.html');
  try {
    const stat = await fsp.stat(indexPath);
    await serveFile(req, res, indexPath, stat);
  } catch {
    setSecurityHeaders(res);
    res.statusCode = 404;
    res.end('Not Found');
  }
});

server.on('upgrade', (req, socket, head) => {
  if (!core.handleUpgrade(req, socket, head)) {
    socket.destroy();
  }
});

let isShuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`Received ${signal}, shutting down TempChat cleanly...`);
  const forceTimer = setTimeout(() => process.exit(1), 10_000);
  forceTimer.unref();

  await core.close();
  server.close(() => {
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

server.listen(PORT, HOST, () => {
  console.log(`🚀 TempChat Production Server listening on http://${HOST}:${PORT}`);
});
