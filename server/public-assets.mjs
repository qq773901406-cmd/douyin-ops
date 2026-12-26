import { lstat, open, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';

const stamp = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
const cacheable = /\.(?:m?js|css|svg)$/i;
const matches = (condition, tag) => typeof condition === 'string' &&
  condition.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//,'') === tag);

// Assets are keyed by the server's fixed allowlist, never arbitrary URL paths
// or query strings. A normal reload always revalidates, including after edits.
export async function publicAssets(root, paths, types) {
  const base = await realpath(root);
  const allowed = new Map();
  for (const [url, target] of paths) {
    const part = relative(root, target);
    if (!part || isAbsolute(part) || part === '..' || part.startsWith('..' + sep)) throw new Error('Invalid public asset');
    allowed.set(url, resolve(base, part));
  }
  const cache = new Map();
  async function read(path) {
    const entry = await lstat(path, { bigint:true });
    if (!entry.isFile()) throw new Error('Not a regular public asset');
    const version = stamp(entry);
    const previous = cache.get(path);
    if (previous?.version === version) return previous;
    if (relative(path, await realpath(path))) throw new Error('Public asset path changed');
    const handle = await open(path, 'r');
    try {
      if (stamp(await handle.stat({ bigint:true })) !== version) throw new Error('Public asset changed');
      const body = await handle.readFile();
      if (stamp(await handle.stat({ bigint:true })) !== version || BigInt(body.length) !== entry.size)
        throw new Error('Public asset changed');
      const etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
      const result = { version, body, etag };
      if (body.length <= 2 * 1024 * 1024) cache.set(path, result);
      return result;
    } finally { await handle.close(); }
  }
  return async function serve(req, res, pathname) {
    const key = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const target = allowed.get(key);
    const refuse = (status, message, headers) => res.writeHead(status, {
      'Content-Type':'text/plain; charset=utf-8', 'Cache-Control':'no-store', ...headers,
    }).end(message);
    if (!target) return refuse(404, 'Not found');
    if (!['GET','HEAD'].includes(req.method)) return refuse(405, 'Method not allowed', { Allow:'GET, HEAD' });
    let entry;
    try { entry = await read(target); }
    catch {
      cache.delete(target);
      return refuse(404, 'Not found');
    }
    const headers = {
      'Content-Type':types[extname(target)] || 'application/octet-stream',
      'X-Content-Type-Options':'nosniff', 'Cache-Control':'no-store',
    };
    if (cacheable.test(target)) {
      headers['Cache-Control'] = 'private, no-cache, must-revalidate';
      headers.ETag = entry.etag;
      if (matches(req.headers['if-none-match'], entry.etag)) return res.writeHead(304, headers).end();
    }
    headers['Content-Length'] = entry.body.length;
    res.writeHead(200, headers).end(req.method === 'HEAD' ? undefined : entry.body);
  };
}
