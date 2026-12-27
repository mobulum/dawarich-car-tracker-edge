export type AllowedRouteTier = "ingest" | "auth";
export type RouteAuthMode = "none" | "bearer" | "bearer_or_query_key";

export interface AllowedRouteRule {
  path: string;
  methods: readonly string[];
  tier: AllowedRouteTier;
  authMode: RouteAuthMode;
  requiresJson: boolean;
  maxBodyBytes: number;
  allow: string;
}

export type AllowedRouteResult =
  | {
      allowed: true;
      rule: AllowedRouteRule;
    }
  | {
      allowed: false;
      statusCode: 404;
      reason: "disallowed_path";
    }
  | {
      allowed: false;
      statusCode: 405;
      allow: string;
      reason: "disallowed_method";
    };

const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i;
const DOTFILE_SEGMENT_RE = /(?:^|\/)\./;

const ROUTE_RULES: readonly AllowedRouteRule[] = [
  {
    path: "/api/v1/overland/batches",
    methods: ["POST"],
    tier: "ingest",
    authMode: "bearer_or_query_key",
    requiresJson: true,
    maxBodyBytes: 512 * 1024,
    allow: "POST",
  },
  {
    path: "/api/v1/owntracks/points",
    methods: ["POST"],
    tier: "ingest",
    authMode: "bearer_or_query_key",
    requiresJson: true,
    maxBodyBytes: 64 * 1024,
    allow: "POST",
  },
  {
    path: "/api/v1/traccar/points",
    methods: ["POST"],
    tier: "ingest",
    authMode: "bearer_or_query_key",
    requiresJson: true,
    maxBodyBytes: 64 * 1024,
    allow: "POST",
  },
  {
    path: "/api/v1/users/me",
    methods: ["GET"],
    tier: "ingest",
    authMode: "bearer",
    requiresJson: false,
    maxBodyBytes: 0,
    allow: "GET",
  },
  {
    path: "/api/v1/auth/login",
    methods: ["POST"],
    tier: "auth",
    authMode: "none",
    requiresJson: true,
    maxBodyBytes: 8 * 1024,
    allow: "POST",
  },
  {
    path: "/api/v1/auth/otp_challenge",
    methods: ["POST"],
    tier: "auth",
    authMode: "none",
    requiresJson: true,
    maxBodyBytes: 8 * 1024,
    allow: "POST",
  },
];

const isUnsafePath = (pathname: string): boolean =>
  pathname.includes("..") ||
  pathname.includes("//") ||
  pathname.includes("\0") ||
  pathname.includes("\\") ||
  ENCODED_TRAVERSAL_RE.test(pathname) ||
  DOTFILE_SEGMENT_RE.test(pathname);

export const matchAllowedRoute = (method: string, pathname: string): AllowedRouteResult => {
  if (!pathname.startsWith("/") || isUnsafePath(pathname)) {
    return {
      allowed: false,
      statusCode: 404,
      reason: "disallowed_path",
    };
  }

  const rule = ROUTE_RULES.find(candidate => candidate.path === pathname);
  if (!rule) {
    return {
      allowed: false,
      statusCode: 404,
      reason: "disallowed_path",
    };
  }

  const upperMethod = method.toUpperCase();
  if (!rule.methods.includes(upperMethod)) {
    return {
      allowed: false,
      statusCode: 405,
      allow: rule.allow,
      reason: "disallowed_method",
    };
  }

  return { allowed: true, rule };
};
