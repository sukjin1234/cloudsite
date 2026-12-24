import { NextResponse } from "next/server";
import {
  getSessionCookieOptions,
  revokeSessionFromRequest,
  SESSION_COOKIE,
  verifySameOrigin
} from "@/lib/auth";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const originError = verifySameOrigin(request);
  if (originError) {
    return originError;
  }

  revokeSessionFromRequest(request);
  const response = NextResponse.json(
    { ok: true },
    { headers: { "Cache-Control": "no-store" } }
  );
  response.cookies.set(SESSION_COOKIE, "", {
    ...getSessionCookieOptions(),
    expires: new Date(0),
    maxAge: 0
  });
  return response;
}
