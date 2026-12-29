import type { PreviewKind, WebEditorEngine } from "@/lib/types";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const TEXT_EXTENSIONS = new Set([
  "csv",
  "css",
  "html",
  "js",
  "json",
  "log",
  "md",
  "markdown",
  "ts",
  "tsv",
  "txt",
  "xml",
  "yaml",
  "yml"
]);

const HWP_EXTENSIONS = new Set([
  "hwp",
  "hwpx",
  "hml"
]);

const OFFICE_EXTENSIONS = new Set([
  "doc",
  "odp",
  "ods",
  "odt",
  "potm",
  "potx",
  "ppsm",
  "ppsx",
  "ppt",
  "pptm",
  "pptx",
  "rtf",
  "xls"
]);

const DOCUMENT_EXTENSIONS = new Set([
  "docx",
  "docm",
  "dotx",
  "dotm"
]);

const SPREADSHEET_EXTENSIONS = new Set([
  "xlsx",
  "xlsm",
  "xltx",
  "xltm"
]);

const OFFICE_NATIVE_EDIT_EXTENSIONS = new Set([
  "docx",
  "docm",
  "dotx",
  "dotm",
  "xlsx",
  "xlsm",
  "xltx",
  "xltm",
  "pptx",
  "pptm",
  "potx",
  "potm",
  "ppsx",
  "ppsm"
]);

const OFFICE_LEGACY_CONVERT_MAP: Record<string, "docx" | "xlsx" | "pptx"> = {
  doc: "docx",
  rtf: "docx",
  odt: "docx",
  xls: "xlsx",
  ods: "xlsx",
  ppt: "pptx",
  odp: "pptx"
};

const DELIMITED_SPREADSHEET_EXTENSIONS = new Set(["csv", "tsv"]);

export const WEB_EDITOR_MAX_BYTES = 50 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(["avif", "bmp", "gif", "jpeg", "jpg", "png", "svg", "webp"]);
const AUDIO_EXTENSIONS = new Set(["aac", "flac", "m4a", "mp3", "ogg", "wav"]);
const VIDEO_EXTENSIONS = new Set(["m4v", "mkv", "mov", "mp4", "mpeg", "mpg", "webm"]);

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function normalizeOptionalUuid(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || trimmed === "root" || trimmed === "null") {
    return null;
  }

  if (!isUuid(trimmed)) {
    throw new Error("Invalid UUID");
  }

  return trimmed;
}

export function validateDisplayName(
  value: unknown,
  options: { maxLength: number; label: string }
): string {
  if (typeof value !== "string") {
    throw new Error(`${options.label} is required`);
  }

  const name = value.trim();
  if (!name) {
    throw new Error(`${options.label} is required`);
  }

  if (name.length > options.maxLength) {
    throw new Error(`${options.label} is too long`);
  }

  if (/[\\/\0]/.test(name)) {
    throw new Error(`${options.label} cannot contain slashes`);
  }

  if (name === "." || name === "..") {
    throw new Error(`${options.label} is invalid`);
  }

  return name;
}

export function validateWindowsDisplayName(
  value: unknown,
  options: { maxLength: number; label: string }
): string {
  const name = validateDisplayName(value, options);
  if (/[<>:"/\\|?*]/.test(name)) {
    throw new Error("이름에 사용할 수 없는 문자가 있습니다. \\ / : * ? \" < > |");
  }
  return name;
}

export function ensureTextFileExtension(name: string): string {
  const clean = name.trim().replace(/\.+$/, "");
  const dot = clean.lastIndexOf(".");
  return dot > 0 ? clean : `${clean}.txt`;
}

export function sanitizeStorageName(fileName: string): string {
  const fallback = "upload";
  const sanitized = fileName
    .normalize("NFKC")
    .replace(/[\\/\0]/g, "-")
    .replace(/[\u0001-\u001f\u007f]/g, "")
    .trim();

  const trimmed = sanitized.slice(0, 180);
  if (!trimmed || trimmed === "." || trimmed === "..") {
    return fallback;
  }
  return trimmed;
}

export function uniqueDisplayName(name: string, existingNames: string[], maxLength: number) {
  const taken = new Set(existingNames.map((existing) => existing.toLocaleLowerCase()));
  if (!taken.has(name.toLocaleLowerCase())) {
    return name;
  }

  const extensionIndex = name.lastIndexOf(".");
  const hasExtension = extensionIndex > 0;
  const base = hasExtension ? name.slice(0, extensionIndex) : name;
  const extension = hasExtension ? name.slice(extensionIndex) : "";
  for (let suffix = 2; suffix < 100000; suffix += 1) {
    const marker = ` (${suffix})`;
    const candidate = `${base.slice(0, maxLength - marker.length - extension.length)}${marker}${extension}`;
    if (!taken.has(candidate.toLocaleLowerCase())) {
      return candidate;
    }
  }

  throw new Error("고유한 이름을 만들지 못했습니다.");
}

export function sanitizeStorageKeyName(fileName: string, fallbackBase: string): string {
  const extension = getFileExtension(fileName).replace(/[^a-z0-9]/g, "").slice(0, 16);
  const nameWithoutExtension = fileName.replace(/\.[^.]*$/, "");
  const asciiBase = nameWithoutExtension
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._ -]/g, "-")
    .replace(/[\s.]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 80);
  const base = asciiBase || fallbackBase;

  return extension ? `${base}.${extension}` : base;
}

export function getFileExtension(fileName: string): string {
  const name = fileName.toLowerCase();
  const index = name.lastIndexOf(".");
  return index >= 0 ? name.slice(index + 1) : "";
}

