import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { NextResponse } from "next/server";
import type { RowDataPacket } from "mysql2/promise";
import { isAuthError, jsonError, requireUser } from "@/lib/auth";
import { query } from "@/lib/db";
import { getUploadRoot } from "@/lib/file-storage";
import { normalizeOptionalUuid, sanitizeStorageName } from "@/lib/file-utils";
import { getUploadSessionPaths, MAX_UPLOAD_BYTES, type UploadSession } from "@/lib/upload-sessions";

export const runtime = "nodejs";

const MAX_CONCURRENT_SESSIONS = 20;
const STALE_SESSION_MS = 24 * 60 * 60 * 1000;

async function inspectPendingUploadSessions(ownerId: string) {
  const directory = join(getUploadRoot(), ".tmp", ownerId);
  const files = await readdir(directory).catch(() => [] as string[]);
  const now = Date.now();
  let activeCount = 0;
  let reservedBytes = 0;

  for (const entry of files) {
    if (!entry.endsWith(".json")) continue;
    const metaPath = join(directory, entry);
    const partPath = join(directory, `${entry.slice(0, -5)}.part`);
    try {
      const info = await stat(metaPath);
      if (now - info.mtimeMs > STALE_SESSION_MS) {
        await Promise.all([
          unlink(metaPath).catch(() => undefined),
          unlink(partPath).catch(() => undefined)
        ]);
        continue;
      }
      const session = JSON.parse(await readFile(metaPath, "utf8")) as Partial<UploadSession>;
      const sessionBytes = Number(session.sizeBytes ?? 0);
      if (Number.isSafeInteger(sessionBytes) && sessionBytes > 0) {
        reservedBytes += sessionBytes;
      }
      activeCount += 1;
    } catch {
      await Promise.all([
        unlink(metaPath).catch(() => undefined),
        unlink(partPath).catch(() => undefined)
      ]);
    }
  }

  return { activeCount, reservedBytes };
}

export async function POST(request: Request) {
  const context = requireUser(request);
  if (isAuthError(context)) return context.errorResponse;
  const payload = await request.json().catch(() => null);
  const sizeBytes = Number(payload?.sizeBytes);
  let folderId: string | null;
  let name: string;
  try {
    name = sanitizeStorageName(payload?.name);
    folderId = normalizeOptionalUuid(payload?.folderId);
  } catch (error) {
    return jsonError(error instanceof Error ? error.message : "업로드 정보가 올바르지 않습니다.");
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_UPLOAD_BYTES) {
    return jsonError("파일은 10GB 이하로 업로드할 수 있습니다.", 413);
  }
  const mimeType =
    typeof payload?.mimeType === "string"
      ? payload.mimeType.slice(0, 255).replace(/[\u0000-\u001f\u007f]/g, "") ||
        "application/octet-stream"
      : "application/octet-stream";
  try {
    if (folderId) {
      const [folder] = await query<RowDataPacket & { id: string }>(
        "SELECT id FROM cloud_folders WHERE id = ? AND owner_id = ? AND deleted_at IS NULL LIMIT 1",
        [folderId, context.user.id]
      );
      if (!folder) return jsonError("폴더를 찾을 수 없습니다.", 404);
    }

    const [{ activeCount, reservedBytes }, usageRows] = await Promise.all([
      inspectPendingUploadSessions(context.user.id),
      query<RowDataPacket & { used_bytes: number; quota_bytes: number }>(
        "SELECT COALESCE(SUM(f.size_bytes), 0) AS used_bytes, u.storage_quota_bytes AS quota_bytes FROM cloud_users u LEFT JOIN cloud_files f ON f.owner_id = u.id WHERE u.id = ? GROUP BY u.id",
        [context.user.id]
      )
    ]);
    if (activeCount >= MAX_CONCURRENT_SESSIONS) {
      return jsonError("동시에 진행할 수 있는 업로드 세션 수를 초과했습니다.", 429);
    }
    const usage = usageRows[0];
    if (usage && Number(usage.used_bytes) + reservedBytes + sizeBytes > Number(usage.quota_bytes)) {
      return jsonError("저장 공간이 부족합니다.", 413);
    }

    const id = randomUUID();
    const session: UploadSession = {
      id,
      ownerId: context.user.id,
      folderId,
      name,
      mimeType,
      sizeBytes
    };
    const paths = getUploadSessionPaths(context.user.id, id);
    await mkdir(paths.directory, { recursive: true });
    await writeFile(paths.metadata, JSON.stringify(session), { flag: "wx" });
    await writeFile(paths.part, Buffer.alloc(0), { flag: "wx" });
    return NextResponse.json({ uploadId: id, offset: 0 }, { status: 201 });
  } catch (error) {
    console.error("[uploads/post] failed:", error);
    return jsonError("업로드를 준비하지 못했습니다.", 500);
  }
}
