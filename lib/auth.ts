import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { RowDataPacket } from "mysql2/promise";
import { query } from "@/lib/db";
import { isUuid } from "@/lib/file-utils";

export const SESSION_COOKIE = "cloud_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24;
const FILE_PREVIEW_TTL_SECONDS = 60 * 5;
const PWV_CACHE_TTL_MS = 30 * 1000;
const MAX_REVOKED_SESSIONS = 10_000;
const DEFAULT_MAX_JSON_BYTES = 64 * 1024;

export type AuthenticatedUser = {
  id: string;
  username: string;
};

type SessionPayload = AuthenticatedUser & {
  expiresAt: number;
  jti: string;
  pwv: string;
};

type AuthenticatedContext = {
  user: AuthenticatedUser;
  pwv: string;
};

type AuthError = {
  errorResponse: NextResponse;
};

type CachedPwv = {
  pwv: string | null;
  checkedAt: number;
};

type AuthGlobalState = {
  revokedSessions: Map<string, number>;
  userPwvCache: Map<string, CachedPwv>;
  pendingPwvRefresh: Map<string, Promise<string | null>>;
};

const globalAuth = globalThis as typeof globalThis & { __cloudAuthState?: AuthGlobalState };
const authState: AuthGlobalState =
  globalAuth.__cloudAuthState ??
  (globalAuth.__cloudAuthState = {
    revokedSessions: new Map<string, number>(),
    userPwvCache: new Map<string, CachedPwv>(),
    pendingPwvRefresh: new Map<string, Promise<string | null>>()
  });

const { revokedSessions, userPwvCache, pendingPwvRefresh } = authState;

function getSessionSecret() {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_SECRET은 32자 이상이어야 합니다.");
  }
  return secret;
}

function signDomain(domain: "session" | "preview" | "pwv", value: string) {
  return createHmac("sha256", getSessionSecret())
    .update(`${domain}:${value}`)
    .digest("base64url");
}

export function createPasswordVersion(passwordHash: string) {
  return signDomain("pwv", passwordHash).slice(0, 22);
}

export function cacheUserPasswordVersion(userId: string, passwordHash: string) {
  userPwvCache.set(userId, {
    pwv: createPasswordVersion(passwordHash),
    checkedAt: Date.now()
  });
}

function pruneRevokedSessions(nowSeconds: number) {
  if (revokedSessions.size < MAX_REVOKED_SESSIONS) return;
  for (const [jti, exp] of revokedSessions) {
    if (exp <= nowSeconds) revokedSessions.delete(jti);
  }
  while (revokedSessions.size >= MAX_REVOKED_SESSIONS) {
    const oldest = revokedSessions.keys().next().value;
    if (oldest === undefined) break;
    revokedSessions.delete(oldest);
  }
}

function refreshUserPwv(userId: string): Promise<string | null> {
  const inFlight = pendingPwvRefresh.get(userId);
  if (inFlight) {
    return inFlight;
  }
  const task = (async () => {
    try {
      const [row] = await query<RowDataPacket & { password_hash: string }>(
        "SELECT password_hash FROM cloud_users WHERE id = ? LIMIT 1",
        [userId]
      );
      const pwv = row?.password_hash ? createPasswordVersion(row.password_hash) : null;
      userPwvCache.set(userId, { pwv, checkedAt: Date.now() });
      return pwv;
    } catch {
      return userPwvCache.get(userId)?.pwv ?? null;
    } finally {
      pendingPwvRefresh.delete(userId);
    }
  })();
  pendingPwvRefresh.set(userId, task);
  return task;
}

export async function verifyActiveSessionUser(userId: string, pwv: string): Promise<boolean> {
  const cached = userPwvCache.get(userId);
  if (cached && Date.now() - cached.checkedAt < PWV_CACHE_TTL_MS) {
    return cached.pwv !== null && cached.pwv === pwv;
  }
  const latestPwv = await refreshUserPwv(userId);
  return latestPwv !== null && latestPwv === pwv;
}

