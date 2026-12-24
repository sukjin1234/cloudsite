import { NextResponse } from "next/server";
import {
  createSessionToken,
  getSessionCookieOptions,
  readJsonBody,
  SESSION_COOKIE,
  verifySameOrigin
} from "@/lib/auth";
import { query } from "@/lib/db";
import { verifyPassword } from "@/lib/password";
import { checkRateLimit, getClientIp, resetRateLimit } from "@/lib/rate-limit";
import type { RowDataPacket } from "mysql2/promise";

export const runtime = "nodejs";

type UserRow = RowDataPacket & {
  id: string;
  password_hash: string;
  username: string;
};

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_IP_LIMIT = 30;
const LOGIN_ACCOUNT_LIMIT = 10;
const LOGIN_USERNAME_GLOBAL_LIMIT = 20;
const MAX_CONCURRENT_SCRYPT = 8;
const DUMMY_PASSWORD_HASH =
  "scrypt$00112233445566778899aabbccddeeff$" + "0".repeat(128);

let activeScryptCount = 0;

export async function POST(request: Request) {
  const originError = verifySameOrigin(request);
  if (originError) {
    return originError;
  }

  const { data: payload, tooLarge } = await readJsonBody<{ username?: unknown; password?: unknown }>(
    request,
    4 * 1024
  );
  if (tooLarge) {
    return NextResponse.json(
      { error: "요청 크기가 너무 큽니다." },
      { status: 413, headers: { "Cache-Control": "no-store" } }
    );
  }

  const username = typeof payload?.username === "string" ? payload.username.trim() : "";
  const password = typeof payload?.password === "string" ? payload.password : "";

  if (!username || username.length > 320 || !password || password.length > 128) {
    return NextResponse.json(
      { error: "아이디와 비밀번호를 입력하세요." },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const clientIp = getClientIp(request);
  const normalizedUsername = username.toLowerCase();
  const accountKey = `${clientIp}:${normalizedUsername}`;

  const ipLimit = checkRateLimit("login-ip", clientIp, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS);
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { error: "로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요." },
      {
        status: 429,
        headers: { "Cache-Control": "no-store", "Retry-After": String(ipLimit.retryAfterSeconds) }
      }
    );
  }

  const accountLimit = checkRateLimit(
    "login-account",
    accountKey,
    LOGIN_ACCOUNT_LIMIT,
    LOGIN_WINDOW_MS
  );
  if (!accountLimit.allowed) {
    return NextResponse.json(
      { error: "로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요." },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(accountLimit.retryAfterSeconds)
        }
      }
    );
  }

  const globalUsernameLimit = checkRateLimit(
    "login-username",
    normalizedUsername,
    LOGIN_USERNAME_GLOBAL_LIMIT,
    LOGIN_WINDOW_MS
  );
  if (!globalUsernameLimit.allowed) {
    return NextResponse.json(
      { error: "해당 계정의 로그인 시도가 일시적으로 제한되었습니다. 잠시 후 다시 시도하세요." },
      {
        status: 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(globalUsernameLimit.retryAfterSeconds)
        }
      }
    );
  }

  if (activeScryptCount >= MAX_CONCURRENT_SCRYPT) {
    return NextResponse.json(
      { error: "로그인 요청이 혼잡합니다. 잠시 후 다시 시도하세요." },
      { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "3" } }
    );
  }

  activeScryptCount += 1;
  try {
    const [user] = await query<UserRow>(
      "SELECT id, username, password_hash FROM cloud_users WHERE username = ? LIMIT 1",
      [username]
    );
    const passwordMatches = await verifyPassword(
      password,
      user?.password_hash ?? DUMMY_PASSWORD_HASH
    );
    if (!user || !passwordMatches) {
      return NextResponse.json(
        { error: "아이디 또는 비밀번호를 확인하세요." },
        { status: 401, headers: { "Cache-Control": "no-store" } }
      );
    }

    resetRateLimit("login-account", accountKey);
    resetRateLimit("login-username", normalizedUsername);
    const sessionUser = { id: user.id, username: user.username };
    const response = NextResponse.json(
      { user: sessionUser },
      { headers: { "Cache-Control": "no-store" } }
    );
    response.cookies.set(
      SESSION_COOKIE,
      createSessionToken(sessionUser, user.password_hash),
      getSessionCookieOptions()
    );
    return response;
  } catch (error) {
    console.error("[auth/login] failed:", error);
    return NextResponse.json(
      { error: "로그인을 처리하지 못했습니다." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  } finally {
    activeScryptCount = Math.max(0, activeScryptCount - 1);
  }
}
