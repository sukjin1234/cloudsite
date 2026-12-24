import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import type { RowDataPacket } from "mysql2/promise";
import { jsonError } from "@/lib/auth";
import { query } from "@/lib/db";
import { getStoredFilePath } from "@/lib/file-storage";
import { verifyPassword } from "@/lib/password";
import { checkRateLimit, getClientIp, peekRateLimit, resetRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
type Params = { params: Promise<{ token: string }> };

const SHARE_PW_WINDOW_MS = 15 * 60 * 1000;
const SHARE_PW_LIMIT = 10;

function encodeFilename(name: string) {
  return encodeURIComponent(name).replace(/['()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export async function GET(request: Request, { params }: Params) {
  const lookupLimit = checkRateLimit("share-lookup", getClientIp(request), 60, 5 * 60 * 1000);
  if (!lookupLimit.allowed) {
    return NextResponse.json(
      { error: "요청이 너무 많습니다. 잠시 후 다시 시도하세요." },
      { status: 429, headers: { "Retry-After": String(lookupLimit.retryAfterSeconds) } }
    );
  }
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{20,48}$/.test(token)) return jsonError("공유 링크를 찾을 수 없습니다.", 404);
  try {
    const [share] = await query<RowDataPacket & { owner_id: string; file_id: string | null; password_hash: string | null; expires_at: string | null }>(
      "SELECT owner_id, file_id, password_hash, expires_at FROM cloud_shares WHERE token = ? LIMIT 1", [token]
    );
    if (!share || !share.file_id || (share.expires_at && new Date(share.expires_at).getTime() <= Date.now())) {
      return jsonError("공유 파일을 찾을 수 없습니다.", 404);
    }
    if (share.password_hash) {
      const password = request.headers.get("x-share-password") ?? "";
      if (!password) return jsonError("공유 비밀번호를 확인하세요.", 401);
      const key = `${getClientIp(request)}:${token}`;
      const peeked = peekRateLimit("share-pw", key, SHARE_PW_LIMIT);
      if (!peeked.allowed) {
        return NextResponse.json(
          { error: "비밀번호 시도가 너무 많습니다. 잠시 후 다시 시도하세요." },
          { status: 429, headers: { "Retry-After": String(peeked.retryAfterSeconds) } }
        );
      }
      if (password.length > 128 || !(await verifyPassword(password, share.password_hash))) {
        const limited = checkRateLimit("share-pw", key, SHARE_PW_LIMIT, SHARE_PW_WINDOW_MS);
        if (!limited.allowed) {
          return NextResponse.json(
            { error: "비밀번호 시도가 너무 많습니다. 잠시 후 다시 시도하세요." },
            { status: 429, headers: { "Retry-After": String(limited.retryAfterSeconds) } }
          );
        }
        return jsonError("공유 비밀번호를 확인하세요.", 401);
      }
      resetRateLimit("share-pw", key);
    }
    const [file] = await query<RowDataPacket & { id: string; name: string; mime_type: string }>(
      "SELECT id, name, mime_type FROM cloud_files WHERE id = ? AND owner_id = ? AND deleted_at IS NULL", [share.file_id, share.owner_id]
    );
    if (!file) return jsonError("공유 파일을 찾을 수 없습니다.", 404);
    const filePath = getStoredFilePath(share.owner_id, file.id);
    const details = await stat(filePath).catch(() => null);
    if (!details?.isFile()) return jsonError("저장된 파일을 찾을 수 없습니다.", 404);
    const safeFallback = file.name.normalize("NFKD").replace(/[^\x20-\x7e]/g, "_").replace(/["\\;\r\n]/g, "_");
    return new Response(Readable.toWeb(createReadStream(filePath)) as ReadableStream, {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Disposition": `attachment; filename="${safeFallback || "download"}"; filename*=UTF-8''${encodeFilename(file.name)}`,
        "Content-Length": String(details.size),
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Content-Type": file.mime_type || "application/octet-stream",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff"
      }
    });
  } catch (error) {
    console.error("[shares/content] failed:", error);
    return jsonError("공유 파일을 다운로드하지 못했습니다.", 500);
  }
}