export function createSessionToken(user: AuthenticatedUser, passwordHash: string) {
  const pwv = createPasswordVersion(passwordHash);
  userPwvCache.set(user.id, { pwv, checkedAt: Date.now() });
  const payload: SessionPayload = {
    ...user,
    expiresAt: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
    jti: randomBytes(16).toString("base64url"),
    pwv
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encodedPayload}.${signDomain("session", encodedPayload)}`;
}

export function createFilePreviewToken(ownerId: string, fileId: string) {
  const expiresAt = Math.floor(Date.now() / 1000) + FILE_PREVIEW_TTL_SECONDS;
  const payload = `${ownerId}.${fileId}.${expiresAt}`;
  return `${payload}.${signDomain("preview", payload)}`;
}

export function verifyFilePreviewToken(token: string) {
  const [ownerId, fileId, rawExpiresAt, signature, extra] = token.split(".");
  const expiresAt = Number(rawExpiresAt);
  if (
    extra ||
    !ownerId ||
    !fileId ||
    !rawExpiresAt ||
    !signature ||
    !isUuid(ownerId) ||
    !isUuid(fileId) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Math.floor(Date.now() / 1000)
  ) {
    return null;
  }

  try {
    const payload = `${ownerId}.${fileId}.${expiresAt}`;
    const expected = Buffer.from(signDomain("preview", payload), "base64url");
    const received = Buffer.from(signature, "base64url");
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
      return null;
    }
    return { fileId, ownerId };
  } catch {
    return null;
  }
}

function readSessionToken(token: string): SessionPayload | null {
  const [encodedPayload, signature, extra] = token.split(".");
  if (!encodedPayload || !signature || extra) {
    return null;
  }

  let expected: Buffer;
  let received: Buffer;
  try {
    expected = Buffer.from(signDomain("session", encodedPayload), "base64url");
    received = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }

  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8")
    ) as Partial<SessionPayload>;
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (
      typeof payload.id !== "string" ||
      !isUuid(payload.id) ||
      typeof payload.username !== "string" ||
      typeof payload.expiresAt !== "number" ||
      payload.expiresAt <= nowSeconds ||
      typeof payload.jti !== "string" ||
      payload.jti.length < 16 ||
      typeof payload.pwv !== "string" ||
      payload.pwv.length < 16
    ) {
      return null;
    }

    const revokedExp = revokedSessions.get(payload.jti);
    if (revokedExp && revokedExp > nowSeconds) {
      return null;
    }

    const cached = userPwvCache.get(payload.id);
    if (cached) {
      if (cached.pwv === null || cached.pwv !== payload.pwv) {
        return null;
      }
      if (Date.now() - cached.checkedAt >= PWV_CACHE_TTL_MS) {
        void refreshUserPwv(payload.id);
      }
    } else {
      void refreshUserPwv(payload.id);
    }

    return {
      id: payload.id,
      username: payload.username,
      expiresAt: payload.expiresAt,
      jti: payload.jti,
      pwv: payload.pwv
    };
  } catch {
    return null;
  }
}

function extractSessionCookie(request: Request): string | null {
  const cookieHeader = request.headers.get("cookie") ?? "";
  const entry = cookieHeader
    .split(";")
    .map((value) => value.trim())
    .find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  return entry ? entry.slice(SESSION_COOKIE.length + 1) : null;
}

export function revokeSessionFromRequest(request: Request) {
  const token = extractSessionCookie(request);
  if (!token) return;
  const session = readSessionToken(token);
  if (!session) return;
  pruneRevokedSessions(Math.floor(Date.now() / 1000));
  revokedSessions.set(session.jti, session.expiresAt);
}

export function getSessionCookieOptions() {
  return {
    httpOnly: true,
    maxAge: SESSION_TTL_SECONDS,
    path: "/",
    sameSite: "strict" as const,
    secure: process.env.NODE_ENV === "production"
  };
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizeHost(host: string) {
  return host.trim().toLowerCase().replace(/:(80|443)$/, "");
}

function getExpectedHost(request: Request): string | null {
  const raw =
    request.headers.get("x-forwarded-host") ||
    request.headers.get("host");
  if (!raw) return null;
  const first = raw.split(",")[0];
  return first ? normalizeHost(first) || null : null;
}

export function verifySameOrigin(request: Request): NextResponse | null {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) {
    return null;
  }

  const fetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return NextResponse.json({ error: "허용되지 않은 교차 출처 요청입니다." }, { status: 403 });
  }

  const expectedHost = getExpectedHost(request);
  const origin = request.headers.get("origin");
  if (origin) {
    if (origin === "null") {
      // Browsers serialize Origin as "null" for some same-origin requests (e.g. a page under a
      // no-referrer policy) and for opaque origins such as sandboxed iframes. Accept it only when
      // the browser attests the request is same-origin; opaque origins report "cross-site".
      if (fetchSite !== "same-origin") {
        return NextResponse.json({ error: "허용되지 않은 교차 출처 요청입니다." }, { status: 403 });
      }
      return null;
    }
    try {
      const originHost = normalizeHost(new URL(origin).host);
      if (!expectedHost || originHost !== expectedHost) {
        return NextResponse.json({ error: "허용되지 않은 교차 출처 요청입니다." }, { status: 403 });
      }
    } catch {
      return NextResponse.json({ error: "요청 출처가 올바르지 않습니다." }, { status: 403 });
    }
    return null;
  }

  const referer = request.headers.get("referer");
  if (referer && expectedHost) {
    try {
      if (normalizeHost(new URL(referer).host) !== expectedHost) {
        return NextResponse.json({ error: "허용되지 않은 교차 출처 요청입니다." }, { status: 403 });
      }
    } catch {
      return NextResponse.json({ error: "요청 출처가 올바르지 않습니다." }, { status: 403 });
    }
  }

  return null;
}

export async function readJsonBody<T = Record<string, unknown>>(
  request: Request,
  maxBytes = DEFAULT_MAX_JSON_BYTES
): Promise<{ data: T | null; tooLarge: boolean }> {
  const declaredLength = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { data: null, tooLarge: true };
  }

  if (!request.body) {
    return { data: null, tooLarge: false };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { data: null, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { data: null, tooLarge: false };
  }

  if (total === 0) {
    return { data: null, tooLarge: false };
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return {
      data: JSON.parse(Buffer.from(combined).toString("utf8")) as T,
      tooLarge: false
    };
  } catch {
    return { data: null, tooLarge: false };
  }
}

export function requireUser(request: Request): AuthenticatedContext | AuthError {
  const originError = verifySameOrigin(request);
  if (originError) {
    return { errorResponse: originError };
  }

  const token = extractSessionCookie(request);
  const session = token ? readSessionToken(token) : null;

  if (!session) {
    return {
      errorResponse: NextResponse.json(
        { error: "로그인이 필요합니다." },
        { status: 401, headers: { "Cache-Control": "private, no-store" } }
      )
    };
  }

  return {
    user: { id: session.id, username: session.username },
    pwv: session.pwv
  };
}

export function isAuthError(
  value: AuthenticatedContext | AuthError
): value is AuthError {
  return "errorResponse" in value;
}

export function jsonError(message: string, status = 400) {
  return NextResponse.json(
    { error: message },
    { status, headers: { "Cache-Control": "private, no-store" } }
  );
}
