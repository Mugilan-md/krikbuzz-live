export class AppError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly headers?: Record<string, string>;

  constructor(status: number, code: string, message: string, headers?: Record<string, string>) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function isPgErrorCode(err: unknown, code: string): boolean {
  if (typeof err !== 'object' || err === null) return false;
  return (err as { code?: unknown }).code === code;
}
