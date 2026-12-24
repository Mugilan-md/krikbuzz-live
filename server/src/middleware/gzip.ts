import zlib from 'node:zlib';
import type { Request, Response, NextFunction } from 'express';

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|xml|x-javascript|manifest\+json)|image\/svg\+xml)/i;
const MIN_BYTES = 1024;

/**
 * Lightweight zero-dependency gzip middleware for REST JSON and static assets.
 * Never touches WebSocket upgrade connections.
 */
export function gzipMiddleware(req: Request, res: Response, next: NextFunction): void {
  const accept = req.headers['accept-encoding'] ?? '';
  if (!accept.includes('gzip') || req.method === 'HEAD' || req.headers.upgrade) {
    next();
    return;
  }

  const origSend = res.send.bind(res);
  res.send = ((body?: unknown) => {
    if (res.headersSent || res.getHeader('Content-Encoding')) {
      return origSend(body as never);
    }

    const contentType = String(res.getHeader('Content-Type') ?? '');
    if (contentType && !COMPRESSIBLE_RE.test(contentType)) {
      return origSend(body as never);
    }

    let buf: Buffer | null = null;
    if (Buffer.isBuffer(body)) {
      buf = body;
    } else if (typeof body === 'string') {
      buf = Buffer.from(body, 'utf8');
    }

    if (!buf || buf.length < MIN_BYTES) {
      return origSend(body as never);
    }

    const compressed = zlib.gzipSync(buf, { level: 6 });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', String(compressed.length));
    return origSend(compressed as never);
  }) as Response['send'];

  next();
}
