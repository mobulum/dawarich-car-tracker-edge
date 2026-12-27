import { matchAllowedRoute } from "./route-allowlist";

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  INGEST_RATE_LIMITER?: RateLimiterBinding;
  AUTH_RATE_LIMITER?: RateLimiterBinding;
  ALLOW_PUBLIC_AUTH?: string;
  INGEST_RATE_LIMIT_PER_MIN?: string;
  AUTH_RATE_LIMIT_PER_MIN?: string;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const BEARER_RE = /^Bearer\s+\S+$/i;
const API_KEY_RE = /^\S+$/;
const STRIPPED_RESPONSE_HEADERS = ["set-cookie", "x-dawarich-version", "x-dawarich-response"];
const memoryBuckets = new Map<string, RateBucket>();

const hasValidBearer = (request: Request): boolean =>
  BEARER_RE.test((request.headers.get("Authorization") ?? "").trim());

const hasValidQueryApiKey = (searchParams: URLSearchParams): boolean => {
  const values = searchParams.getAll("api_key");
  if (values.length !== 1) return false;
  return API_KEY_RE.test(values[0].trim());
};

export const resetRateLimitBuckets = (): void => {
  memoryBuckets.clear();
};

export const isPublicAuthEnabled = (env: Env): boolean =>
  env.ALLOW_PUBLIC_AUTH?.trim().toLowerCase() === "true";

const jsonError = (status: number, error: string, extraHeaders: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });

const checkMemoryRateLimit = (
  key: string,
  limit: number,
  windowMs = 60_000,
): { allowed: boolean; retryAfterSec: number } => {
  const now = Date.now();
  const existing = memoryBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    memoryBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }
  if (existing.count >= limit) {
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
  }
  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
};

export const handleEdgeRequest = async (
  request: Request,
  env: Env,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> => {
  const url = new URL(request.url);
  const match = matchAllowedRoute(request.method, url.pathname);

  if (!match.allowed) {
    if (match.statusCode === 405) {
      return jsonError(405, "Method not allowed", {
        Allow: match.allow,
        "X-Edge-Blocked": "disallowed-method",
      });
    }
    return jsonError(404, "Not found", {
      "X-Edge-Blocked": "disallowed-path",
    });
  }

  const { rule } = match;

  if (rule.tier === "auth" && !isPublicAuthEnabled(env)) {
    return jsonError(404, "Not found", {
      "X-Edge-Blocked": "auth-disabled",
    });
  }

  if (rule.authMode === "bearer" && !hasValidBearer(request)) {
    return jsonError(401, "Unauthorized", {
      "X-Edge-Blocked": "missing-bearer",
    });
  }

  if (
    rule.authMode === "bearer_or_query_key" &&
    !hasValidBearer(request) &&
    !hasValidQueryApiKey(url.searchParams)
  ) {
    return jsonError(401, "Unauthorized", {
      "X-Edge-Blocked": "missing-auth",
    });
  }

  if (rule.requiresJson) {
    const contentType = request.headers.get("Content-Type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return jsonError(415, "Unsupported media type", {
        "X-Edge-Blocked": "invalid-content-type",
      });
    }
  }

  if (rule.maxBodyBytes > 0) {
    const contentLengthHeader = request.headers.get("Content-Length");
    if (contentLengthHeader !== null) {
      const length = Number(contentLengthHeader);
      if (!Number.isFinite(length) || length < 0 || length > rule.maxBodyBytes) {
        return jsonError(413, "Payload too large", {
          "X-Edge-Blocked": "payload-too-large",
        });
      }
    }
  }

  const clientIp =
    request.headers.get("CF-Connecting-IP") ??
    request.headers.get("X-Forwarded-For") ??
    "local";
  const rateKey = `${rule.tier}:${clientIp}`;
  const binding = rule.tier === "auth" ? env.AUTH_RATE_LIMITER : env.INGEST_RATE_LIMITER;

  if (binding) {
    const { success } = await binding.limit({ key: rateKey });
    if (!success) {
      return jsonError(429, "Rate limit exceeded", {
        "Retry-After": "60",
        "X-Edge-Blocked": "rate-limited",
      });
    }
  } else {
    const fallbackLimit = Number(
      rule.tier === "auth"
        ? (env.AUTH_RATE_LIMIT_PER_MIN ?? 5)
        : (env.INGEST_RATE_LIMIT_PER_MIN ?? 120),
    );
    const result = checkMemoryRateLimit(rateKey, fallbackLimit);
    if (!result.allowed) {
      return jsonError(429, "Rate limit exceeded", {
        "Retry-After": String(result.retryAfterSec),
        "X-Edge-Blocked": "rate-limited",
      });
    }
  }

  const upstreamHeaders = new Headers(request.headers);
  upstreamHeaders.delete("cookie");

  const upstreamResponse = await fetchImpl(
    new Request(request, {
      headers: upstreamHeaders,
    }),
  );

  const responseHeaders = new Headers(upstreamResponse.headers);
  for (const header of STRIPPED_RESPONSE_HEADERS) {
    responseHeaders.delete(header);
  }
  responseHeaders.set("Cache-Control", "no-store");

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
};

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleEdgeRequest(request, env);
  },
};
