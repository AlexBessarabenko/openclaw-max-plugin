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
export class MaxApiError extends Error {
    status;
    code;
    key;
    retryAfterMs;
    constructor(message, status, code, key, retryAfterMs) {
        super(message);
        this.name = "MaxApiError";
        this.status = status;
        this.code = code;
        this.key = key;
        this.retryAfterMs = retryAfterMs;
    }
}
/** HTTP 200 with `success: false` in the body. Never retried. */
export class MaxApiResultError extends MaxApiError {
    constructor(message, status, code, key) {
        super(message, status, code, key);
        this.name = "MaxApiResultError";
    }
}
/** Request timeout. Ambiguous for non-idempotent methods. */
export class MaxRequestTimeoutError extends Error {
    constructor(message) {
        super(message);
        this.name = "MaxRequestTimeoutError";
    }
}
const CODE_RE = /^[\w.:/-]{1,64}$/;
const KEY_RE = /^errors\.[\w.:/-]{1,100}$/;
/** Short safe identifier from a free-form MAX error body (never message text). */
export function describeMaxErrorBody(json) {
    if (!json || typeof json !== "object")
        return "";
    const body = json;
    const parts = [];
    if (typeof body.code === "string" && CODE_RE.test(body.code))
        parts.push(`code=${body.code}`);
    if (typeof body.message === "string" && KEY_RE.test(body.message))
        parts.push(`key=${body.message}`);
    return parts.join(" ");
}
export function parseRetryAfterMs(headers) {
    const raw = headers?.get?.("retry-after");
    if (!raw)
        return undefined;
    const num = Number(raw);
    if (Number.isFinite(num))
        return Math.max(0, num * 1000);
    const at = Date.parse(raw);
    if (Number.isFinite(at))
        return Math.max(0, at - Date.now());
    return undefined;
}
function safePath(url) {
    try {
        const u = new URL(url);
        return u.pathname.replace(/\/messages\/[^/]+/, "/messages/{id}").replace(/\/chats\/-?\d+/, "/chats/{chatId}");
    }
    catch {
        return "<url>";
    }
}
function requestMethod(input, init) {
    return String(init?.method ?? (input && typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
}
function requestUrl(input) {
    if (typeof input === "string")
        return input;
    if (input instanceof URL)
        return input.href;
    return String(input?.url ?? "");
}
/**
 * Wrap the fetch used by the SDK Bot: a 200 response with `success: false`
 * throws MaxApiResultError, non-2xx throws MaxApiError with a sanitized message.
 * The body is not consumed: a clone is inspected.
 */
export function createCheckedFetch(innerFetch) {
    return async (input, init) => {
        const res = await innerFetch(input, init);
        const url = requestUrl(input);
        const method = requestMethod(input, init);
        const contentType = res.headers?.get?.("content-type") ?? "";
        const isJson = contentType.includes("json");
        if (res.ok) {
            if (!isJson)
                return res;
            const text = await res.clone().text().catch(() => "");
            let json = null;
            try {
                json = text ? JSON.parse(text) : null;
            }
            catch {
                return res;
            }
            if (json && typeof json === "object" && json.success === false) {
                const detail = describeMaxErrorBody(json);
                const code = typeof json.code === "string" && CODE_RE.test(json.code) ? json.code : undefined;
                const key = typeof json.message === "string" && KEY_RE.test(json.message) ? json.message : undefined;
                throw new MaxApiResultError(`MAX API ${method} ${safePath(url)} → ${res.status} success=false${detail ? ` (${detail})` : ""}`, res.status, code, key);
            }
            return res;
        }
        const json = (await res.clone().json().catch(() => null));
        const detail = describeMaxErrorBody(json);
        const code = json && typeof json.code === "string" && CODE_RE.test(json.code) ? json.code : undefined;
        const key = json && typeof json.message === "string" && KEY_RE.test(json.message) ? json.message : undefined;
        throw new MaxApiError(`MAX API ${method} ${safePath(url)} → ${res.status}${detail ? ` (${detail})` : ""}`, res.status, code, key, parseRetryAfterMs(res.headers));
    };
}
const IDEMPOTENT_METHODS = new Set(["GET", "PUT", "DELETE"]);
function isRetryable(err, idempotent) {
    if (err instanceof MaxApiResultError)
        return false;
    if (err instanceof MaxRequestTimeoutError)
        return idempotent;
    if (err instanceof MaxApiError) {
        if (err.status === 429)
            return true;
        if (err.status === 502 || err.status === 503 || err.status === 504)
            return idempotent;
        return false;
    }
    if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"))
        return idempotent;
    // undici/network failure: the request may have reached the server.
    return idempotent && err instanceof Error;
}
const MIN_DELAY_MS = 500;
const MAX_DELAY_MS = 5000;
function wait(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted)
            return reject(signal.reason ?? new Error("aborted"));
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error("aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}
/** Send one logical MAX API request with sanitized errors and retry policy. */
export async function maxApiRequest(params) {
    const method = params.method.toUpperCase();
    const idempotent = params.idempotent ?? IDEMPOTENT_METHODS.has(method);
    const maxAttempts = Math.max(1, Math.round(params.attempts ?? (idempotent ? 3 : 2)));
    const url = new URL(params.path.replace(/^\//, ""), params.baseUrl.endsWith("/") ? params.baseUrl : `${params.baseUrl}/`);
    for (const [k, v] of Object.entries(params.query ?? {})) {
        if (v !== undefined && v !== null)
            url.searchParams.set(k, String(v));
    }
    for (let attempt = 1;; attempt++) {
        if (params.signal?.aborted)
            throw params.signal.reason ?? new Error("aborted");
        const timeout = AbortSignal.timeout(params.timeoutMs ?? 30_000);
        const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
        try {
            const res = await params.fetchImpl(url.href, {
                method,
                headers: {
                    ...(params.token ? { Authorization: params.token } : {}),
                    ...(params.body !== undefined ? { "content-type": "application/json" } : {}),
                    ...(params.headers ?? {}),
                },
                ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
                signal,
            });
            const json = (await res.json().catch(() => null));
            if (!res.ok) {
                const detail = describeMaxErrorBody(json);
                const code = json && typeof json.code === "string" && CODE_RE.test(json.code) ? json.code : undefined;
                const key = json && typeof json.message === "string" && KEY_RE.test(json.message) ? json.message : undefined;
                throw new MaxApiError(`MAX API ${method} ${safePath(url.href)} → ${res.status}${detail ? ` (${detail})` : ""}`, res.status, code, key, parseRetryAfterMs(res.headers));
            }
            if (json && typeof json === "object" && json.success === false) {
                const detail = describeMaxErrorBody(json);
                const code = typeof json.code === "string" && CODE_RE.test(json.code) ? json.code : undefined;
                const key = typeof json.message === "string" && KEY_RE.test(json.message) ? json.message : undefined;
                throw new MaxApiResultError(`MAX API ${method} ${safePath(url.href)} → ${res.status} success=false${detail ? ` (${detail})` : ""}`, res.status, code, key);
            }
            return json;
        }
        catch (err) {
            if (params.signal?.aborted)
                throw err;
            if (err instanceof Error && err.name === "TimeoutError") {
                err = new MaxRequestTimeoutError(`MAX API ${method} ${safePath(url.href)} → timeout`);
            }
            if (attempt >= maxAttempts || !isRetryable(err, idempotent))
                throw err;
            const retryAfter = err instanceof MaxApiError ? err.retryAfterMs : undefined;
            if (retryAfter !== undefined && retryAfter > MAX_DELAY_MS)
                throw err;
            const delay = Math.min(MAX_DELAY_MS, Math.max(MIN_DELAY_MS, retryAfter ?? MIN_DELAY_MS * 2 ** (attempt - 1)));
            await wait(delay, params.signal);
        }
    }
}
//# sourceMappingURL=api.js.map