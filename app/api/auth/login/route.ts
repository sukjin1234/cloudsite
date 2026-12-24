import { NextResponse } from "next/server";
import {
  createSessionToken,
  getSessionCookieOptions,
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
const DUMMY_PASSWORD_HASH =
  "scrypt$00112233445566778899aabbccddeeff$" + "0".repeat(128);

export async function POST(request: Request) {
  const originError = verifySameOrigin(request);
  if (originError) {
    return originError;
  }

  const payload = await request.json().catch(() => null);
  const username = typeof payload?.username === "string" ? payload.username.trim() : "";
  const password = typeof payload?.password === "string" ? payload.password : "";

  if (!username || username.length > 320 || !password || password.length > 128) {
    return NextResponse.json({ error: "아이디와 비밀번호를 입력하세요." }, { status: 400 });
  }

  const clientIp = getClientIp(request);
  const accountKey = `${clientIp}:${username.toLowerCase()}`;
  const ipLimit = checkRateLimit("login-ip", clientIp, LOGIN_IP_LIMIT, LOGIN_WINDOW_MS);
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { error: "로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요." },
      { status: 429, headers: { "Retry-After": String(ipLimit.retryAfterSeconds) } }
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
      { status: 429, headers: { "Retry-After": String(accountLimit.retryAfterSeconds) } }
    );
  }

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
      return NextResponse.json({ error: "아이디 또는 비밀번호를 확인하세요." }, { status: 401 });
    }

    resetRateLimit("login-account", accountKey);
    const sessionUser = { id: user.id, username: user.username };
    const response = NextResponse.json({ user: sessionUser });
    response.cookies.set(
      SESSION_COOKIE,
      createSessionToken(sessionUser),
      getSessionCookieOptions()
    );
    return response;
  } catch (error) {
    console.error("[auth/login] failed:", error);
    return NextResponse.json(
      { error: "로그인을 처리하지 못했습니다." },
      { status: 500 }
    );
  }
}
