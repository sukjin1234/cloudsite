import { NextResponse } from "next/server";
import { getSessionCookieOptions, SESSION_COOKIE, verifySameOrigin } from "@/lib/auth";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const originError = verifySameOrigin(request);
  if (originError) {
    return originError;
  }

  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, "", {
    ...getSessionCookieOptions(),
    expires: new Date(0),
    maxAge: 0
  });
  return response;
}
