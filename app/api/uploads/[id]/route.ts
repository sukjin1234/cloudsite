import { appendFile, readFile, rename, stat, unlink, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { NextResponse } from "next/server";
import type { RowDataPacket } from "mysql2/promise";
import { isAuthError, jsonError, requireUser } from "@/lib/auth";
import { execute, query } from "@/lib/db";
import { getStoredFilePath, getUploadRoot } from "@/lib/file-storage";
import { isUuid, uniqueDisplayName } from "@/lib/file-utils";
import { getUploadSessionPaths, type UploadSession } from "@/lib/upload-sessions";
import type { CloudFile } from "@/lib/types";

export const runtime = "nodejs";
const CHUNK_SIZE = 8 * 1024 * 1024;
const FILE_SELECT = "id, folder_id, name, mime_type, size_bytes, created_at, updated_at, tags";
const activeSessionLocks = new Set<string>();
type Params = { params: Promise<{ id: string }> };
type FileRow = RowDataPacket & CloudFile;

async function loadSession(ownerId: string, id: string) {
  const paths = getUploadSessionPaths(ownerId, id);
  try {
    const session = JSON.parse(await readFile(paths.metadata, "utf8")) as UploadSession;
    if (session.id !== id || session.ownerId !== ownerId) return null;
    const details = await stat(paths.part);
    return { session, paths, offset: details.size };
  } catch {
    return null;
  }
}

export async function GET(request: Request, { params }: Params) {
  const { id } = await params;
  const context = requireUser(request);
  if (isAuthError(context)) return context.errorResponse;
  if (!isUuid(id)) return jsonError("업로드 ID가 올바르지 않습니다.");
  const state = await loadSession(context.user.id, id);
  if (!state) return jsonError("업로드 세션을 찾을 수 없습니다.", 404);
  return NextResponse.json({ offset: state.offset, sizeBytes: state.session.sizeBytes });
}

export async function PUT(request: Request, { params }: Params) {
  const { id } = await params;
  const context = requireUser(request);
  if (isAuthError(context)) return context.errorResponse;
  if (!isUuid(id)) return jsonError("업로드 ID가 올바르지 않습니다.");
  const lockKey = `${context.user.id}:${id}`;
  if (activeSessionLocks.has(lockKey)) {
    return jsonError("이전 파일 조각을 처리 중입니다. 잠시 후 다시 시도하세요.", 409);
  }
  activeSessionLocks.add(lockKey);
  try {
    const state = await loadSession(context.user.id, id);
    if (!state) return jsonError("업로드 세션을 찾을 수 없습니다.", 404);
    const offset = Number(request.headers.get("upload-offset"));
    const declaredLength = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(offset) || offset !== state.offset || !Number.isSafeInteger(declaredLength) || declaredLength < 1 || declaredLength > CHUNK_SIZE || offset + declaredLength > state.session.sizeBytes) {
      return jsonError("업로드 위치가 올바르지 않습니다.", 409);
    }
    const chunk = Buffer.from(await request.arrayBuffer());
    if (chunk.length !== declaredLength || state.offset + chunk.length > state.session.sizeBytes) {
      return jsonError("업로드 크기가 올바르지 않습니다.", 400);
    }
    await appendFile(state.paths.part, chunk);
    return NextResponse.json({ offset: state.offset + chunk.length });
  } catch (error) {
    console.error("[uploads/put] failed:", error);
    return jsonError("파일 조각을 저장하지 못했습니다.", 500);
  } finally {
    activeSessionLocks.delete(lockKey);
  }
}

export async function POST(request: Request, { params }: Params) {
  const { id } = await params;
  const context = requireUser(request);
  if (isAuthError(context)) return context.errorResponse;
  if (!isUuid(id)) return jsonError("업로드 ID가 올바르지 않습니다.");
  const lockKey = `${context.user.id}:${id}`;
  if (activeSessionLocks.has(lockKey)) {
    return jsonError("업로드가 진행 중입니다. 잠시 후 다시 시도하세요.", 409);
  }
  activeSessionLocks.add(lockKey);
  try {
    const state = await loadSession(context.user.id, id);
    if (!state) return jsonError("업로드 세션을 찾을 수 없습니다.", 404);
    if (state.offset !== state.session.sizeBytes) return jsonError("파일 업로드가 아직 끝나지 않았습니다.", 409);
    const [usage] = await query<RowDataPacket & { used_bytes: number; quota_bytes: number }>(
      "SELECT COALESCE(SUM(f.size_bytes), 0) AS used_bytes, u.storage_quota_bytes AS quota_bytes FROM cloud_users u LEFT JOIN cloud_files f ON f.owner_id = u.id WHERE u.id = ? GROUP BY u.id",
      [context.user.id]
    );
    if (usage && Number(usage.used_bytes) + state.session.sizeBytes > Number(usage.quota_bytes)) return jsonError("저장 공간이 부족합니다.", 413);
    if (state.session.folderId) {
      const [folder] = await query<RowDataPacket & { id: string }>("SELECT id FROM cloud_folders WHERE id = ? AND owner_id = ? AND deleted_at IS NULL", [state.session.folderId, context.user.id]);
      if (!folder) return jsonError("폴더를 찾을 수 없습니다.", 404);
    }
    const [names, folderNames] = await Promise.all([
      query<RowDataPacket & { name: string }>(
        "SELECT name FROM cloud_files WHERE owner_id = ? AND folder_id <=> ? AND deleted_at IS NULL",
        [context.user.id, state.session.folderId]
      ),
      query<RowDataPacket & { name: string }>(
        "SELECT name FROM cloud_folders WHERE owner_id = ? AND parent_id <=> ? AND deleted_at IS NULL",
        [context.user.id, state.session.folderId]
      )
    ]);
    const name = uniqueDisplayName(state.session.name, [...names, ...folderNames].map((row) => row.name), 180);
    const fileId = randomUUID();
    const filePath = getStoredFilePath(context.user.id, fileId);
    await mkdir(join(getUploadRoot(), context.user.id), { recursive: true });
    await rename(state.paths.part, filePath);
    try {
      await execute(
        "INSERT INTO cloud_files (id, owner_id, folder_id, name, mime_type, size_bytes) VALUES (?, ?, ?, ?, ?, ?)",
        [fileId, context.user.id, state.session.folderId, name, state.session.mimeType, state.session.sizeBytes]
      );
    } catch (error) {
      await unlink(filePath).catch(() => undefined);
      throw error;
    }
    await unlink(state.paths.metadata).catch(() => undefined);
    const [file] = await query<FileRow>(`SELECT ${FILE_SELECT} FROM cloud_files WHERE id = ? AND owner_id = ?`, [fileId, context.user.id]);
    return NextResponse.json({ file }, { status: 201 });
  } catch (error) {
    console.error("[uploads/complete] failed:", error);
    return jsonError("업로드를 마무리하지 못했습니다.", 500);
  } finally {
    activeSessionLocks.delete(lockKey);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  const { id } = await params;
  const context = requireUser(request);
  if (isAuthError(context)) return context.errorResponse;
  if (!isUuid(id)) return jsonError("업로드 ID가 올바르지 않습니다.");
  const state = await loadSession(context.user.id, id);
  if (!state) return NextResponse.json({ ok: true });
  await Promise.all([unlink(state.paths.part).catch(() => undefined), unlink(state.paths.metadata).catch(() => undefined)]);
  return NextResponse.json({ ok: true });
}
