// RBAC matrix parsed from contracts/openapi/v1.yaml, constant-time 3-comparison Bearer auth (D-2),
// and loopback Host header verification (C7-API-02, C7-API-03).
import { createHash, timingSafeEqual } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type { MinRole, Role } from "../ports/http-deps.js";

export interface OperationAuth {
  operationId: string;
  method: string;
  openApiPath: string;
  minRole: MinRole;
  auditAction: string;
}

const ROLE_RANK: Readonly<Record<MinRole, number>> = {
  none: 0,
  viewer: 1,
  operator: 2,
  admin: 3,
};

const VALID_MIN_ROLES = new Set<string>(["none", "viewer", "operator", "admin"]);

const AUDIT_ACTION_BY_OP: Readonly<Record<string, string>> = {
  postGoals: "goal_submit",
  getGoal: "goal_read",
  getGoalEvents: "goal_events_read",
  getGoalStream: "goal_stream_read",
  postGoalKill: "goal_kill",
  postKill: "kill_global",
  getGoalTrace: "trace_export",
  getHealthz: "health_read",
  getReadyz: "ready_read",
};

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

interface OpenApiOperation {
  operationId?: unknown;
  "x-min-role"?: unknown;
}

interface OpenApiDocument {
  paths?: Record<string, Record<string, OpenApiOperation>>;
}

/** Reads every operation's `x-min-role` directly from `contracts/openapi/v1.yaml`. */
export function parseRoleMatrix(openApiYaml: string): Map<string, OperationAuth> {
  const doc = parseYaml(openApiYaml) as OpenApiDocument | null;
  if (!doc || typeof doc !== "object" || !doc.paths || typeof doc.paths !== "object") {
    throw new Error("openapi: missing paths");
  }
  const byOp = new Map<string, OperationAuth>();
  for (const [openApiPath, pathItem] of Object.entries(doc.paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const [methodKey, rawOp] of Object.entries(pathItem)) {
      const method = methodKey.toLowerCase();
      if (!HTTP_METHODS.has(method)) continue;
      if (!rawOp || typeof rawOp !== "object") continue;
      const opId = typeof rawOp.operationId === "string" ? rawOp.operationId : "";
      const minRole = typeof rawOp["x-min-role"] === "string" ? rawOp["x-min-role"] : "";
      if (!opId || !VALID_MIN_ROLES.has(minRole)) {
        throw new Error(`openapi: invalid x-min-role on ${method.toUpperCase()} ${openApiPath}`);
      }
      const entry: OperationAuth = {
        operationId: opId,
        method: method.toUpperCase(),
        openApiPath,
        minRole: minRole as MinRole,
        auditAction: AUDIT_ACTION_BY_OP[opId] ?? opId.toLowerCase(),
      };
      byOp.set(opId, entry);
      byOp.set(`${entry.method} ${openApiPath}`, entry);
    }
  }
  return byOp;
}

export function hashToken(token: string): Buffer {
  return Buffer.from(createHash("sha256").update(token).digest("hex"), "hex");
}

export interface RoleTokenHashes {
  viewer: Buffer;
  operator: Buffer;
  admin: Buffer;
}

export function hashRoleTokens(tokens: Record<Role, string>): RoleTokenHashes {
  return {
    viewer: hashToken(tokens.viewer),
    operator: hashToken(tokens.operator),
    admin: hashToken(tokens.admin),
  };
}

export type DigestCompare = (a: Buffer, b: Buffer) => boolean;

function defaultCompare(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Constant-time Bearer token check (design D-2).
 * Always compares against ALL three role hashes (viewer, operator, admin) without early return.
 */
export function authenticateBearer(
  authorizationHeader: string | undefined,
  hashes: RoleTokenHashes,
  compare: DigestCompare = defaultCompare,
): Role | null {
  if (typeof authorizationHeader !== "string") return null;
  if (!authorizationHeader.startsWith("Bearer ")) return null;
  const token = authorizationHeader.slice("Bearer ".length);
  if (token.length === 0 || /\s/.test(token)) return null;

  const digest = hashToken(token);
  const isViewer = compare(digest, hashes.viewer);
  const isOperator = compare(digest, hashes.operator);
  const isAdmin = compare(digest, hashes.admin);

  let matched: Role | null = null;
  if (isViewer) matched = "viewer";
  if (isOperator) matched = "operator";
  if (isAdmin) matched = "admin";
  return matched;
}

export function checkRole(role: Role | null, minRole: MinRole): "allowed" | "unauthenticated" | "forbidden" {
  if (minRole === "none") return "allowed";
  if (role === null) return "unauthenticated";
  return ROLE_RANK[role] >= ROLE_RANK[minRole] ? "allowed" : "forbidden";
}

const LOOPBACK_WITH_PORT_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/i;

/**
 * Validates the HTTP Host header against loopback addresses (C7-API-02).
 * When `expectedPort` is provided, the port in Host MUST equal it.
 */
export function isLoopbackHost(
  hostHeader: string | undefined,
  expectedPort: number | null,
  allowNonLoopback: boolean,
): boolean {
  if (allowNonLoopback) return true;
  if (typeof hostHeader !== "string" || hostHeader.length === 0) return false;
  const match = LOOPBACK_WITH_PORT_RE.exec(hostHeader);
  if (!match) return false;
  const portNum = Number(match[1]);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  if (expectedPort !== null && portNum !== expectedPort) return false;
  return true;
}
