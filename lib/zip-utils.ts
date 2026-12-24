import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXTRACT_BYTES,
  normalizeArchivePath
} from "@/lib/archive-utils";

export type ZipListedEntry = { path: string; sourcePath: string; size: number; folder: boolean };

function openZip(filePath: string) {
  return yauzl.openPromise(filePath, {
    lazyEntries: true,
    decodeStrings: true,
    validateEntrySizes: true,
    strictFileNames: false
  });
}

export async function listZipEntries(filePath: string, signal?: AbortSignal): Promise<ZipListedEntry[]> {
  const zip = await openZip(filePath);
  return new Promise((resolve, reject) => {
    const entries: ZipListedEntry[] = [];
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      zip.close();
      if (error) reject(error);
      else resolve(entries);
    };
    const abort = () => finish(new DOMException("ZIP 파일 작업이 취소되었습니다.", "AbortError"));
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    zip.on("error", (error) => finish(error));
    zip.on("entry", (entry) => {
      if (entries.length >= MAX_ARCHIVE_ENTRIES) {
        finish(new Error("압축 파일 내부 항목이 너무 많습니다."));
        return;
      }
      const normalized = normalizeArchivePath(entry.fileName);
      if (normalized) {
        entries.push({
          path: normalized,
          sourcePath: entry.fileName,
          size: entry.uncompressedSize,
          folder: entry.fileName.endsWith("/") || entry.fileName.endsWith("\\")
        });
      }
      zip.readEntry();
    });
    zip.once("end", () => finish());
    zip.readEntry();
  });
}

export async function extractZipEntry(
  filePath: string,
  entryPath: string,
  outputDirectory: string,
  signal?: AbortSignal
): Promise<{ path: string }> {
  const zip = await openZip(filePath);
  const resolvedRoot = path.resolve(outputDirectory);
  return new Promise<{ path: string }>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, result?: { path: string }) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      zip.close();
      if (error) reject(error);
      else if (result) resolve(result);
      else reject(new Error("ZIP 파일 내부 항목을 찾을 수 없습니다."));
    };
    const abort = () => finish(new DOMException("ZIP 파일 작업이 취소되었습니다.", "AbortError"));
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    zip.on("error", (error) => finish(error));
    zip.on("entry", (entry) => {
      if (
        normalizeArchivePath(entry.fileName) !== entryPath ||
        entry.fileName.endsWith("/") ||
        entry.fileName.endsWith("\\")
      ) {
        zip.readEntry();
        return;
      }
      if (entry.uncompressedSize > MAX_ARCHIVE_EXTRACT_BYTES) {
        finish(new Error("25 MB를 초과하는 압축 내부 파일은 미리 볼 수 없습니다."));
        return;
      }
      const destination = path.resolve(resolvedRoot, ...entryPath.split("/"));
      if (destination !== resolvedRoot && !destination.startsWith(resolvedRoot + path.sep)) {
        finish(new Error("압축 파일 내부 경로가 올바르지 않습니다."));
        return;
      }
      void mkdir(path.dirname(destination), { recursive: true })
        .then(
          () =>
            new Promise<void>((streamResolve, streamReject) => {
              zip.openReadStream(entry, (error, stream) => {
                if (error) {
                  streamReject(error);
                  return;
                }
                let extractedBytes = 0;
                const sizeGuard = new Transform({
                  transform(chunk: Buffer, _encoding, callback) {
                    extractedBytes += chunk.length;
                    if (extractedBytes > MAX_ARCHIVE_EXTRACT_BYTES) {
                      callback(new Error("25 MB를 초과하는 압축 내부 파일은 미리 볼 수 없습니다."));
                      return;
                    }
                    callback(null, chunk);
                  }
                });
                void pipeline(stream, sizeGuard, createWriteStream(destination), { signal }).then(
                  streamResolve,
                  streamReject
                );
              });
            })
        )
        .then(
          () => finish(undefined, { path: destination }),
          (error: unknown) =>
            finish(error instanceof Error ? error : new Error("ZIP 내부 파일을 추출하지 못했습니다."))
        );
    });
    zip.once("end", () => finish());
    zip.readEntry();
  });
}
