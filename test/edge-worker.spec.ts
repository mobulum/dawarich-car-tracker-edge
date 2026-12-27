import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleEdgeRequest, resetRateLimitBuckets, type Env } from "../src/index";
import { matchAllowedRoute } from "../src/route-allowlist";

const BASE = "https://dawarich.example.com";

const makeOkFetch = (extraHeaders: Record<string, string> = {}) =>
  vi.fn(async (_input: RequestInfo | URL) =>
    new Response(JSON.stringify({ result: "ok" }), {
      status: 201,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": "_dawarich_session=secret; Path=/",
        "X-Dawarich-Version": "1.26.4",
        "X-Dawarich-Response": "Hey, I'm alive!",
        ...extraHeaders,
      },
    }),
  );

describe("dawarich-car-tracker-worker", () => {
  beforeEach(() => {
    resetRateLimitBuckets();
  });

  it("blocks web UI, admin, unrelated API paths, and traversal attempts at edge", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true" };
    const blocked = [
      "/",
      "/users/sign_in",
      "/setup/new",
      "/sidekiq",
      "/api/v1/health",
      "/api/v1/points",
      "/api/v1/overland/batches/",
      "/api/v1/%2e%2e/users/sign_in",
      "/api/v1//overland/batches",
    ];

    for (const path of blocked) {
      const res = await handleEdgeRequest(new Request(`${BASE}${path}`), env, fetchMock);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("X-Edge-Blocked")).toBe("disallowed-path");
    }
    expect(matchAllowedRoute("POST", "/../api/v1/overland/batches")).toMatchObject({
      allowed: false,
      statusCode: 404,
      reason: "disallowed_path",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 405 for disallowed methods on allowlisted paths", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true" };

    const delMe = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/users/me`, {
        method: "DELETE",
        headers: { Authorization: "Bearer tok" },
      }),
      env,
      fetchMock,
    );
    expect(delMe.status).toBe(405);
    expect(delMe.headers.get("Allow")).toBe("GET");

    const getBatch = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/overland/batches`, { method: "GET" }),
      env,
      fetchMock,
    );
    expect(getBatch.status).toBe(405);
    expect(getBatch.headers.get("Allow")).toBe("POST");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("blocks missing auth on ingest and /users/me endpoints at edge", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true" };

    const r1 = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/overland/batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locations: [] }),
      }),
      env,
      fetchMock,
    );
    expect(r1.status).toBe(401);
    expect(r1.headers.get("X-Edge-Blocked")).toBe("missing-auth");

    const r2 = await handleEdgeRequest(new Request(`${BASE}/api/v1/users/me`), env, fetchMock);
    expect(r2.status).toBe(401);
    expect(r2.headers.get("X-Edge-Blocked")).toBe("missing-bearer");

    const r3 = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/users/me?api_key=secret`),
      env,
      fetchMock,
    );
    expect(r3.status).toBe(401);
    expect(r3.headers.get("X-Edge-Blocked")).toBe("missing-bearer");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("supports OwnTracks, Traccar v9+, and Overland with ?api_key or Bearer auth", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true" };

    const queryCases: Array<{ url: string; extraHeaders: Record<string, string> }> = [
      {
        url: `${BASE}/api/v1/owntracks/points?api_key=ot-key`,
        extraHeaders: { "X-Limit-U": "alice", "X-Limit-D": "phone" },
      },
      {
        url: `${BASE}/api/v1/traccar/points?api_key=tr-key`,
        extraHeaders: {},
      },
      {
        url: `${BASE}/api/v1/overland/batches?api_key=ov-key`,
        extraHeaders: {},
      },
    ];

    for (const [idx, testCase] of queryCases.entries()) {
      const res = await handleEdgeRequest(
        new Request(testCase.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Cookie: "_dawarich_session=should-be-stripped",
            "CF-Connecting-IP": `203.0.113.${30 + idx}`,
            ...testCase.extraHeaders,
          },
          body: JSON.stringify({ _type: "location" }),
        }),
        env,
        fetchMock,
      );
      expect(res.status, testCase.url).toBe(201);
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(res.headers.get("X-Dawarich-Version")).toBeNull();
      expect(res.headers.get("X-Dawarich-Response")).toBeNull();
      expect(res.headers.get("Cache-Control")).toBe("no-store");

      const forwardedReq = fetchMock.mock.calls[idx][0] as Request;
      expect(forwardedReq.url).toBe(testCase.url);
      expect(forwardedReq.headers.get("Cookie")).toBeNull();
      for (const [header, value] of Object.entries(testCase.extraHeaders)) {
        expect(forwardedReq.headers.get(header)).toBe(value);
      }
    }

    for (const path of ["/api/v1/owntracks/points", "/api/v1/traccar/points"]) {
      const res = await handleEdgeRequest(
        new Request(`${BASE}${path}`, {
          method: "POST",
          headers: {
            Authorization: "Bearer bearer-key",
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.40",
          },
          body: JSON.stringify({}),
        }),
        env,
        fetchMock,
      );
      expect(res.status, path).toBe(201);
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("rejects missing, empty, whitespace, duplicate api_key, and Basic auth on ingest endpoints", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true" };
    const ingestPaths = [
      "/api/v1/owntracks/points",
      "/api/v1/traccar/points",
      "/api/v1/overland/batches",
    ];
    const invalidVariants: Array<{ suffix: string; headers: Record<string, string> }> = [
      { suffix: "", headers: {} },
      { suffix: "?api_key=", headers: {} },
      { suffix: "?api_key=%20%20", headers: {} },
      { suffix: "?api_key=foo%20bar", headers: {} },
      { suffix: "?api_key=a&api_key=b", headers: {} },
      { suffix: "", headers: { Authorization: "Basic dXNlcjpwYXNz" } },
    ];

    for (const path of ingestPaths) {
      for (const variant of invalidVariants) {
        const res = await handleEdgeRequest(
          new Request(`${BASE}${path}${variant.suffix}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...variant.headers },
            body: "{}",
          }),
          env,
          fetchMock,
        );
        expect(res.status, `${path}${variant.suffix}`).toBe(401);
        expect(res.headers.get("X-Edge-Blocked")).toBe("missing-auth");
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validates methods, trailing slashes, Content-Type, and 64 KB body limit for OwnTracks and Traccar", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true" };

    for (const path of ["/api/v1/owntracks/points", "/api/v1/traccar/points"]) {
      const getRes = await handleEdgeRequest(
        new Request(`${BASE}${path}?api_key=ok`, { method: "GET" }),
        env,
        fetchMock,
      );
      expect(getRes.status, path).toBe(405);
      expect(getRes.headers.get("Allow")).toBe("POST");

      const trailingSlash = await handleEdgeRequest(
        new Request(`${BASE}${path}/?api_key=ok`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }),
        env,
        fetchMock,
      );
      expect(trailingSlash.status, `${path}/`).toBe(404);
      expect(trailingSlash.headers.get("X-Edge-Blocked")).toBe("disallowed-path");

      const badType = await handleEdgeRequest(
        new Request(`${BASE}${path}?api_key=ok`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "lat=1&lon=2",
        }),
        env,
        fetchMock,
      );
      expect(badType.status, path).toBe(415);

      const tooBig = await handleEdgeRequest(
        new Request(`${BASE}${path}?api_key=ok`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(64 * 1024 + 1),
          },
          body: "{}",
        }),
        env,
        fetchMock,
      );
      expect(tooBig.status, path).toBe(413);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("defaults ingest memory fallback rate limit to 120 req/min", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = {};

    for (let i = 0; i < 120; i++) {
      const ok = await handleEdgeRequest(
        new Request(`${BASE}/api/v1/owntracks/points?api_key=ok`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.77",
          },
          body: "{}",
        }),
        env,
        fetchMock,
      );
      expect(ok.status).toBe(201);
    }

    const blocked = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/traccar/points?api_key=ok`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.77",
        },
        body: "{}",
      }),
      env,
      fetchMock,
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("X-Edge-Blocked")).toBe("rate-limited");
  });

  it("validates Content-Type and Content-Length limits", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true" };

    const badType = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/overland/batches`, {
        method: "POST",
        headers: { Authorization: "Bearer tok", "Content-Type": "text/plain" },
        body: "nope",
      }),
      env,
      fetchMock,
    );
    expect(badType.status).toBe(415);

    const tooBig = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/overland/batches`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tok",
          "Content-Type": "application/json",
          "Content-Length": String(600 * 1024),
        },
        body: "{}",
      }),
      env,
      fetchMock,
    );
    expect(tooBig.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards valid requests, strips Cookie on upstream, and hides sensitive response headers", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true" };

    const res = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/overland/batches`, {
        method: "POST",
        headers: {
          Authorization: "Bearer valid-api-key",
          "Content-Type": "application/json; charset=utf-8",
          Cookie: "_dawarich_session=should-be-stripped",
          "CF-Connecting-IP": "203.0.113.10",
        },
        body: JSON.stringify({ locations: [] }),
      }),
      env,
      fetchMock,
    );

    expect(res.status).toBe(201);
    expect(res.headers.get("Set-Cookie")).toBeNull();
    expect(res.headers.get("X-Dawarich-Version")).toBeNull();
    expect(res.headers.get("X-Dawarich-Response")).toBeNull();
    expect(res.headers.get("Cache-Control")).toBe("no-store");

    expect(fetchMock).toHaveBeenCalledOnce();
    const forwardedReq = fetchMock.mock.calls[0][0] as Request;
    expect(forwardedReq.headers.get("Cookie")).toBeNull();
    expect(forwardedReq.headers.get("Authorization")).toBe("Bearer valid-api-key");
  });

  it("enforces ALLOW_PUBLIC_AUTH toggle (fail-closed when false or omitted)", async () => {
    const fetchMock = makeOkFetch();

    for (const env of [{ ALLOW_PUBLIC_AUTH: "false" }, {}] as Env[]) {
      for (const path of ["/api/v1/auth/login", "/api/v1/auth/otp_challenge"]) {
        const res = await handleEdgeRequest(
          new Request(`${BASE}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          }),
          env,
          fetchMock,
        );
        expect(res.status).toBe(404);
        expect(res.headers.get("X-Edge-Blocked")).toBe("auth-disabled");
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const allowedRes = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.20" },
        body: JSON.stringify({ email: "a@b.c", password: "pw" }),
      }),
      { ALLOW_PUBLIC_AUTH: "true" },
      fetchMock,
    );
    expect(allowedRes.status).toBe(201);
  });

  it("enforces auth rate limit (5 req/min) via memory fallback and native binding", async () => {
    const fetchMock = makeOkFetch();
    const env: Env = { ALLOW_PUBLIC_AUTH: "true", AUTH_RATE_LIMIT_PER_MIN: "5" };

    for (let i = 0; i < 5; i++) {
      const ok = await handleEdgeRequest(
        new Request(`${BASE}/api/v1/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.55" },
          body: "{}",
        }),
        env,
        fetchMock,
      );
      expect(ok.status).toBe(201);
    }

    const blocked = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.55" },
        body: "{}",
      }),
      env,
      fetchMock,
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();

    const bindingBlocked = await handleEdgeRequest(
      new Request(`${BASE}/api/v1/users/me`, {
        headers: { Authorization: "Bearer tok", "CF-Connecting-IP": "203.0.113.99" },
      }),
      {
        INGEST_RATE_LIMITER: { limit: vi.fn(async () => ({ success: false })) },
      },
      fetchMock,
    );
    expect(bindingBlocked.status).toBe(429);
  });
});
