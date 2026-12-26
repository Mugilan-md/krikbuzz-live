/**
 * Classifies LLM provider fetch/HTTP errors into a safe, concise error class
 * without ever exposing API keys, URLs, headers, or response bodies.
 */
export type ProviderErrorClass =
  | 'ok'
  | 'dns_error'
  | 'timeout'
  | 'connection_reset'
  | 'connection_refused'
  | 'tls_error'
  | 'http_401'
  | 'http_403'
  | 'http_404'
  | 'http_429'
  | 'http_4xx'
  | 'http_5xx'
  | 'invalid_json'
  | 'network_error';

function extractErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const e = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof e.code === 'string') return e.code;
  if (e.cause && typeof e.cause.code === 'string') return e.cause.code;
  return '';
}

export function classifyProviderError(err: unknown, httpStatus?: number): ProviderErrorClass {
  if (typeof httpStatus === 'number') {
    if (httpStatus === 401) return 'http_401';
    if (httpStatus === 403) return 'http_403';
    if (httpStatus === 404) return 'http_404';
    if (httpStatus === 429) return 'http_429';
    if (httpStatus >= 500) return 'http_5xx';
    if (httpStatus >= 400) return 'http_4xx';
  }

  const name = err instanceof Error ? err.name : '';
  const code = extractErrorCode(err);
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();

  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    msg.includes('aborted') ||
    msg.includes('timeout')
  ) {
    return 'timeout';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || msg.includes('enotfound')) {
    return 'dns_error';
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET') {
    return 'connection_reset';
  }
  if (code === 'ECONNREFUSED') {
    return 'connection_refused';
  }
  if (
    code.startsWith('CERT_') ||
    code.startsWith('ERR_TLS') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    msg.includes('certificate') ||
    msg.includes('tls')
  ) {
    return 'tls_error';
  }

  return 'network_error';
}