export function getWebEditorEngine(fileName: string, mimeType = ""): WebEditorEngine | null {
  const extension = getFileExtension(fileName);
  const mime = mimeType.toLowerCase();

  if (HWP_EXTENSIONS.has(extension) || mime.includes("hwp") || mime.includes("hangul")) {
    return "hwp";
  }

  if (
    OFFICE_NATIVE_EDIT_EXTENSIONS.has(extension) ||
    extension in OFFICE_LEGACY_CONVERT_MAP ||
    DELIMITED_SPREADSHEET_EXTENSIONS.has(extension) ||
    mime.includes("wordprocessingml") ||
    mime.includes("spreadsheetml") ||
    mime.includes("presentationml")
  ) {
    return "office";
  }

  return null;
}

export function getConvertedOfficeExtension(fileName: string): "docx" | "xlsx" | "pptx" | null {
  const extension = getFileExtension(fileName);
  return OFFICE_LEGACY_CONVERT_MAP[extension] ?? null;
}

export function isDelimitedSpreadsheet(fileName: string): boolean {
  return DELIMITED_SPREADSHEET_EXTENSIONS.has(getFileExtension(fileName));
}

const PLAIN_TEXT_EDIT_EXTENSIONS = new Set(["txt", "md", "markdown"]);

/** Plain-text files edited in place in the preview panel (no web document editor). */
export function isPlainTextEditableFile(fileName: string): boolean {
  return PLAIN_TEXT_EDIT_EXTENSIONS.has(getFileExtension(fileName));
}

export function isMarkdownFile(fileName: string): boolean {
  const extension = getFileExtension(fileName);
  return extension === "md" || extension === "markdown";
}

export function isServerEditableFile(fileName: string): boolean {
  const extension = getFileExtension(fileName);
  return (
    PLAIN_TEXT_EDIT_EXTENSIONS.has(extension) ||
    HWP_EXTENSIONS.has(extension) ||
    OFFICE_NATIVE_EDIT_EXTENSIONS.has(extension) ||
    DELIMITED_SPREADSHEET_EXTENSIONS.has(extension)
  );
}

export function isBinaryEditableFile(fileName: string): boolean {
  const extension = getFileExtension(fileName);
  return HWP_EXTENSIONS.has(extension) || OFFICE_NATIVE_EDIT_EXTENSIONS.has(extension);
}

export function getMimeTypeForExtension(extension: string): string {
  switch (extension.toLowerCase()) {
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "docm":
      return "application/vnd.ms-word.document.macroEnabled.12";
    case "dotx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.template";
    case "dotm":
      return "application/vnd.ms-word.template.macroEnabled.12";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "xlsm":
      return "application/vnd.ms-excel.sheet.macroEnabled.12";
    case "xltx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.template";
    case "xltm":
      return "application/vnd.ms-excel.template.macroEnabled.12";
    case "pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case "pptm":
      return "application/vnd.ms-powerpoint.presentation.macroEnabled.12";
    case "potx":
      return "application/vnd.openxmlformats-officedocument.presentationml.template";
    case "potm":
      return "application/vnd.ms-powerpoint.template.macroEnabled.12";
    case "ppsx":
      return "application/vnd.openxmlformats-officedocument.presentationml.slideshow";
    case "ppsm":
      return "application/vnd.ms-powerpoint.slideshow.macroEnabled.12";
    case "hwp":
      return "application/x-hwp";
    case "hwpx":
      return "application/hwp+zip";
    case "hml":
      return "application/xml";
    case "csv":
      return "text/csv; charset=utf-8";
    case "tsv":
      return "text/tab-separated-values; charset=utf-8";
    case "txt":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

export function getPreviewKind(mimeType: string, fileName: string): PreviewKind {
  const mime = mimeType.toLowerCase();
  const extension = getFileExtension(fileName);

  if (["zip", "7z", "tar"].includes(extension)) {
    return "archive";
  }

  if (HWP_EXTENSIONS.has(extension) || mime.includes("hwp") || mime.includes("hangul")) {
    return "hwp";
  }

  if (mime.startsWith("image/") || IMAGE_EXTENSIONS.has(extension)) {
    return "image";
  }

  if (mime === "application/pdf" || extension === "pdf") {
    return "pdf";
  }

  if (
    DOCUMENT_EXTENSIONS.has(extension) ||
    mime.includes("wordprocessingml")
  ) {
    return "document";
  }

  if (
    SPREADSHEET_EXTENSIONS.has(extension) ||
    mime.includes("spreadsheetml")
  ) {
    return "spreadsheet";
  }

  // Before the text check: Office MIME types contain "xml" ("openxmlformats"), so a .pptx
  // would otherwise be treated as a text file and its binary shown as garbage.
  if (
    OFFICE_EXTENSIONS.has(extension) ||
    mime.includes("officedocument") ||
    mime.includes("msword") ||
    mime.includes("ms-excel") ||
    mime.includes("ms-powerpoint")
  ) {
    return "office";
  }

  if (
    mime.startsWith("text/") ||
    mime.includes("json") ||
    mime.includes("xml") ||
    TEXT_EXTENSIONS.has(extension)
  ) {
    return "text";
  }

  if (mime.startsWith("audio/") || AUDIO_EXTENSIONS.has(extension)) {
    return "audio";
  }

  if (mime.startsWith("video/") || VIDEO_EXTENSIONS.has(extension)) {
    return "video";
  }

  return "unsupported";
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB"];
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const value = bytes / 1024 ** exponent;

  return `${value.toFixed(value >= 10 || exponent === 0 ? 0 : 1)} ${units[exponent]}`;
}
