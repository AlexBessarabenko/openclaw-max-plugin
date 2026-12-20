/**
 * MAX Bot API transport helpers: response validation, sanitized errors and
 * idempotency-aware retries.
 *
 * - MAX may answer HTTP 200 with `{ success: false, code, message }`; such a
 *   response is a failure, not a success.
 * - Non-idempotent POSTs (/messages, /answers, comments) are only retried on a
 *   definite 429 (the request was rejected and never applied). Timeouts, 5xx
 *   and network failures are ambiguous for POST: retrying may duplicate a
 *   message. GET/PUT/DELETE retry on transient failures.
 * - Error text never includes the request body, message text or free-form
 *   response text; only method + path + status + short code/key.
 */
export type FetchLike = (input: any, init?: any) => Promise<Response>;
export declare class MaxApiError extends Error {
    status: number;
    code?: string;
    key?: string;
    retryAfterMs?: number;
    constructor(message: string, status: number, code?: string, key?: string, retryAfterMs?: number);
}
/** HTTP 200 with `success: false` in the body. Never retried. */
export declare class MaxApiResultError extends MaxApiError {
    constructor(message: string, status: number, code?: string, key?: string);
}
/** Request timeout. Ambiguous for non-idempotent methods. */
export declare class MaxRequestTimeoutError extends Error {
    constructor(message: string);
}
/** Short safe identifier from a free-form MAX error body (never message text). */
export declare function describeMaxErrorBody(json: unknown): string;
export declare function parseRetryAfterMs(headers: Headers | undefined): number | undefined;
/**
 * Wrap the fetch used by the SDK Bot: a 200 response with `success: false`
 * throws MaxApiResultError, non-2xx throws MaxApiError with a sanitized message.
 * The body is not consumed: a clone is inspected.
 */
export declare function createCheckedFetch(innerFetch: FetchLike): FetchLike;
export type MaxApiRequestParams = {
    fetchImpl: FetchLike;
    baseUrl: string;
    token?: string;
    method: string;
    path: string;
    query?: Record<string, string | number | boolean | undefined | null>;
    body?: unknown;
    headers?: Record<string, string>;
    timeoutMs?: number;
    attempts?: number;
    signal?: AbortSignal;
    /** Override idempotency detection (defaults: GET/PUT/DELETE). */
    idempotent?: boolean;
};
/** Send one logical MAX API request with sanitized errors and retry policy. */
export declare function maxApiRequest<T = any>(params: MaxApiRequestParams): Promise<T>;
//# sourceMappingURL=api.d.ts.map