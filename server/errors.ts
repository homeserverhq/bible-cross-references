import type { ServerResponse } from 'node:http';

/** An error that can be sent to an API client without leaking implementation details. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly param: string | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    param?: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.param = param;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function badRequest(code: string, message: string, param?: string): ApiError {
  return new ApiError(400, code, message, param);
}

export function unauthorized(message = 'A valid API key is required.'): ApiError {
  return new ApiError(401, 'unauthorized', message);
}

export function notFound(code: string, message: string): ApiError {
  return new ApiError(404, code, message);
}

export function serviceUnavailable(code: string, message: string): ApiError {
  return new ApiError(503, code, message);
}

export function tooManyRequests(retryAfterSeconds: number): ApiError {
  return new ApiError(
    429,
    'rate_limited',
    `Too many requests. Try again in ${String(retryAfterSeconds)} seconds.`,
    undefined,
    retryAfterSeconds,
  );
}

export function methodNotAllowed(): ApiError {
  return new ApiError(405, 'method_not_allowed', 'Only GET, HEAD and OPTIONS are supported.');
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(text);
}

export function sendError(res: ServerResponse, error: unknown): void {
  if (res.writableEnded) {
    return;
  }
  if (error instanceof ApiError) {
    if (error.status === 401) {
      res.setHeader('WWW-Authenticate', 'ApiKey');
    }
    if (error.retryAfterSeconds !== undefined) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
    }
    sendJson(res, error.status, {
      error: {
        code: error.code,
        message: error.message,
        ...(error.param === undefined ? {} : { param: error.param }),
      },
    });
    return;
  }

  console.error('Unhandled API error:', error);
  sendJson(res, 500, {
    error: {
      code: 'internal_error',
      message: 'The server could not complete the request.',
    },
  });
}
