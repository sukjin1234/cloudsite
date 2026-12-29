"use client";

import { type ChangeEvent, type DragEvent, type FormEvent, type PointerEvent, type InputHTMLAttributes, type CSSProperties, type ReactNode, type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Archive, Check, ChevronDown, ChevronRight, Clipboard, Copy, Download, Eye, FileAudio, FileText, FolderPlus, Grid2X2, HardDrive, LoaderCircle, List, LogOut, Maximize2, Menu, Moon, Pencil, Pin, PinOff, Plus, RefreshCw, Save, Search, Scissors, Share2, Sun, Trash2, Upload, X } from "lucide-react";
import hljs from "highlight.js/lib/common";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ensureTextFileExtension, formatFileSize, getPreviewKind, getWebEditorEngine, isMarkdownFile, isPlainTextEditableFile, uniqueDisplayName, WEB_EDITOR_MAX_BYTES } from "@/lib/file-utils";
import type { ArchiveEntry } from "@/lib/archive-utils";
import { parseXlsxPreview, type SpreadsheetPreview } from "@/lib/xlsx-preview";
import type { CloudFile, Folder as CloudFolder, PreviewKind } from "@/lib/types";
import { DocumentEditorModal } from "@/components/document-editor-modal";
import "./windows-explorer.css";

// The office engine is large: load it only when an Office file is previewed.
const OfficePreview = dynamic(() => import("@/components/office-preview").then((mod) => mod.OfficePreview), {
  loading: () => <div className="win-preview-placeholder"><LoaderCircle className="win-spin" /><span>미리보기를 불러오는 중입니다.</span></div>,
  ssr: false
});

type User = { id: string; username: string };
type Crumb = { id: string | null; name: string };
type ExplorerFile = CloudFile & { deleted_at?: string | null; original_path?: string; trash_root_id?: string; trash_root_type?: "file" | "folder" };
type ExplorerFolder = CloudFolder & { deleted_at?: string | null; original_path?: string; trash_root_id?: string; trash_root_type?: "file" | "folder" };
type Listing = { files: ExplorerFile[]; folders: ExplorerFolder[] };
type NodeRef = { id: string; type: "file" | "folder"; trashRootId?: string; trashRootType?: "file" | "folder" };
type Preview =
  | { status: "idle" }
  | { status: "loading"; file: CloudFile }
  | { status: "error"; file: CloudFile; message: string }
  | { status: "blocked"; file: CloudFile; kind: PreviewKind }
  | { status: "ready"; docxBuffer?: ArrayBuffer; file: CloudFile; kind: PreviewKind; spreadsheet?: SpreadsheetPreview; text?: string; url: string };
type SortBy = "name" | "modified" | "type" | "size";
type ClipboardState = { action: "copy" | "cut"; items: NodeRef[] } | null;
type StorageUsage = { usedBytes: number; quotaBytes: number };
type ArchiveView = { file: ExplorerFile; path: string; entries: ArchiveEntry[] };
type UploadProgress = { current: number; total: number; fileName: string; percent: number };
type MoveCollision = { source: NodeRef; sourceName: string; target: NodeRef; targetName: string };
type InlineEdit = { key: string; value: string; surface?: "sidebar" };
type UploadFile = { file: File; path: string[] };
type UploadPlan = { targetId: string | null; files: UploadFile[]; folders: string[][] };
type UploadCollision = { path: string[]; existing: NodeRef; name: string };
type TextEdit = { fileId: string; original: string; draft: string };

type WebkitEntry = {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  file: (success: (file: File) => void, error?: (error: DOMException) => void) => void;
  createReader: () => { readEntries: (success: (entries: WebkitEntry[]) => void, error?: (error: DOMException) => void) => void };
};
type DirectoryHandle = {
  kind: "directory";
  name: string;
  values: () => AsyncIterableIterator<DirectoryHandle | FileHandle>;
};
type FileHandle = { kind: "file"; name: string; getFile: () => Promise<File> };
type DirectoryPickerWindow = Window & { showDirectoryPicker?: () => Promise<DirectoryHandle> };

const HOME: Crumb = { id: null, name: "내 클라우드" };
const TRASH: Crumb = { id: "__trash__", name: "휴지통" };
const FILE_DRAG = "application/x-cloud-file-ids";
const FOLDER_DRAG = "application/x-cloud-folder-ids";
const CHUNK_SIZE = 8 * 1024 * 1024;
const PREVIEW_LIMIT = 20 * 1024 * 1024;
const MIN_FILE_AREA_WIDTH = 160;
const DETAIL_COLUMNS = ["modified", "type", "size"] as const;

async function api<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const response = await fetch(input, { ...init, credentials: "same-origin" });
  const data = await response.json().catch(() => ({})) as T & { error?: string };
  if (response.status === 401) window.dispatchEvent(new Event("cloud-session-expired"));
  if (!response.ok) throw new Error(data.error ?? "요청을 처리하지 못했습니다.");
  return data;
}

function keyOf(item: NodeRef) { return item.type + ":" + item.id; }
function fileType(file: CloudFile) {
  const extension = file.name.split(".").pop()?.toLocaleUpperCase("ko-KR");
  return extension && extension !== file.name.toLocaleUpperCase("ko-KR") ? extension + " 파일" : "파일";
}
function dateLabel(value: string) {
  const date = new Date(value);
  const pad = (number: number) => String(number).padStart(2, "0");
  const hour = date.getHours();
  return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + (hour >= 12 ? "오후" : "오전") + " " + (hour % 12 || 12) + ":" + pad(date.getMinutes());
}
function decodeText(buffer: ArrayBuffer) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
  catch { return new TextDecoder("euc-kr").decode(buffer); }
}
function readWebkitFile(entry: WebkitEntry) {
  return new Promise<File>((resolve, reject) => entry.file(resolve, reject));
}
const SHARE_CACHE = "cloud-share-target";
// Files are read into memory before handing them to the OS share sheet; keep that bounded on phones.
const SHARE_MAX_BYTES = 200 * 1024 * 1024;
/** Files the service worker stored from a Web Share Target POST; the cache is emptied once read. */
async function readSharedFiles() {
  if (!("caches" in window)) return [];
  const cache = await caches.open(SHARE_CACHE);
  const files: File[] = [];
  for (const request of await cache.keys()) {
    const response = await cache.match(request);
    if (!response) continue;
    let name = "shared-file";
    try { name = decodeURIComponent(response.headers.get("X-File-Name") || name); } catch { /* keep default */ }
    const blob = await response.blob();
    files.push(new File([blob], name, { type: blob.type || response.headers.get("Content-Type") || "application/octet-stream" }));
  }
  await caches.delete(SHARE_CACHE);
  return files;
}
function clipboardStamp() {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + "_" + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
}
const IMAGE_EXTENSION: Record<string, string> = { "image/gif": "gif", "image/jpeg": "jpg", "image/png": "png", "image/svg+xml": "svg", "image/webp": "webp" };
/** Screenshots pasted from the OS clipboard arrive as "image.png"; give them a dated, unique name. */
function namePastedFile(file: File, index: number) {
  const generic = !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name);
  if (!generic) return file;
  const ext = IMAGE_EXTENSION[file.type] ?? (file.name.split(".").pop() || "png");
  return new File([file], "붙여넣은 이미지 " + clipboardStamp() + (index ? "-" + (index + 1) : "") + "." + ext, { type: file.type });
}
async function collectWebkitEntry(entry: WebkitEntry, parents: string[], plan: Pick<UploadPlan, "files" | "folders">) {
  const path = [...parents, entry.name];
  if (entry.isDirectory) {
    plan.folders.push(path);
    const reader = entry.createReader();
    let children: WebkitEntry[];
    do {
      children = await new Promise<WebkitEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      for (const child of children) await collectWebkitEntry(child, path, plan);
    } while (children.length);
    return;
  }
  if (entry.isFile) plan.files.push({ file: await readWebkitFile(entry), path });
}
function ExplorerFolderIcon({ className = "" }: { className?: string }) {
  return <svg aria-hidden="true" className={"win-folder-icon " + className} viewBox="0 0 48 40">
    <path d="M3 8.2A4.2 4.2 0 0 1 7.2 4h11.1l4.1 4.2h18.4A4.2 4.2 0 0 1 45 12.4v20.4a4.2 4.2 0 0 1-4.2 4.2H7.2A4.2 4.2 0 0 1 3 32.8V8.2Z" fill="#E9A827" />
    <path d="M4 13.2A4.2 4.2 0 0 1 8.2 9h31.6a4.2 4.2 0 0 1 4.1 5.1l-3.8 18.4a4.2 4.2 0 0 1-4.1 3.3H8.3a4.2 4.2 0 0 1-4.2-4.2V13.2Z" fill="#FFD66B" />
    <path d="M5.5 13.4h36.8" stroke="#FFF0B3" strokeLinecap="round" strokeWidth="1.4" />
  </svg>;
}
function TrashIcon({ filled }: { filled: boolean }) {
  if (!filled) return <Trash2 aria-hidden="true" />;
  return <svg aria-hidden="true" className="win-trash-filled-icon" viewBox="0 0 24 24">
    <path d="M8 5V3.8A1.8 1.8 0 0 1 9.8 2h4.4A1.8 1.8 0 0 1 16 3.8V5h4v2H4V5h4Zm-2 4h12l-.9 12.1a2 2 0 0 1-2 1.9H8.9a2 2 0 0 1-2-1.9L6 9Z" fill="currentColor" />
    <path d="M10 11v8M14 11v8" stroke="var(--win-bg)" strokeLinecap="round" strokeWidth="1.5" />
  </svg>;
}
// Windows 11 style file-type icons (original artwork): a white page with a folded corner and a
// coloured type badge, a zipped folder for archives, a picture for images.
type FileIconType = "archive" | "audio" | "code" | "document" | "hwp" | "image" | "other" | "pdf" | "presentation" | "spreadsheet" | "text" | "video";
const CODE_EXTENSIONS = new Set(["c", "cpp", "cs", "css", "go", "h", "html", "java", "js", "json", "jsx", "kt", "php", "py", "rb", "rs", "sh", "sql", "swift", "ts", "tsx", "xml", "yaml", "yml"]);
function fileIconType(file: CloudFile): FileIconType {
  const extension = file.name.toLowerCase().split(".").pop() ?? "";
  if (["ppt", "pptx", "pptm", "pps", "ppsx", "ppsm", "pot", "potx", "potm", "odp", "key"].includes(extension)) return "presentation";
  if (["doc", "docx", "docm", "dot", "dotx", "dotm", "odt", "rtf", "pages"].includes(extension)) return "document";
  if (["xls", "xlsx", "xlsm", "xltx", "xltm", "ods", "csv", "tsv", "numbers"].includes(extension)) return "spreadsheet";
  if (CODE_EXTENSIONS.has(extension)) return "code";
  const kind = getPreviewKind(file.mime_type, file.name);
  if (kind === "office") return "document";
  if (kind === "unsupported") return "other";
  return kind;
}
const FILE_BADGE: Partial<Record<FileIconType, { color: string; glyph: ReactNode }>> = {
  audio: { color: "#c239b3", glyph: <path d="M14 27v8.2a2.6 2.6 0 1 1-1.6-2.4V28.6l6-1.6v6.4a2.6 2.6 0 1 1-1.6-2.4v-5.2Z" fill="#fff" transform="translate(-1 1)" /> },
  code: { color: "#5c6b7a", glyph: <path d="m11.5 30-3 3.5 3 3.5M18.5 30l3 3.5-3 3.5M16.2 29l-2.4 9" fill="none" stroke="#fff" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.6" /> },
  document: { color: "#2b6cd6", glyph: <path d="M9.5 29.5h11M9.5 33.5h11M9.5 37.5h7" stroke="#fff" strokeLinecap="round" strokeWidth="1.8" /> },
  hwp: { color: "#1d9bd1", glyph: <path d="M10 29v9M10 33.5h6M16 29v9M20 31.5v6.5" stroke="#fff" strokeLinecap="round" strokeWidth="1.8" /> },
  pdf: { color: "#d9342b", glyph: <text fill="#fff" fontFamily="Segoe UI, Arial, sans-serif" fontSize="7.5" fontWeight="700" textAnchor="middle" x="15" y="36.4">PDF</text> },
  presentation: { color: "#d35230", glyph: <><circle cx="13.6" cy="33.6" fill="none" r="4.6" stroke="#fff" strokeWidth="1.8" /><path d="M13.6 29v4.6h4.6" fill="none" stroke="#fff" strokeWidth="1.8" /><path d="M19.5 29.5h2M19.5 37.5h2" stroke="#fff" strokeLinecap="round" strokeWidth="1.6" /></> },
  spreadsheet: { color: "#1f8a4c", glyph: <path d="M8.5 29h13v9h-13ZM8.5 32h13M8.5 35h13M13 29v9M17.3 29v9" fill="none" stroke="#fff" strokeWidth="1.3" /> },
  video: { color: "#6b5bd6", glyph: <path d="M12.5 29.6v8l6.6-4Z" fill="#fff" /> }
};
function FileKindIcon({ file }: { file: CloudFile }) {
  const type = fileIconType(file);
  if (type === "archive") return <svg aria-hidden="true" className="win-type-icon" viewBox="0 0 48 48">
    <path d="M3 12.2A4.2 4.2 0 0 1 7.2 8h11.1l4.1 4.2h18.4a4.2 4.2 0 0 1 4.2 4.2v20.4a4.2 4.2 0 0 1-4.2 4.2H7.2A4.2 4.2 0 0 1 3 36.8V12.2Z" fill="#E9A827" />
    <path d="M4 17.2A4.2 4.2 0 0 1 8.2 13h31.6a4.2 4.2 0 0 1 4.1 5.1l-3.8 18.4a4.2 4.2 0 0 1-4.1 3.3H8.3a4.2 4.2 0 0 1-4.2-4.2V17.2Z" fill="#FFD66B" />
    <path d="M26 13v27" stroke="#8a6d1f" strokeDasharray="2 2" strokeWidth="3" />
    <rect fill="#6b6b6b" height="6" rx="1" width="6" x="23" y="20" />
  </svg>;
  return <svg aria-hidden="true" className="win-type-icon" viewBox="0 0 48 48">
    <path d="M11 3.5h19.5L40.5 13.5V42a2.5 2.5 0 0 1-2.5 2.5H11A2.5 2.5 0 0 1 8.5 42V6A2.5 2.5 0 0 1 11 3.5Z" fill="#fff" stroke="#b9b9b9" />
    <path d="M30.5 3.5v7.5a2.5 2.5 0 0 0 2.5 2.5h7.5" fill="#ececec" stroke="#b9b9b9" strokeLinejoin="round" />
    {type === "image" ? <><rect fill="#d9ecff" height="17" rx="1.5" width="22" x="13.5" y="19" /><circle cx="29.5" cy="23.5" fill="#ffc83d" r="2.4" /><path d="m13.5 34 6.5-7.5 5 5.5 3.2-3.2 7.3 7.2v-.5V34.5a1.5 1.5 0 0 1-1.5 1.5h-19a1.5 1.5 0 0 1-1.5-1.5Z" fill="#3a9a5b" /></> : null}
    {type === "text" ? <path d="M14 18h20M14 23h20M14 28h20M14 33h13" stroke="#8a8a8a" strokeLinecap="round" strokeWidth="1.8" /> : null}
    {FILE_BADGE[type] ? <><path d="M14 18h20M14 23h20" stroke="#c9c9c9" strokeLinecap="round" strokeWidth="1.8" /><rect fill={FILE_BADGE[type]!.color} height="15" rx="2.5" width="21" x="4.5" y="26" />{FILE_BADGE[type]!.glyph}</> : null}
  </svg>;
}

export function WindowsExplorer() {
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [authMessage, setAuthMessage] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [crumbs, setCrumbs] = useState<Crumb[]>([HOME]);
  const [history, setHistory] = useState<Array<Crumb[]>>([[HOME]]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [listing, setListing] = useState<Listing>({ files: [], folders: [] });
  const [rootListing, setRootListing] = useState<Listing>({ files: [], folders: [] });
  const [pinned, setPinned] = useState<CloudFolder[]>([]);
  const [pinnedFiles, setPinnedFiles] = useState<ExplorerFile[]>([]);
  const [trashSidebarFolders, setTrashSidebarFolders] = useState<ExplorerFolder[]>([]);
  const [trashHasItems, setTrashHasItems] = useState(false);
  const [storage, setStorage] = useState<StorageUsage>({ usedBytes: 0, quotaBytes: 0 });
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview>({ status: "idle" });
  const [textEdit, setTextEdit] = useState<TextEdit | null>(null);
  const [dirtyEditPrompt, setDirtyEditPrompt] = useState(false);
  const [documentEditorFile, setDocumentEditorFile] = useState<ExplorerFile | null>(null);
  const documentEditorSavedRef = useRef<ExplorerFile | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [sortBy, setSortBy] = useState<SortBy>("name");
  const [descending, setDescending] = useState(false);
  const [view, setView] = useState<"details" | "icons">("details");
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [newMenu, setNewMenu] = useState(false);
  const [sortMenu, setSortMenu] = useState(false);
  const [compressMenu, setCompressMenu] = useState(false);
  const [crumbMenu, setCrumbMenu] = useState<number | null>(null);
  const [crumbChildren, setCrumbChildren] = useState<CloudFolder[]>([]);
  const [addressEditing, setAddressEditing] = useState(false);
  const [addressValue, setAddressValue] = useState("");
  const [isTrash, setIsTrash] = useState(false);
  const [trashCrumbs, setTrashCrumbs] = useState<Crumb[]>([TRASH]);
  const [archiveView, setArchiveView] = useState<ArchiveView | null>(null);
  const [archiveSelected, setArchiveSelected] = useState<ArchiveEntry | null>(null);
  const [previewZoom, setPreviewZoom] = useState(1);
  const [editName, setEditName] = useState<InlineEdit | null>(null);
  const [shakeEditKey, setShakeEditKey] = useState<string | null>(null);
  const [newItemDraft, setNewItemDraft] = useState<"folder" | "file" | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; item?: NodeRef; pinned?: CloudFolder; surface?: "sidebar" } | null>(null);
  const [contextNewMenu, setContextNewMenu] = useState(false);
  const [textFullscreen, setTextFullscreen] = useState(false);
  const [textFullscreenView, setTextFullscreenView] = useState(false);
  // Touch screens (WCAG 2.5.8 / Apple HIG / web.dev tap targets): larger rows and controls.
  const [coarsePointer, setCoarsePointer] = useState(false);
  const lastPointerType = useRef("mouse");
  const longPress = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);
  const [clipboard, setClipboard] = useState<ClipboardState>(null);
  // Latest clipboard for keyboard/paste listeners, which can hold an older render's closure.
  const clipboardRef = useRef<ClipboardState>(null);
  clipboardRef.current = clipboard;
  const pasteFallbackTimer = useRef(0);
  // Phone integration: Web Share API (send files to other apps), Async Clipboard API (paste
  // images/text) and Web Share Target (files shared *to* the installed app, see public/sw.js).
  const [shareSupported, setShareSupported] = useState(false);
  const [clipboardReadSupported, setClipboardReadSupported] = useState(false);
  const [sharedIncoming, setSharedIncoming] = useState<File[] | null>(null);
  // Shown in the share banner (not the toast, which the first folder load clears).
  const [shareTargetError, setShareTargetError] = useState("");
  const [preparedShare, setPreparedShare] = useState<{ key: string; files: File[] } | null>(null);
  const [folderChildCount, setFolderChildCount] = useState<number | null>(null);
  const [columnWidth, setColumnWidth] = useState({ modified: 180, type: 130, size: 100 });
  const [previewWidth, setPreviewWidth] = useState(320);
  const [dropFolderId, setDropFolderId] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [draggingItems, setDraggingItems] = useState<NodeRef[]>([]);
  const [movePrompt, setMovePrompt] = useState<{ items: NodeRef[]; targetId: string | null; collisions: MoveCollision[] } | null>(null);
  const [uploadPrompt, setUploadPrompt] = useState<{ plan: UploadPlan; collisions: UploadCollision[] } | null>(null);
  const [itemsViewport, setItemsViewport] = useState({ height: 600, scrollTop: 0, width: 900 });
  const [selectionBox, setSelectionBox] = useState<{ startX: number; startY: number; x: number; y: number } | null>(null);
  const sidebarSelectionAnchor = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const itemsViewportRef = useRef<HTMLDivElement>(null);
  const previewRequest = useRef(0);
  const previewAbort = useRef<AbortController | null>(null);
  const previewWorker = useRef<Worker | null>(null);
  const uploadProgressTimer = useRef<number | null>(null);
  const previewDragY = useRef<number | null>(null);
  const creatingItem = useRef(false);
  const resizeState = useRef<{ target: "modified" | "type" | "size" | "preview"; x: number; width: number } | null>(null);
  const pendingEditAction = useRef<(() => void) | null>(null);
  const pendingTextEditFileId = useRef<string | null>(null);
  const dragHintRef = useRef<HTMLDivElement>(null);
  // Off-screen tile used as the drag image (icon + item count), like Windows Explorer.
  const dragGhostRef = useRef<HTMLDivElement>(null);
  const fileAreaRef = useRef<HTMLElement>(null);
  const [fileArea, setFileArea] = useState({ width: 0, compact: false });
  const current = isTrash ? trashCrumbs[trashCrumbs.length - 1] ?? TRASH : crumbs[crumbs.length - 1] ?? HOME;
  const navigationState = useRef({ crumbs, history, historyIndex });
  navigationState.current = { crumbs, history, historyIndex };

  const loadListing = useCallback(async (folderId: string | null, search = "") => {
    setNotice("");
    try {
      const params = new URLSearchParams();
      if (isTrash) {
        if (folderId && folderId !== TRASH.id) params.set("folderId", folderId);
        const trashed = await api<{ files: ExplorerFile[]; folders: ExplorerFolder[] }>("/api/trash" + (params.size ? "?" + params : ""));
        if (!folderId || folderId === TRASH.id) {
          setTrashSidebarFolders(trashed.folders);
          setListing({ files: trashed.files, folders: trashed.folders });
          setTrashHasItems(trashed.files.length + trashed.folders.length > 0);
        } else setListing({ files: trashed.files, folders: trashed.folders });
      } else if (search.trim()) {
        params.set("q", search.trim()); params.set("scope", "current");
        if (folderId) params.set("parentId", folderId);
        setListing(await api<Listing>("/api/search?" + params));
      } else {
        if (folderId) params.set("parentId", folderId);
        const result = await api<Listing>("/api/folders?" + params);
        setListing(result);
        if (folderId === null && !search.trim()) setRootListing(result);
      }
    } catch (error) { setNotice(error instanceof Error ? error.message : "목록을 불러오지 못했습니다."); }
    setSelected([]);
  }, [isTrash]);
  const loadPinned = useCallback(async () => {
    try {
      const result = await api<{ files: ExplorerFile[]; folders: CloudFolder[] }>("/api/folders/pinned");
      setPinned(result.folders);
      setPinnedFiles(result.files);
    }
    catch (error) { setNotice(error instanceof Error ? error.message : "고정 폴더를 불러오지 못했습니다."); }
  }, []);
  const loadTrashStatus = useCallback(async () => {
    try {
      const trashed = await api<{ files: ExplorerFile[]; folders: ExplorerFolder[] }>("/api/trash");
      setTrashHasItems(trashed.files.length + trashed.folders.length > 0);
      setTrashSidebarFolders(trashed.folders);
    } catch { /* Keep the last known trash state if its count is unavailable. */ }
  }, []);
  const loadStorage = useCallback(async () => {
    try { setStorage((await api<{ storage: StorageUsage }>("/api/auth/me", { cache: "no-store" })).storage); }
    catch { /* Storage summary is optional if the usage endpoint is unavailable. */ }
  }, []);

  useEffect(() => {
    let mounted = true;
    fetch("/api/auth/me", { credentials: "same-origin" }).then((r) => r.ok ? r.json() : null)
      .then((data: { user?: User } | null) => { if (mounted) setUser(data?.user ?? null); })
      .catch(() => { if (mounted) setUser(null); }).finally(() => { if (mounted) setAuthLoading(false); });
    return () => { mounted = false; };
  }, []);
  useEffect(() => {
    const element = itemsViewportRef.current;
    if (!element) return;
    const measure = () => setItemsViewport({ height: element.clientHeight, scrollTop: element.scrollTop, width: element.clientWidth });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [user, view]);
  useEffect(() => {
    const start = selectionBox;
    if (!start) return;
    const move = (event: globalThis.PointerEvent) => setSelectionBox((box) => box ? { ...box, x: event.clientX, y: event.clientY } : null);
    const finish = (event: globalThis.PointerEvent) => {
      const left = Math.min(start.startX, event.clientX); const right = Math.max(start.startX, event.clientX);
      const top = Math.min(start.startY, event.clientY); const bottom = Math.max(start.startY, event.clientY);
      const hits = Array.from(document.querySelectorAll<HTMLElement>("[data-item-key]"))
        .filter((element) => { const rect = element.getBoundingClientRect(); return rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top; })
        .map((element) => element.dataset.itemKey).filter((key): key is string => Boolean(key));
      if (right - left > 3 || bottom - top > 3) setSelected(hits);
      setSelectionBox(null);
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", finish, { once: true });
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", finish); };
  }, [selectionBox]);
  useEffect(() => {
    const expire = () => setUser(null);
    window.addEventListener("cloud-session-expired", expire);
    return () => window.removeEventListener("cloud-session-expired", expire);
  }, []);
  useEffect(() => {
    if (!user) return;
    const timer = window.setTimeout(() => void loadListing(current.id, query), query.trim() ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [current.id, loadListing, query, user]);
  useEffect(() => { if (user) void loadPinned(); }, [loadPinned, user]);
  useEffect(() => { if (user) void loadStorage(); }, [loadStorage, user]);
  useEffect(() => {
    if (!user) return;
    const refreshStorage = () => { if (document.visibilityState === "visible") void loadStorage(); };
    const interval = window.setInterval(refreshStorage, 30000);
    window.addEventListener("focus", refreshStorage);
    document.addEventListener("visibilitychange", refreshStorage);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshStorage);
      document.removeEventListener("visibilitychange", refreshStorage);
    };
  }, [loadStorage, user]);
  useEffect(() => { if (user) void loadTrashStatus(); }, [loadTrashStatus, user]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    setShareSupported(typeof navigator.share === "function" && typeof navigator.canShare === "function");
    setClipboardReadSupported(typeof navigator.clipboard?.read === "function");
    // The worker only answers share-target POSTs; registering it makes the installed app a share target.
    if ("serviceWorker" in navigator && window.isSecureContext) void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
    const params = new URLSearchParams(window.location.search);
    const shareState = params.get("share-target");
    if (!shareState) return;
    window.history.replaceState(null, "", window.location.pathname);
    if (shareState !== "1") { setShareTargetError("공유받은 파일을 가져오지 못했습니다. 앱을 한 번 연 뒤 다시 공유해 주세요."); return; }
    void readSharedFiles().then((files) => {
      if (files.length) setSharedIncoming(files);
      else setShareTargetError("공유받은 파일이 없습니다.");
    }).catch(() => setShareTargetError("공유받은 파일을 읽지 못했습니다."));
  }, []);
  useEffect(() => {
    if (!authMessage) return;
    const timer = window.setTimeout(() => setAuthMessage(""), 5000);
    return () => window.clearTimeout(timer);
  }, [authMessage]);
  useEffect(() => {
    try {
      const width = Number(localStorage.getItem("windows-cloud-preview-width"));
      if (Number.isFinite(width) && width >= 280 && width <= 8000) setPreviewWidth(width);
      if (localStorage.getItem("windows-cloud-theme") === "light") setTheme("light");
    } catch { /* Private browsing may disable storage. */ }
  }, []);
  useEffect(() => { try { localStorage.setItem("windows-cloud-theme", theme); } catch { /* Private browsing may disable storage. */ } }, [theme]);
  useEffect(() => {
    const move = (event: globalThis.PointerEvent) => {
      const resize = resizeState.current;
      if (!resize) return;
      const delta = resize.x - event.clientX;
      if (resize.target === "preview") {
        const sidebarWidth = document.querySelector(".win-sidebar")?.getBoundingClientRect().width ?? 0;
        const width = Math.round(Math.max(280, Math.min(window.innerWidth - sidebarWidth - MIN_FILE_AREA_WIDTH, resize.width + delta)));
        setPreviewWidth(width); localStorage.setItem("windows-cloud-preview-width", String(width));
      } else {
        const min = resize.target === "modified" ? 125 : 80;
        setColumnWidth((old) => ({ ...old, [resize.target]: Math.max(min, Math.min(360, resize.width + delta)) }));
      }
    };
    const up = () => { resizeState.current = null; document.body.classList.remove("win-is-resizing"); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); document.body.classList.remove("win-is-resizing"); };
  }, []);

  useEffect(() => {
    const query = window.matchMedia("(pointer: coarse)");
    const update = () => setCoarsePointer(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => { if (!textEdit) setTextFullscreen(false); }, [textEdit]);

  useEffect(() => {
    const element = fileAreaRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.floor(entry.contentRect.width);
      const compact = window.innerWidth <= 760;
      setFileArea((old) => old.width === width && old.compact === compact ? old : { width, compact });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [user]);

  const visibleFolders = useMemo(() => [...listing.folders].sort((a, b) => {
    if (isTrash) return new Date(b.deleted_at ?? b.updated_at).getTime() - new Date(a.deleted_at ?? a.updated_at).getTime();
    const value = sortBy === "modified" ? new Date(a.updated_at).getTime() - new Date(b.updated_at).getTime() : a.name.localeCompare(b.name, "ko-KR", { numeric: true, sensitivity: "base" });
    return descending ? -value : value;
  }), [descending, isTrash, listing.folders, sortBy]);
  const visibleFiles = useMemo(() => [...listing.files].sort((a, b) => {
    if (isTrash) return new Date(b.deleted_at ?? b.updated_at).getTime() - new Date(a.deleted_at ?? a.updated_at).getTime();
    const value = sortBy === "modified" ? new Date(a.updated_at).getTime() - new Date(b.updated_at).getTime()
      : sortBy === "size" ? Number(a.size_bytes) - Number(b.size_bytes)
      : sortBy === "type" ? fileType(a).localeCompare(fileType(b), "ko-KR")
      : a.name.localeCompare(b.name, "ko-KR", { numeric: true, sensitivity: "base" });
    return descending ? -value : value;
  }), [descending, isTrash, listing.files, sortBy]);
  const totalItems = visibleFolders.length + visibleFiles.length;
  const virtualized = totalItems > 1000 && !newItemDraft;
  const virtualColumns = view === "details" ? 1 : Math.max(1, Math.floor(itemsViewport.width / 150));
  const virtualRowHeight = view === "details" ? (coarsePointer ? 44 : 34) : 130;
  const visibleStart = virtualized ? Math.max(0, Math.floor(itemsViewport.scrollTop / virtualRowHeight) * virtualColumns - virtualColumns * 2) : 0;
  const visibleEnd = virtualized ? Math.min(totalItems, Math.ceil((itemsViewport.scrollTop + itemsViewport.height) / virtualRowHeight) * virtualColumns + virtualColumns * 2) : totalItems;
  const renderFolders = visibleFolders.slice(visibleStart, Math.min(visibleEnd, visibleFolders.length));
  const firstFileIndex = Math.max(0, visibleStart - visibleFolders.length);
  const lastFileIndex = Math.max(0, visibleEnd - visibleFolders.length);
  const renderFiles = visibleFiles.slice(firstFileIndex, lastFileIndex);
  const virtualStyle = (index: number): CSSProperties | undefined => virtualized ? {
    height: virtualRowHeight,
    left: view === "icons" ? ((index % virtualColumns) * (100 / virtualColumns)) + "%" : 0,
    position: "absolute",
    right: view === "details" ? 0 : undefined,
    top: view === "icons" ? Math.floor(index / virtualColumns) * virtualRowHeight : index * virtualRowHeight,
    width: view === "icons" ? (100 / virtualColumns) + "%" : undefined
  } : undefined;
  const selectedRefs = selected.map((key) => {
    const [type, id] = key.split(":");
    const itemType = type as NodeRef["type"];
    const entry = isTrash ? itemType === "file"
      ? listing.files.find((file) => file.id === id)
      : listing.folders.find((folder) => folder.id === id) ?? trashSidebarFolders.find((folder) => folder.id === id)
      : undefined;
    return { id, type: itemType, trashRootId: entry?.trash_root_id, trashRootType: entry?.trash_root_type };
  });
  const selectedBytes = selectedRefs.reduce((sum, item) => sum + Number(listing.files.find((file) => file.id === item.id)?.size_bytes ?? 0), 0);
  const selectedFile = selected.length === 1 && selected[0].startsWith("file:") ? listing.files.find((file) => "file:" + file.id === selected[0]) ?? null : null;
  const selectedFolder = selected.length === 1 && selected[0].startsWith("folder:") ? listing.folders.find((folder) => "folder:" + folder.id === selected[0]) ?? null : null;
  const selectedSingle = selectedRefs.length === 1 ? selectedRefs[0] : null;

  useEffect(() => {
    if (!selectedFolder) { setFolderChildCount(null); return; }
    let live = true;
    const params = new URLSearchParams(isTrash ? { folderId: selectedFolder.id } : { parentId: selectedFolder.id });
    void api<Listing>((isTrash ? "/api/trash?" : "/api/folders?") + params).then((result) => { if (live) setFolderChildCount(result.folders.length + result.files.length); })
      .catch(() => { if (live) setFolderChildCount(null); });
    return () => { live = false; };
  }, [isTrash, selectedFolder]);
  useEffect(() => {
    if (selectedFile) void loadPreview(selectedFile);
    else { cancelPreview(); setPreview({ status: "idle" }); }
    return () => cancelPreview();
    // Preview follows the single selected file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedFile?.id]);

  useEffect(() => {
    const fileId = pendingTextEditFileId.current;
    if (!fileId || preview.status === "idle" || preview.status === "loading") return;
    pendingTextEditFileId.current = null;
    if (preview.file.id !== fileId) return;
    if (preview.status === "ready" && preview.kind === "text" && !isTrash) {
      setTextEdit({ fileId, original: preview.text ?? "", draft: preview.text ?? "" });
    }
  }, [preview, isTrash]);

  function cancelPreview() {
    previewAbort.current?.abort();
    previewAbort.current = null;
    previewRequest.current += 1;
  }

  function guardUnsavedEdit(action: () => void) {
    if (textEdit && textEdit.draft !== textEdit.original) {
      pendingEditAction.current = action;
      setDirtyEditPrompt(true);
      return;
    }
    if (textEdit) setTextEdit(null);
    action();
  }

  async function saveTextEdit(keepEditing = false) {
    if (!textEdit) return true;
    const savedDraft = textEdit.draft;
    try {
      const result = await api<{ file: ExplorerFile }>("/api/files/" + textEdit.fileId + "/content", {
        body: savedDraft,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        method: "PUT"
      });
      if (keepEditing) {
        // Full-screen editor stays open after saving; later keystrokes remain "modified".
        setTextEdit((old) => old && old.fileId === result.file.id ? { ...old, original: savedDraft } : old);
        // Update only this row: reloading the listing clears the selection (and so the editor).
        setListing((old) => ({ ...old, files: old.files.map((entry) => entry.id === result.file.id ? { ...entry, ...result.file } : entry) }));
        void loadStorage();
        setNotice("저장했습니다.");
        return true;
      }
      setTextEdit(null);
      setPreview({ status: "idle" });
      await Promise.all([loadListing(current.id, query), loadPinned(), loadStorage()]);
      setSelected(["file:" + result.file.id]);
      await loadPreview(result.file);
      return true;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "파일을 저장하지 못했습니다.");
      return false;
    }
  }

  async function resolveUnsavedEdit(choice: "save" | "discard" | "cancel") {
    setDirtyEditPrompt(false);
    if (choice === "cancel") { pendingEditAction.current = null; return; }
    const action = pendingEditAction.current;
    pendingEditAction.current = null;
    if (choice === "save") {
      if (await saveTextEdit()) action?.();
      return;
    }
    setTextEdit(null);
    action?.();
  }

  async function loadPreview(file: CloudFile) {
    previewAbort.current?.abort();
    previewAbort.current = null;
    const requestId = ++previewRequest.current;
    const kind = getPreviewKind(file.mime_type, file.name);
    if (kind === "archive") { setPreview({ status: "idle" }); return; }
    if (Number(file.size_bytes) >= PREVIEW_LIMIT) { setPreview({ file, kind, status: "blocked" }); return; }
    const controller = new AbortController();
    previewAbort.current = controller;
    setPreview({ file, status: "loading" });
    try {
      const result = await api<{ kind: PreviewKind; url: string }>("/api/files/" + file.id + "/preview", { signal: controller.signal });
      if (requestId !== previewRequest.current) return;
      if (result.kind === "unsupported") {
        setPreview({ file, message: "이 파일 형식은 미리 볼 수 없습니다.", status: "error" }); return;
      }
      if (result.kind === "office" || result.kind === "hwp") {
        if (getWebEditorEngine(file.name, file.mime_type)) {
          setPreview({ file, kind: result.kind, status: "ready", url: result.url }); return;
        }
        setPreview({ file, message: "이 파일 형식은 미리 볼 수 없습니다.", status: "error" }); return;
      }
      let text: string | undefined; let docxBuffer: ArrayBuffer | undefined; let spreadsheet: SpreadsheetPreview | undefined;
      if (result.kind === "text" || result.kind === "document" || result.kind === "spreadsheet") {
        const content = await fetch(result.url, { credentials: "same-origin", signal: controller.signal });
        if (!content.ok) throw new Error("파일 내용을 불러오지 못했습니다.");
        if (result.kind === "text") text = decodeText(await content.arrayBuffer());
        if (result.kind === "document") docxBuffer = await content.arrayBuffer();
        if (result.kind === "spreadsheet") {
          const buffer = await content.arrayBuffer();
          spreadsheet = await parseXlsxPreview(buffer);
        }
      }
      if (requestId === previewRequest.current) setPreview({ docxBuffer, file, kind: result.kind, spreadsheet, status: "ready", text, url: result.url });
    } catch (error) {
      if (!controller.signal.aborted && requestId === previewRequest.current) {
        const message = error instanceof Error ? error.message : "미리보기를 열지 못했습니다.";
        setPreview({ file, message, status: "error" }); setNotice(message);
      }
    }
  }

  async function loadArchive(file: ExplorerFile, path = "") {
    cancelPreview();
    const controller = new AbortController();
    previewAbort.current = controller;
    const requestId = previewRequest.current;
    setBusy("압축 파일을 여는 중"); setNotice("");
    try {
      const params = new URLSearchParams(); if (path) params.set("path", path);
      const result = await api<{ entries: ArchiveEntry[]; file: ExplorerFile; path: string }>("/api/files/" + file.id + "/archive" + (params.size ? "?" + params : ""), { signal: controller.signal });
      if (controller.signal.aborted || requestId !== previewRequest.current) return;
      setArchiveView({ file: result.file, path: result.path, entries: result.entries });
      setArchiveSelected(null); setSelected([]); setPreview({ status: "idle" });
    } catch (error) { if (!controller.signal.aborted) setNotice(error instanceof Error ? error.message : "압축 파일을 열지 못했습니다."); }
    finally { if (requestId === previewRequest.current) setBusy(""); }
  }

  async function loadArchivePreview(entry: ArchiveEntry) {
    if (!archiveView || entry.type !== "file") return;
    previewAbort.current?.abort();
    const requestId = ++previewRequest.current;
    const file: CloudFile = { ...archiveView.file, name: entry.name, mime_type: "application/octet-stream", size_bytes: entry.size };
    const kind = getPreviewKind(file.mime_type, file.name);
    if (entry.size >= PREVIEW_LIMIT) { setPreview({ file, kind, status: "blocked" }); return; }
    if (kind === "unsupported" || kind === "office" || kind === "hwp" || kind === "archive") {
      setPreview({ file, message: "이 파일 형식은 미리 볼 수 없습니다.", status: "error" }); return;
    }
    const controller = new AbortController();
    previewAbort.current = controller;
    const params = new URLSearchParams({ path: entry.path });
    const url = "/api/files/" + archiveView.file.id + "/archive/content?" + params;
    setPreview({ file, status: "loading" });
    try {
      const content = await fetch(url, { credentials: "same-origin", signal: controller.signal });
      if (!content.ok) throw new Error((await content.json().catch(() => ({})) as { error?: string }).error ?? "압축 파일 내용을 불러오지 못했습니다.");
      let text: string | undefined; let docxBuffer: ArrayBuffer | undefined; let spreadsheet: SpreadsheetPreview | undefined;
      if (kind === "text") text = decodeText(await content.arrayBuffer());
      if (kind === "document") docxBuffer = await content.arrayBuffer();
      if (kind === "spreadsheet") spreadsheet = await parseXlsxPreview(await content.arrayBuffer());
      if (requestId === previewRequest.current) setPreview({ docxBuffer, file, kind, spreadsheet, status: "ready", text, url });
    } catch (error) { if (!controller.signal.aborted && requestId === previewRequest.current) {
      const message = error instanceof Error ? error.message : "압축 파일 내용을 미리 볼 수 없습니다.";
      setPreview({ file, message, status: "error" }); setNotice(message);
    } }
  }

  function beginTextEdit() {
    if (isTrash || !selectedFile || !isPlainTextEditableFile(selectedFile.name) || Number(selectedFile.size_bytes) >= PREVIEW_LIMIT) return;
    if (preview.status !== "ready" || preview.kind !== "text") return;
    setTextEdit({ fileId: selectedFile.id, original: preview.text ?? "", draft: preview.text ?? "" });
  }

  // Double-click on a .txt/.md file: select it and switch the preview panel into edit mode as soon
  // as its content has loaded.
  function beginTextEditFor(file: ExplorerFile) {
    if (isTrash) return;
    const key = "file:" + file.id;
    if (selectedFile?.id === file.id && preview.status === "ready" && preview.file.id === file.id && preview.kind === "text") {
      pendingTextEditFileId.current = null;
      setTextEdit({ fileId: file.id, original: preview.text ?? "", draft: preview.text ?? "" });
      return;
    }
    pendingTextEditFileId.current = file.id;
    if (selected.length !== 1 || selected[0] !== key) setSelected([key]);
    else void loadPreview(file);
  }

  function closeMobilePreview() { guardUnsavedEdit(() => { setSelected([]); setArchiveSelected(null); setPreview({ status: "idle" }); }); }
  function openTextFullscreen() {
    if (!editingSelectedFileNow()) beginTextEdit();
    setTextFullscreenView(false); // opens in edit mode
    setTextFullscreen(true);
  }
  function editingSelectedFileNow() { return Boolean(textEdit && selectedFile && textEdit.fileId === selectedFile.id); }
  function closeTextFullscreen() { guardUnsavedEdit(() => setTextFullscreen(false)); }

  // Touch: long-press opens the item menu (iOS Safari fires no contextmenu on long-press).
  function cancelLongPress() { if (longPress.current) window.clearTimeout(longPress.current.timer); }
  function itemPointerDown(event: PointerEvent<HTMLElement>, item: NodeRef) {
    lastPointerType.current = event.pointerType;
    cancelLongPress(); longPress.current = null;
    if (event.pointerType !== "touch" || isTrash) return;
    const x = event.clientX; const y = event.clientY;
    const timer = window.setTimeout(() => {
      if (longPress.current) longPress.current.fired = true;
      guardUnsavedEdit(() => {
        if (!selected.includes(keyOf(item))) setSelected([keyOf(item)]);
        setContextNewMenu(false); setContextMenu({ x, y, item });
      });
    }, 500);
    longPress.current = { timer, x, y, fired: false };
  }
  function itemPointerMove(event: PointerEvent<HTMLElement>) {
    const press = longPress.current;
    if (press && !press.fired && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelLongPress();
  }
  function consumeLongPress() {
    const fired = Boolean(longPress.current?.fired);
    longPress.current = null;
    return fired;
  }
  // A tap (touch) opens folders directly, as mobile file apps do; a mouse click only selects.
  function itemClick(event: MouseEvent, item: NodeRef) {
    if (consumeLongPress()) return;
    if (lastPointerType.current === "touch" && item.type === "folder" && !editName) { openNode(item); return; }
    changeSelection(item.type, item.id, event);
  }

  function cancelTextEdit() {
    pendingEditAction.current = null;
    setDirtyEditPrompt(false);
    setTextEdit(null);
  }

  function openDocumentEditor(file: ExplorerFile) {
    if (isTrash) {
      setNotice("휴지통에 있는 파일은 복원 후 편집할 수 있습니다.");
      return;
    }
    if (!getWebEditorEngine(file.name, file.mime_type)) {
      return;
    }
    if (Number(file.size_bytes) >= WEB_EDITOR_MAX_BYTES) {
      setNotice("50 MB 이상 파일은 웹 편집기에서 열 수 없습니다.");
      return;
    }
    documentEditorSavedRef.current = null;
    setDocumentEditorFile(file);
  }

  function handleDocumentEditorSaved(savedFile: CloudFile, converted?: boolean) {
    const updated = savedFile as ExplorerFile;
    documentEditorSavedRef.current = updated;
    if (!converted) {
      setDocumentEditorFile((currentFile) =>
        currentFile && currentFile.id === updated.id ? { ...currentFile, ...updated } : currentFile
      );
    }
    void Promise.all([loadListing(current.id, query), loadPinned(), loadStorage()]);
  }

  function closeDocumentEditor() {
    const edited = documentEditorSavedRef.current ?? documentEditorFile;
    documentEditorSavedRef.current = null;
    setDocumentEditorFile(null);
    if (edited && selectedFile && edited.id === selectedFile.id) {
      void loadPreview(edited);
    }
  }

  function openArchiveEntry(entry: ArchiveEntry) {
    if (!archiveView) return;
    if (entry.type === "folder") void loadArchive(archiveView.file, entry.path);
    else { setArchiveSelected(entry); void loadArchivePreview(entry); }
  }

  function refresh() { guardUnsavedEdit(() => { void refreshNow(); }); }
  async function refreshNow() { await Promise.all([loadListing(current.id, query), loadPinned(), loadStorage(), loadTrashStatus()]); }
  function pushPath(path: Crumb[]) {
    setIsTrash(false); setArchiveView(null); setArchiveSelected(null); setCrumbs(path); setSelected([]); setQuery("");
    setHistory((old) => [...old.slice(0, historyIndex + 1), path]); setHistoryIndex((old) => old + 1);
  }
  function removeDeletedFoldersFromHistory(folderIds: string[]) {
    const removed = new Set(folderIds);
    const state = navigationState.current;
    const deletedAncestorIndex = state.crumbs.findIndex((crumb) => crumb.id !== null && removed.has(crumb.id));
    const path = deletedAncestorIndex > 0 ? state.crumbs.slice(0, deletedAncestorIndex) : state.crumbs;
    const isDeletedPath = (entry: Crumb[]) => entry.some((crumb) => crumb.id !== null && removed.has(crumb.id));
    const pathKey = (entry: Crumb[]) => entry.map((crumb) => crumb.id ?? "root").join("/");
    const nextHistory = state.history.filter((entry) => !isDeletedPath(entry));
    let nextIndex = nextHistory.findIndex((entry) => pathKey(entry) === pathKey(path));
    if (nextIndex < 0) {
      nextHistory.push(path);
      nextIndex = nextHistory.length - 1;
    }
    setHistory(nextHistory);
    setHistoryIndex(nextIndex);
    if (deletedAncestorIndex > 0) setCrumbs(path);
    return { path, movedUp: deletedAncestorIndex > 0 };
  }
  function navigate(folder: CloudFolder) { guardUnsavedEdit(() => { void navigateNow(folder); }); }
  async function navigateNow(folder: CloudFolder) {
    try {
      const result = await api<{ path: Array<{ id: string; name: string }> }>("/api/folders/path?id=" + folder.id);
      pushPath([HOME, ...result.path.map((crumb) => ({ id: crumb.id, name: crumb.name }))]);
    } catch (error) { setNotice(error instanceof Error ? error.message : "폴더를 열지 못했습니다."); }
  }
  function navigateTrashFolderNow(folder: ExplorerFolder) {
    setArchiveView(null); setArchiveSelected(null); setTrashCrumbs((path) => [...path, { id: folder.id, name: folder.name }]);
    setSelected([]); setQuery(""); setPreview({ status: "idle" });
  }
  function goBack() { guardUnsavedEdit(goBackNow); }
  function goBackNow() {
    if (archiveView) {
      const parent = archiveView.path.split("/").filter(Boolean).slice(0, -1).join("/");
      if (archiveView.path) void loadArchive(archiveView.file, parent);
      else { cancelPreview(); setArchiveView(null); setArchiveSelected(null); setPreview({ status: "idle" }); }
      return;
    }
    if (isTrash) {
      if (trashCrumbs.length > 1) setTrashCrumbs((path) => path.slice(0, -1));
      else setIsTrash(false);
      setSelected([]); setQuery(""); setPreview({ status: "idle" }); return;
    }
    if (crumbs.length <= 1) return;
    const parentPath = crumbs.slice(0, -1);
    setCrumbs(parentPath); setSelected([]); setQuery("");
    const next = history.slice(0, historyIndex + 1);
    const currentPathKey = crumbs.map((crumb) => crumb.id ?? "root").join("/");
    if (next.at(-1)?.map((crumb) => crumb.id ?? "root").join("/") === currentPathKey) next.pop();
    next.push(parentPath, crumbs); setHistory(next); setHistoryIndex(next.length - 2);
  }
  function goForward() { guardUnsavedEdit(goForwardNow); }
  function goForwardNow() {
    if (historyIndex >= history.length - 1) return;
    const index = historyIndex + 1; setHistoryIndex(index); setCrumbs(history[index]); setSelected([]); setQuery("");
  }
  function goUp() { goBack(); }
  function chooseCrumb(index: number) { guardUnsavedEdit(() => chooseCrumbNow(index)); }
  function chooseCrumbNow(index: number) {
    if (isTrash) {
      setTrashCrumbs((path) => path.slice(0, index + 1)); setSelected([]); setPreview({ status: "idle" }); setQuery(""); setArchiveView(null); setArchiveSelected(null); return;
    }
    setArchiveView(null); setArchiveSelected(null); setCrumbMenu(null); setSelected([]); setPreview({ status: "idle" }); setQuery("");
    setCrumbs(index === 0 ? [HOME] : crumbs.slice(0, index + 1));
  }
  function chooseAddressCrumb(index: number) {
    if (!archiveView) { chooseCrumb(index); return; }
    const baseCrumbs = isTrash ? trashCrumbs : crumbs;
    if (index < baseCrumbs.length) { chooseCrumb(index); return; }
    const depth = index - baseCrumbs.length;
    const path = archiveView.path.split("/").filter(Boolean).slice(0, depth).join("/");
    void loadArchive(archiveView.file, path);
  }
  function showTrash() { guardUnsavedEdit(showTrashNow); }
  function showTrashNow() {
    sidebarSelectionAnchor.current = null;
    setIsTrash(true); setTrashCrumbs([TRASH]); setArchiveView(null); setArchiveSelected(null); setSelected([]); setQuery(""); setAddressEditing(false); setCrumbMenu(null); setContextMenu(null); setNewItemDraft(null); setEditName(null);
  }
  async function showChildFolders(index: number) {
    const params = new URLSearchParams();
    if (crumbs[index]?.id) params.set("parentId", crumbs[index].id!);
    try {
      const result = await api<Listing>("/api/folders?" + params);
      setCrumbChildren(result.folders); setCrumbMenu((old) => old === index ? null : index);
    } catch (error) { setNotice(error instanceof Error ? error.message : "하위 폴더를 불러오지 못했습니다."); }
  }
  function commitAddress() { guardUnsavedEdit(() => { void commitAddressNow(); }); }
  async function commitAddressNow() {
    const rawAddress = addressValue.trim();
    const names = rawAddress.split(/[>/\\]+/).map((part) => part.trim()).filter((name) => name && name !== "Root" && name !== "내 클라우드");
    if (names[0]?.toLocaleLowerCase() === "휴지통") {
      try {
        const path: Crumb[] = [TRASH];
        let folderId: string | null = null;
        for (const name of names.slice(1)) {
          const params = new URLSearchParams(); if (folderId) params.set("folderId", folderId);
          const children = await api<Listing>("/api/trash" + (params.size ? "?" + params : ""));
          const folder = children.folders.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
          if (!folder) throw new Error("경로를 찾을 수 없습니다.");
          path.push({ id: folder.id, name: folder.name }); folderId = folder.id;
        }
        setIsTrash(true); setTrashCrumbs(path); setArchiveView(null); setArchiveSelected(null); setSelected([]); setQuery(""); setAddressEditing(false); return;
      } catch { setAddressEditing(false); setNotice("폴더가 없습니다: '" + rawAddress + "'"); return; }
    }
    let parentId: string | null = null; const path: Crumb[] = [HOME];
    try {
      for (const name of names) {
        const params = new URLSearchParams(); if (parentId) params.set("parentId", parentId);
        const children = await api<Listing>("/api/folders?" + params);
        const folder = children.folders.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
        if (!folder) throw new Error("“" + name + "” 폴더를 찾을 수 없습니다.");
        path.push({ id: folder.id, name: folder.name }); parentId = folder.id;
      }
      setAddressEditing(false); pushPath(path);
    } catch {
      setAddressEditing(false);
      setNotice("폴더가 없습니다: '" + rawAddress + "'");
    }
  }
  function changeSelection(type: NodeRef["type"], id: string, event: MouseEvent) {
    const key = type + ":" + id;
    const all = [...visibleFolders.map((folder) => "folder:" + folder.id), ...visibleFiles.map((file) => "file:" + file.id)];
    let next = selected;
    if (event.shiftKey && selected.length) {
      const a = all.indexOf(selected[selected.length - 1]); const b = all.indexOf(key);
      if (a >= 0 && b >= 0) next = all.slice(Math.min(a, b), Math.max(a, b) + 1);
    } else if (event.ctrlKey || event.metaKey) next = selected.includes(key) ? selected.filter((entry) => entry !== key) : [...selected, key];
    else next = [key];
    if (next.length === selected.length && next.every((entry, index) => entry === selected[index])) return;
    guardUnsavedEdit(() => { setSelected(next); });
  }
  function handleSidebarFolderClick(folder: CloudFolder, event: MouseEvent) {
    const folderItems = isTrash ? trashSidebarFolders : pinned;
    const key = "folder:" + folder.id;
    const keys = folderItems.map((entry) => "folder:" + entry.id);
    const currentSidebarSelection = selected.filter((selectedKey) => keys.includes(selectedKey));
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const anchor = sidebarSelectionAnchor.current;
      let next: string[];
      if (event.shiftKey) {
        const from = keys.indexOf(anchor && keys.includes(anchor) ? anchor : key);
        const to = keys.indexOf(key);
        next = from < 0 || to < 0 ? [key] : keys.slice(Math.min(from, to), Math.max(from, to) + 1);
      } else {
        next = currentSidebarSelection.includes(key)
          ? currentSidebarSelection.filter((entry) => entry !== key)
          : [...currentSidebarSelection, key];
        sidebarSelectionAnchor.current = key;
      }
      guardUnsavedEdit(() => { setSidebarOpen(false); setSelected(next); });
      return;
    }
    sidebarSelectionAnchor.current = key;
    if (isTrash) {
      const trashFolder = trashSidebarFolders.find((entry) => entry.id === folder.id);
      if (!trashFolder) return;
      guardUnsavedEdit(() => { setSidebarOpen(false); setSelected([]); setTrashCrumbs([TRASH]); navigateTrashFolderNow(trashFolder); });
      return;
    }
    guardUnsavedEdit(() => { setSidebarOpen(false); void navigateNow(folder); });
  }
  function openNode(item: NodeRef) { guardUnsavedEdit(() => openNodeNow(item)); }
  function openNodeNow(item: NodeRef) {
    if (isTrash) {
      if (item.type === "folder") {
        const folder = listing.folders.find((entry) => entry.id === item.id);
        if (folder) navigateTrashFolderNow(folder);
      } else {
        const file = listing.files.find((entry) => entry.id === item.id);
        if (file && getPreviewKind(file.mime_type, file.name) === "archive") void loadArchive(file);
        else if (file) void loadPreview(file);
      }
      return;
    }
    if (item.type === "folder") {
      const folder = listing.folders.find((entry) => entry.id === item.id) ?? pinned.find((entry) => entry.id === item.id);
      if (folder) void navigateNow(folder);
    } else {
      const file = listing.files.find((entry) => entry.id === item.id) ?? pinnedFiles.find((entry) => entry.id === item.id);
      if (file && getPreviewKind(file.mime_type, file.name) === "archive") void loadArchive(file);
      else if (file && isPlainTextEditableFile(file.name) && Number(file.size_bytes) < PREVIEW_LIMIT && listing.files.some((entry) => entry.id === file.id)) beginTextEditFor(file);
      else if (file && getWebEditorEngine(file.name, file.mime_type) && Number(file.size_bytes) < WEB_EDITOR_MAX_BYTES) openDocumentEditor(file);
      else window.open("/api/files/" + item.id + "/content", "_blank", "noopener,noreferrer");
    }
  }
  function inlineNameError(value: string, type: NodeRef["type"], key: string, surface?: "sidebar", creating = false) {
    const clean = value.trim();
    if (!clean) return "이름을 입력하세요.";
    if (/[<>:"/\\|?*]/.test(clean)) return "사용할 수 없는 문자입니다. \\ / : * ? \" < > |";
    const name = creating && type === "file" ? ensureTextFileExtension(clean) : clean;
    const maxLength = type === "folder" ? 80 : 180;
    if (name.length > maxLength) return `이름은 ${maxLength}자까지 입력할 수 있습니다.`;
    const source = surface === "sidebar" || (!isTrash && current.id === null) ? rootListing : listing;
    const [editedType, editedId] = key.split(":");
    const duplicate = [
      ...source.folders.filter((folder) => editedType !== "folder" || folder.id !== editedId),
      ...source.files.filter((file) => editedType !== "file" || file.id !== editedId)
    ].some((entry) => entry.name.toLocaleLowerCase("ko-KR") === name.toLocaleLowerCase("ko-KR"));
    return duplicate ? "같은 위치에 같은 이름이 이미 있습니다." : "";
  }
  function saveInlineEdit(key: string, type: NodeRef["type"], value: string, surface?: "sidebar") {
    if (key === "new-item") {
      void saveNewItem(value);
      return;
    }
    const id = key.slice(key.indexOf(":") + 1);
    void commitRename({ id, type }, value, surface);
  }
  function blurInlineEdit(key: string, type: NodeRef["type"], value: string, surface?: "sidebar") {
    if (!value.trim()) {
      cancelInlineName();
      return;
    }
    saveInlineEdit(key, type, value, surface);
  }
  function renderNameEditor(key: string, type: NodeRef["type"], label: string, fallback: string, surface?: "sidebar", creating = false) {
    const value = editName?.key === key ? editName.value : fallback;
    return <InlineNameEditor ariaLabel={label} dataKey={key} error={inlineNameError(value, type, key, surface, creating)} isSidebar={surface === "sidebar"} key={key} onBlur={() => blurInlineEdit(key, type, editName?.key === key ? editName.value : value, surface)} onCancel={cancelInlineName} onChange={(nextValue) => { setShakeEditKey(null); setEditName((old) => old ? { ...old, value: nextValue } : { key, value: nextValue, surface }); }} onConfirm={() => saveInlineEdit(key, type, editName?.key === key ? editName.value : value, surface)} shaking={shakeEditKey === key} value={value} />;
  }
  function shakeInlineName(key: string) {
    setShakeEditKey(null);
    window.requestAnimationFrame(() => setShakeEditKey(key));
  }
  function cancelInlineName() {
    setNewItemDraft(null); setEditName(null); setShakeEditKey(null);
  }
  function beginNewItem(type: "folder" | "file", defaultName?: string) { guardUnsavedEdit(() => beginNewItemNow(type, defaultName)); }
  function beginNewItemNow(type: "folder" | "file", defaultName?: string) {
    if (isTrash || archiveView) return;
    const name = defaultName ?? (type === "folder" ? "새 폴더" : "새 텍스트 문서.txt");
    setNewMenu(false); setContextMenu(null); setContextNewMenu(false); setNewItemDraft(type); setSelected([]); creatingItem.current = false;
    setEditName({ key: "new-item", value: name }); setShakeEditKey(null);
    window.setTimeout(() => {
      const input = document.querySelector<HTMLInputElement>('[data-edit-key="new-item"]');
      if (!input) return;
      input.focus();
      const dot = name.lastIndexOf(".");
      if (type === "file" && dot > 0) input.setSelectionRange(0, dot); else input.select();
    }, 0);
  }
  async function saveNewItem(name: string) {
    const type = newItemDraft;
    if (!type) return;
    if (isTrash) { setNewItemDraft(null); setEditName(null); return; }
    if (creatingItem.current) return;
    const clean = name.trim();
    if (!clean) { setNewItemDraft(null); setEditName(null); return; }
    const validation = inlineNameError(clean, type, "new-item", undefined, true);
    if (validation) { shakeInlineName("new-item"); return; }
    const displayName = type === "file" ? ensureTextFileExtension(clean) : clean;
    creatingItem.current = true; setBusy(type === "folder" ? "폴더 만드는 중" : "파일 만드는 중");
    try {
      let created: NodeRef;
      if (type === "folder") {
        const result = await api<{ folder: CloudFolder }>("/api/folders", {
          body: JSON.stringify({ isPinned: current.id === null, name: displayName, parentId: current.id }),
          headers: { "Content-Type": "application/json" }, method: "POST"
        });
        created = { id: result.folder.id, type: "folder" };
      } else {
        const result = await api<{ file: ExplorerFile }>("/api/files/create", {
          body: JSON.stringify({ name: displayName, parentId: current.id }),
          headers: { "Content-Type": "application/json" }, method: "POST"
        });
        created = { id: result.file.id, type: "file" };
      }
      setNewItemDraft(null); setEditName(null); setShakeEditKey(null);
      await Promise.all([loadListing(current.id, query), loadPinned(), loadStorage()]);
      setSelected([keyOf(created)]);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : (type === "folder" ? "폴더를 만들지 못했습니다." : "파일을 만들지 못했습니다."));
      setNewItemDraft(null); setEditName(null); setShakeEditKey(null);
    } finally { creatingItem.current = false; setBusy(""); }
  }
  async function commitRename(item: NodeRef, name: string, surface?: "sidebar") {
    const key = keyOf(item);
    if (!name.trim()) { setEditName(null); return; }
    const validation = inlineNameError(name, item.type, key, surface);
    if (validation) { shakeInlineName(key); return; }
    setEditName(null); setShakeEditKey(null);
    try {
      await api("/api/" + (item.type === "folder" ? "folders" : "files") + "/" + item.id, {
        body: JSON.stringify({ name: name.trim() }), headers: { "Content-Type": "application/json" }, method: "PATCH"
      });
      if (selectedFile?.id === item.id) setPreview({ status: "idle" });
      await Promise.all([loadListing(current.id, query), loadPinned(), loadStorage()]);
      if (surface === "sidebar") setRootListing(await api<Listing>("/api/folders"));
    } catch (error) { setNotice(error instanceof Error ? error.message : "이름을 바꾸지 못했습니다."); }
  }
  function renamePinned(folder: CloudFolder) {
    const key = keyOf({ id: folder.id, type: "folder" });
    setEditName({ key, value: folder.name, surface: "sidebar" }); setShakeEditKey(null);
    window.setTimeout(() => { const input = document.querySelector<HTMLInputElement>('[data-edit-key="' + key + '"]'); input?.focus(); input?.select(); }, 0);
  }
  async function togglePin(folder: CloudFolder, isPinned: boolean) {
    try {
      await api("/api/folders/" + folder.id, { body: JSON.stringify({ isPinned }), headers: { "Content-Type": "application/json" }, method: "PATCH" });
      await Promise.all([loadPinned(), loadListing(current.id, query)]);
      if (current.id !== null || query.trim()) setRootListing(await api<Listing>("/api/folders"));
      setContextMenu(null);
    } catch (error) { setNotice(error instanceof Error ? error.message : "고정 상태를 바꾸지 못했습니다."); }
  }
  async function deleteItems(items: NodeRef[]) {
    if (isTrash) return;
    if (!items.length || !window.confirm(items.length + "개 항목을 휴지통으로 이동할까요?")) return;
    setBusy("삭제하는 중");
    try {
      for (const item of items) await api("/api/" + (item.type === "folder" ? "folders" : "files") + "/" + item.id, { method: "DELETE" });
      setSelected([]); setPreview({ status: "idle" });
      const deletedFolderIds = items.filter((item) => item.type === "folder").map((item) => item.id);
      const { path, movedUp } = removeDeletedFoldersFromHistory(deletedFolderIds);
      if (movedUp) setQuery("");
      await Promise.all([loadListing(movedUp ? path.at(-1)?.id ?? null : current.id, movedUp ? "" : query), loadPinned(), loadStorage(), loadTrashStatus()]);
    } catch (error) { setNotice(error instanceof Error ? error.message : "삭제하지 못했습니다."); }
    finally { setBusy(""); }
  }
  async function restoreItems(items: NodeRef[]) {
    if (!items.length) return;
    setBusy("복원하는 중"); setNotice("");
    try {
      const roots = trashRootItems(items);
      for (const item of roots) await api("/api/trash", {
        body: JSON.stringify({ action: "restore", id: item.id, type: item.type }),
        headers: { "Content-Type": "application/json" }, method: "POST"
      });
      setSelected([]); setPreview({ status: "idle" });
      if (isTrash) setTrashCrumbs([TRASH]);
      await Promise.all([loadListing(isTrash ? TRASH.id : current.id, ""), loadPinned(), loadStorage(), loadTrashStatus()]);
    } catch (error) { setNotice(error instanceof Error ? error.message : "항목을 복원하지 못했습니다."); }
    finally { setBusy(""); }
  }
  async function permanentlyDeleteItems(items: NodeRef[]) {
    if (!items.length || !window.confirm(items.length + "개 항목을 영구 삭제합니다. 되돌릴 수 없습니다. 계속할까요?")) return;
    setBusy("영구 삭제하는 중"); setNotice("");
    try {
      for (const item of trashRootItems(items)) await api("/api/trash", {
        body: JSON.stringify({ action: "delete", id: item.id, type: item.type }),
        headers: { "Content-Type": "application/json" }, method: "POST"
      });
      setSelected([]); setPreview({ status: "idle" });
      if (isTrash) setTrashCrumbs([TRASH]);
      await Promise.all([loadListing(isTrash ? TRASH.id : null, ""), loadPinned(), loadStorage(), loadTrashStatus()]);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "영구 삭제하지 못했습니다.");
      if (isTrash) setTrashCrumbs([TRASH]);
      await Promise.all([loadListing(isTrash ? TRASH.id : null, ""), loadStorage(), loadTrashStatus()]);
    } finally { setBusy(""); }
  }
  async function emptyTrash() {
    if (!window.confirm("휴지통의 모든 항목을 영구 삭제합니다. 되돌릴 수 없습니다. 계속할까요?")) return;
    setBusy("휴지통 비우는 중"); setNotice("");
    try {
      await api("/api/trash", { method: "DELETE" });
      setSelected([]); setPreview({ status: "idle" });
      setTrashCrumbs([TRASH]);
      await Promise.all([loadListing(TRASH.id, ""), loadPinned(), loadStorage(), loadTrashStatus()]);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "휴지통을 비우지 못했습니다.");
      await Promise.all([loadListing(TRASH.id, ""), loadStorage(), loadTrashStatus()]);
    } finally { setBusy(""); }
  }
  function trashRootItems(items: NodeRef[]) {
    const roots = new Map<string, NodeRef>();
    for (const item of items) {
      const entry = item.type === "file"
        ? listing.files.find((file) => file.id === item.id)
        : listing.folders.find((folder) => folder.id === item.id) ?? trashSidebarFolders.find((folder) => folder.id === item.id);
      const id = item.trashRootId ?? entry?.trash_root_id ?? item.id;
      const type = item.trashRootType ?? entry?.trash_root_type ?? item.type;
      roots.set(type + ":" + id, { id, type });
    }
    return [...roots.values()];
  }
  function planFromFiles(files: FileList | File[], targetId: string | null): UploadPlan {
    const plan: UploadPlan = { targetId, files: [], folders: [] };
    for (const file of Array.from(files)) {
      const relative = String((file as File & { webkitRelativePath?: string }).webkitRelativePath ?? "");
      const path = (relative || file.name).split("/").filter(Boolean);
      if (!path.length) continue;
      plan.files.push({ file, path });
      for (let depth = 1; depth < path.length; depth += 1) plan.folders.push(path.slice(0, depth));
    }
    return plan;
  }

  async function handleFolderInput(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const plan: UploadPlan = { targetId: current.id, files: [], folders: [] };
    const entries = (input as HTMLInputElement & { webkitEntries?: WebkitEntry[] }).webkitEntries ?? [];
    for (const entry of entries) await collectWebkitEntry(entry, [], plan);
    if (plan.files.length || plan.folders.length) await prepareUpload(plan);
    else if (input.files?.length) await prepareUpload(planFromFiles(input.files, current.id));
    else setNotice("빈 폴더 업로드에는 폴더 선택 창을 사용해 주세요.");
    input.value = "";
  }

  async function chooseFolderUpload() {
    setNewMenu(false);
    const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
    if (!picker) { folderInput.current?.click(); return; }
    try {
      const root = await picker.call(window);
      const plan: UploadPlan = { targetId: current.id, files: [], folders: [] };
      async function walk(directory: DirectoryHandle, parent: string[]) {
        const path = [...parent, directory.name];
        plan.folders.push(path);
        for await (const child of directory.values()) {
          if (child.kind === "directory") await walk(child, path);
          else plan.files.push({ file: await child.getFile(), path: [...path, child.name] });
        }
      }
      await walk(root, []);
      await prepareUpload(plan);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) setNotice(error instanceof Error ? error.message : "폴더를 읽지 못했습니다.");
    }
  }

  async function prepareUpload(input: UploadPlan) {
    if (isTrash) return;
    const folders = new Map(input.folders.filter((path) => path.length).map((path) => [path.join("/"), path]));
    for (const { path } of input.files) for (let depth = 1; depth < path.length; depth += 1) folders.set(path.slice(0, depth).join("/"), path.slice(0, depth));
    const plan = { ...input, folders: [...folders.values()].sort((a, b) => a.length - b.length || a.join("/").localeCompare(b.join("/"))) };
    if (!plan.folders.length && !plan.files.length) return;
    try {
      const params = new URLSearchParams(); if (plan.targetId) params.set("parentId", plan.targetId);
      const siblings = await api<Listing>("/api/folders" + (params.size ? "?" + params : ""));
      const rootEntries = new Map<string, { path: string[]; type: "file" | "folder" }>();
      for (const path of plan.folders.filter((entry) => entry.length === 1)) rootEntries.set(path[0], { path, type: "folder" });
      for (const { path } of plan.files.filter((entry) => entry.path.length === 1)) rootEntries.set(path[0], { path, type: "file" });
      const collisions: UploadCollision[] = [];
      for (const [name, entry] of rootEntries) {
        const matches = [
          ...siblings.folders.filter((folder) => folder.name.toLocaleLowerCase() === name.toLocaleLowerCase()).map((folder) => ({ id: folder.id, type: "folder" as const })),
          ...siblings.files.filter((file) => file.name.toLocaleLowerCase() === name.toLocaleLowerCase()).map((file) => ({ id: file.id, type: "file" as const }))
        ];
        for (const existing of matches) collisions.push({ path: entry.path, existing, name });
      }
      if (collisions.length) setUploadPrompt({ plan, collisions });
      else await finishUpload(plan, "keep", []);
    } catch (error) { setNotice(error instanceof Error ? error.message : "업로드 대상을 확인하지 못했습니다."); }
  }

  async function finishUpload(source: UploadPlan, strategy: "overwrite" | "rename" | "keep", collisions: UploadCollision[]) {
    setUploadPrompt(null);
    const plan: UploadPlan = { ...source, files: [...source.files], folders: [...source.folders] };
    setNotice("");
    let completed = false;
    try {
      if (strategy === "overwrite") {
        const removed = new Set<string>();
        for (const collision of collisions) {
          const key = keyOf(collision.existing);
          if (!removed.has(key)) {
            await api("/api/" + (collision.existing.type === "folder" ? "folders" : "files") + "/" + collision.existing.id, { method: "DELETE" });
            removed.add(key);
          }
        }
      }
      if (strategy === "rename") {
        const params = new URLSearchParams(); if (plan.targetId) params.set("parentId", plan.targetId);
        const siblings = await api<Listing>("/api/folders" + (params.size ? "?" + params : ""));
        const occupied = [...siblings.folders, ...siblings.files].map((entry) => entry.name);
        const plannedRoots = new Set([
          ...plan.folders.filter((path) => path.length === 1).map((path) => path[0]),
          ...plan.files.filter((entry) => entry.path.length === 1).map((entry) => entry.path[0])
        ]);
        const renames = new Map<string, string>();
        for (const collision of collisions) {
          const key = collision.path.join("/");
          if (renames.has(key)) continue;
          const renamed = uniqueDisplayName(collision.name, [...occupied, ...plannedRoots], collision.existing.type === "folder" ? 80 : 180);
          renames.set(key, renamed); plannedRoots.add(renamed);
        }
        const renamePath = (path: string[]) => path.map((part, index) => renames.get(path.slice(0, index + 1).join("/")) ?? part);
        plan.folders = plan.folders.map(renamePath);
        plan.files = plan.files.map((entry) => ({ ...entry, path: renamePath(entry.path) }));
      }

      const total = plan.folders.length + plan.files.length;
      if (uploadProgressTimer.current !== null) window.clearTimeout(uploadProgressTimer.current);
      let completedItems = 0;
      const updateProgress = (fileName: string, percent: number, finished = false) => setUploadProgress({ current: Math.max(1, Math.min(total, completedItems + (finished ? 0 : 1))), total, fileName, percent });
      updateProgress(plan.folders[0]?.at(-1) ?? plan.files[0]?.path.at(-1) ?? "폴더", 0);
      const folderIds = new Map<string, string | null>([["", plan.targetId]]);
      for (const path of plan.folders) {
        const name = path.at(-1)!;
        const parentId = folderIds.get(path.slice(0, -1).join("/")) ?? plan.targetId;
        const result = await api<{ folder: CloudFolder }>("/api/folders", {
          body: JSON.stringify({ isPinned: parentId === null, name, parentId }), headers: { "Content-Type": "application/json" }, method: "POST"
        });
        folderIds.set(path.join("/"), result.folder.id);
        completedItems += 1; updateProgress(name, 100, true);
      }
      for (const { file, path } of plan.files) {
        const name = path.at(-1)!;
        const destination = folderIds.get(path.slice(0, -1).join("/")) ?? plan.targetId;
        const key = "personal-cloud-upload:" + (destination ?? "root") + ":" + name + ":" + file.size + ":" + file.lastModified;
        let uploadId = localStorage.getItem(key); let offset = 0;
        if (uploadId) {
          const status = await fetch("/api/uploads/" + uploadId, { credentials: "same-origin" });
          if (status.ok) offset = (await status.json() as { offset: number }).offset;
          else { uploadId = null; localStorage.removeItem(key); }
        }
        if (!uploadId) {
          const started = await api<{ uploadId: string; offset: number }>("/api/uploads", {
            body: JSON.stringify({ folderId: destination, mimeType: file.type, name, sizeBytes: file.size }),
            headers: { "Content-Type": "application/json" }, method: "POST"
          });
          uploadId = started.uploadId; offset = started.offset; localStorage.setItem(key, uploadId);
        }
        while (offset < file.size) {
          const end = Math.min(file.size, offset + CHUNK_SIZE);
          offset = (await api<{ offset: number }>("/api/uploads/" + uploadId, {
            body: file.slice(offset, end), headers: { "Upload-Offset": String(offset) }, method: "PUT"
          })).offset;
          updateProgress(name, Math.floor(offset / Math.max(file.size, 1) * 100));
        }
        await api("/api/uploads/" + uploadId, { method: "POST" }); localStorage.removeItem(key);
        completedItems += 1; updateProgress(name, 100, true);
      }
      await Promise.all([loadListing(current.id, query), loadPinned(), loadStorage(), loadTrashStatus()]);
      completed = true;
      uploadProgressTimer.current = window.setTimeout(() => setUploadProgress(null), 1500);
    } catch (error) { setNotice(error instanceof Error ? error.message : "업로드에 실패했습니다."); }
    finally { if (!completed) setUploadProgress(null); }
  }

  async function uploadFiles(fileList: FileList | File[] | null, targetId = current.id) {
    if (isTrash || !fileList?.length) return;
    await prepareUpload(planFromFiles(fileList, targetId));
    if (fileInput.current) fileInput.current.value = "";
  }

  async function collectDroppedUpload(dataTransfer: DataTransfer, targetId: string | null) {
    const plan: UploadPlan = { targetId, files: [], folders: [] };
    const items = Array.from(dataTransfer.items).filter((item) => item.kind === "file");
    const sources = items.map((item) => {
      const entry = (item as unknown as { webkitGetAsEntry?: () => unknown }).webkitGetAsEntry?.() as WebkitEntry | null | undefined;
      return { entry, file: entry ? null : item.getAsFile() };
    });
    const fallbackFiles = Array.from(dataTransfer.files);
    let foundEntries = false;
    for (const source of sources) {
      if (source.entry) { foundEntries = true; await collectWebkitEntry(source.entry, [], plan); }
      else if (source.file) plan.files.push({ file: source.file, path: [source.file.name] });
    }
    if (!foundEntries && !plan.files.length && fallbackFiles.length) return planFromFiles(fallbackFiles, targetId);
    return plan;
  }
  async function moveNode(item: NodeRef, targetId: string | null) {
    await api("/api/" + (item.type === "folder" ? "folders" : "files") + "/" + item.id, {
      body: JSON.stringify(item.type === "folder" ? { parentId: targetId } : { folderId: targetId }),
      headers: { "Content-Type": "application/json" }, method: "PATCH"
    });
  }
  function itemDragStart(event: DragEvent<HTMLElement>, item: NodeRef) {
    const items = selected.includes(keyOf(item)) ? selectedRefs : [{ id: item.id, type: item.type }];
    setDraggingItems(items);
    // A long-press drag on touch also fires the long-press menu timer; the drag wins.
    cancelLongPress(); setContextMenu(null);
    paintDragGhost(event, items.length);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(FILE_DRAG, JSON.stringify(items.filter((entry) => entry.type === "file").map((entry) => entry.id)));
    event.dataTransfer.setData(FOLDER_DRAG, JSON.stringify(items.filter((entry) => entry.type === "folder").map((entry) => entry.id)));
  }
  function invalidMoveTarget(items: NodeRef[], targetId: string | null) {
    return items.some((item) => item.type === "folder" && (item.id === targetId || crumbs.some((crumb) => crumb.id === item.id)));
  }
  function paintDragGhost(event: DragEvent<HTMLElement>, count: number) {
    const ghost = dragGhostRef.current;
    const slot = ghost?.querySelector(".win-drag-ghost-icon");
    const badge = ghost?.querySelector(".win-drag-ghost-count");
    if (!ghost || !slot || !badge || typeof event.dataTransfer.setDragImage !== "function") return;
    const source = event.currentTarget.querySelector(".win-cell-name > :first-child") ?? event.currentTarget.querySelector("svg");
    const icon = source?.cloneNode(true) as HTMLElement | undefined;
    if (icon instanceof HTMLImageElement) icon.loading = "eager";
    slot.replaceChildren(...(icon ? [icon] : []));
    badge.textContent = count > 1 ? String(count) : "";
    // Touch: lift the tile above the fingertip so it stays visible; mouse: cursor at its lower middle.
    event.dataTransfer.setDragImage(ghost, 32, lastPointerType.current === "touch" ? 84 : 50);
  }
  function dropOver(event: DragEvent<HTMLElement>, targetId: string | null) {
    if (isTrash) return;
    if ([FILE_DRAG, FOLDER_DRAG, "Files"].some((type) => event.dataTransfer.types.includes(type))) {
      // The innermost target (a folder row) decides; without this the list/shell handlers that run
      // afterwards reset the highlight to the current folder.
      event.stopPropagation();
      const internal = event.dataTransfer.types.includes(FILE_DRAG) || event.dataTransfer.types.includes(FOLDER_DRAG);
      const allowed = !internal || !invalidMoveTarget(draggingItems, targetId);
      event.preventDefault(); event.dataTransfer.dropEffect = allowed ? event.dataTransfer.types.includes("Files") && !internal ? "copy" : "move" : "none";
      setDropFolderId(allowed ? targetId ?? "root" : null);
      // Position the cursor label directly: dragover fires many times a second.
      const hint = dragHintRef.current;
      if (hint) {
        // Touch: beside the lifted tile, clear of the finger, and kept inside the screen.
        const touch = lastPointerType.current === "touch";
        const x = touch ? Math.max(8, Math.min(event.clientX + 40, window.innerWidth - hint.offsetWidth - 8)) : event.clientX + 14;
        hint.style.transform = "translate(" + x + "px, " + (touch ? event.clientY - 70 : event.clientY + 18) + "px)";
      }
    }
  }
  function folderNameForDrop(id: string) {
    if (id === "root") return HOME.name;
    return listing.folders.find((entry) => entry.id === id)?.name
      ?? pinned.find((entry) => entry.id === id)?.name
      ?? rootListing.folders.find((entry) => entry.id === id)?.name
      ?? crumbs.find((entry) => entry.id === id)?.name
      ?? "폴더";
  }
  function showBackgroundContext(event: MouseEvent) {
    if (event.defaultPrevented) return;
    if (isTrash || archiveView) return;
    event.preventDefault();
    const x = event.clientX; const y = event.clientY;
    guardUnsavedEdit(() => { setSelected([]); setContextNewMenu(false); setContextMenu({ x, y }); });
  }
  function getNodeName(item: NodeRef) {
    return item.type === "file"
      ? listing.files.find((entry) => entry.id === item.id)?.name
      : listing.folders.find((entry) => entry.id === item.id)?.name ?? pinned.find((entry) => entry.id === item.id)?.name;
  }
  async function executeMove(items: NodeRef[], targetId: string | null, collisions: MoveCollision[] = [], overwrite = false) {
    setMovePrompt(null); setBusy("이동하는 중");
    try {
      if (overwrite) {
        const removed = new Set<string>();
        for (const collision of collisions) {
          const key = keyOf(collision.target);
          if (!removed.has(key)) {
            await api("/api/" + (collision.target.type === "folder" ? "folders" : "files") + "/" + collision.target.id, { method: "DELETE" });
            removed.add(key);
          }
        }
      }
      for (const item of items) await moveNode(item, targetId);
      setSelected([]);
      await Promise.all([loadListing(current.id, query), loadPinned(), loadStorage(), loadTrashStatus()]);
    } catch (error) { setNotice(error instanceof Error ? error.message : "항목을 이동하지 못했습니다."); }
    finally { setBusy(""); setDraggingItems([]); }
  }
  function requestMove(items: NodeRef[], targetId: string | null) { guardUnsavedEdit(() => { void requestMoveNow(items, targetId); }); }
  async function requestMoveNow(items: NodeRef[], targetId: string | null) {
    if (!items.length || invalidMoveTarget(items, targetId)) return;
    try {
      const params = new URLSearchParams(); if (targetId) params.set("parentId", targetId);
      const destination = await api<Listing>("/api/folders" + (params.size ? "?" + params : ""));
      const collisions: MoveCollision[] = [];
      for (const source of items) {
        const name = getNodeName(source);
        if (!name) continue;
        const target = [...destination.folders.map((entry) => ({ id: entry.id, type: "folder" as const, name: entry.name })), ...destination.files.map((entry) => ({ id: entry.id, type: "file" as const, name: entry.name }))]
          .find((entry) => entry.name.toLocaleLowerCase() === name.toLocaleLowerCase() && entry.id !== source.id);
        if (target) collisions.push({ source, sourceName: name, target: { id: target.id, type: target.type }, targetName: target.name });
      }
      if (collisions.length) setMovePrompt({ items, targetId, collisions });
      else await executeMove(items, targetId);
    } catch (error) { setNotice(error instanceof Error ? error.message : "대상 폴더를 확인하지 못했습니다."); }
  }
  async function dropOnFolder(event: DragEvent<HTMLElement>, targetId: string | null) {
    event.preventDefault(); event.stopPropagation(); setDropFolderId(null);
    if (isTrash) return;
    if (event.dataTransfer.types.includes("Files") || event.dataTransfer.files.length) {
      await prepareUpload(await collectDroppedUpload(event.dataTransfer, targetId));
      setDraggingItems([]);
      return;
    }
    const files = JSON.parse(event.dataTransfer.getData(FILE_DRAG) || "[]") as string[];
    const folders = JSON.parse(event.dataTransfer.getData(FOLDER_DRAG) || "[]") as string[];
    const items: NodeRef[] = [...files.map((id) => ({ id, type: "file" as const })), ...folders.map((id) => ({ id, type: "folder" as const }))];
    await requestMove(items, targetId);
    setDraggingItems([]);
  }
  function beginRename(item: NodeRef, surface?: "sidebar") { guardUnsavedEdit(() => beginRenameNow(item, surface)); }
  function beginRenameNow(item: NodeRef, surface?: "sidebar") {
    const name = item.type === "folder"
      ? listing.folders.find((folder) => folder.id === item.id)?.name ?? pinned.find((folder) => folder.id === item.id)?.name ?? ""
      : listing.files.find((file) => file.id === item.id)?.name ?? pinnedFiles.find((file) => file.id === item.id)?.name ?? "";
    const key = keyOf(item);
    setEditName({ key, value: name, surface }); setShakeEditKey(null);
    window.setTimeout(() => {
      const input = document.querySelector<HTMLInputElement>('[data-edit-key="' + key + '"]');
      if (!input) return;
      input.focus();
      if (item.type === "file") {
        const dot = name.lastIndexOf(".");
        input.setSelectionRange(0, dot > 0 && dot < name.length - 1 ? dot : name.length);
      } else input.select();
    }, 0);
  }
  function copyItems(action: "copy" | "cut", items: NodeRef[]) {
    if (!items.length) return;
    setClipboard({ action, items });
    // Also put the names on the system clipboard, replacing anything copied earlier in another app,
    // so a later Ctrl+V pastes these items rather than an older screenshot or file.
    const names = items.map((item) => item.type === "folder"
      ? listing.folders.find((folder) => folder.id === item.id)?.name
      : listing.files.find((file) => file.id === item.id)?.name ?? pinnedFiles.find((file) => file.id === item.id)?.name).filter(Boolean);
    if (names.length) void navigator.clipboard?.writeText(names.join("\n")).catch(() => undefined);
  }
  function pasteClipboard() { guardUnsavedEdit(() => { void pasteClipboardNow(); }); }
  async function pasteClipboardNow() {
    const clipboard = clipboardRef.current;
    if (!clipboard?.items.length) { await pasteFromSystemClipboard(); return; }
    setBusy(clipboard.action === "cut" ? "이동하는 중" : "복사하는 중");
    try {
      for (const item of clipboard.items) {
        if (clipboard.action === "cut") await moveNode(item, current.id);
        else if (item.type === "file") await api("/api/files/" + item.id + "/copy", {
          body: JSON.stringify({ folderId: current.id }), headers: { "Content-Type": "application/json" }, method: "POST"
        });
        else await api("/api/folders/" + item.id + "/copy", {
          body: JSON.stringify({ folderId: current.id }), headers: { "Content-Type": "application/json" }, method: "POST"
        });
      }
      if (clipboard.action === "cut") setClipboard(null);
      await loadListing(current.id, query);
    } catch (error) { setNotice(error instanceof Error ? error.message : "붙여넣지 못했습니다."); }
    finally { setBusy(""); }
  }
  /** Paste images/text copied in other apps (phones have no Ctrl+V): uploads them to this folder. */
  async function pasteFromSystemClipboard() {
    if (isTrash || archiveView) return;
    if (typeof navigator.clipboard?.read !== "function") { setNotice("이 브라우저는 클립보드 붙여넣기를 지원하지 않습니다."); return; }
    try {
      const items = await navigator.clipboard.read();
      const files: File[] = [];
      const stamp = clipboardStamp();
      for (const item of items) {
        const imageType = item.types.find((type) => type.startsWith("image/"));
        if (imageType) {
          const blob = await item.getType(imageType);
          files.push(new File([blob], "붙여넣은 이미지 " + stamp + (files.length ? "-" + (files.length + 1) : "") + "." + (IMAGE_EXTENSION[imageType] ?? "png"), { type: imageType }));
        } else if (item.types.includes("text/plain")) {
          const text = await (await item.getType("text/plain")).text();
          if (text.trim()) files.push(new File([text], "붙여넣은 텍스트 " + stamp + (files.length ? "-" + (files.length + 1) : "") + ".txt", { type: "text/plain" }));
        }
      }
      if (!files.length) { setNotice("클립보드에 붙여넣을 이미지나 텍스트가 없습니다."); return; }
      await uploadFiles(files);
    } catch (error) {
      setNotice(error instanceof DOMException && error.name === "NotAllowedError"
        ? "클립보드 접근이 허용되지 않았습니다. 브라우저의 클립보드 권한을 확인해 주세요."
        : "클립보드를 읽지 못했습니다.");
    }
  }
  /** Sends files to other apps through the OS share sheet (Web Share API Level 2). */
  async function shareItems(items: NodeRef[]) {
    const rows = items.filter((item) => item.type === "file")
      .map((item) => listing.files.find((file) => file.id === item.id) ?? pinnedFiles.find((file) => file.id === item.id))
      .filter((file): file is ExplorerFile => Boolean(file));
    if (!rows.length) { setNotice("폴더는 공유할 수 없습니다. 파일을 선택하거나 압축한 뒤 공유해 주세요."); return; }
    const key = rows.map((file) => file.id).join(",");
    if (preparedShare?.key === key) { await runShare(preparedShare.files, key); return; }
    if (rows.reduce((sum, file) => sum + Number(file.size_bytes), 0) > SHARE_MAX_BYTES) { setNotice("한 번에 200 MB 이상은 공유할 수 없습니다. 다운로드를 이용해 주세요."); return; }
    setBusy("공유할 파일을 준비하는 중");
    let files: File[];
    try {
      files = await Promise.all(rows.map(async (file) => {
        const response = await fetch("/api/files/" + file.id + "/download", { credentials: "same-origin" });
        if (response.status === 401) window.dispatchEvent(new Event("cloud-session-expired"));
        if (!response.ok) throw new Error("'" + file.name + "' 파일을 불러오지 못했습니다.");
        const blob = await response.blob();
        return new File([blob], file.name, { type: file.mime_type || blob.type || "application/octet-stream" });
      }));
    } catch (error) { setNotice(error instanceof Error ? error.message : "공유할 파일을 불러오지 못했습니다."); return; }
    finally { setBusy(""); }
    if (!navigator.canShare({ files })) { setNotice("이 브라우저는 이 파일 형식의 공유를 지원하지 않습니다. 다운로드를 이용해 주세요."); return; }
    await runShare(files, key);
  }
  async function runShare(files: File[], key: string) {
    try { await navigator.share({ files }); setPreparedShare(null); }
    catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      if (name === "AbortError") { setPreparedShare(null); return; }
      // Downloading took longer than the tap's user activation lasts (strict on iOS Safari):
      // keep the files and let a fresh tap on the banner open the share sheet.
      if (name === "NotAllowedError") { setPreparedShare({ key, files }); return; }
      setPreparedShare(null);
      setNotice("공유하지 못했습니다. 다운로드를 이용해 주세요.");
    }
  }
  async function uploadSharedFiles() {
    const files = sharedIncoming;
    if (!files?.length || isTrash || archiveView) return;
    setSharedIncoming(null);
    await uploadFiles(files);
  }
  async function download(item: NodeRef) {
    if (item.type === "folder") {
      const response = await fetch("/api/download-zip", {
        body: JSON.stringify({ items: [{ type: "folder", id: item.id }] }),
        headers: { "Content-Type": "application/json" }, method: "POST", credentials: "same-origin"
      });
      if (!response.ok) { setNotice("폴더를 압축하지 못했습니다."); return; }
      const anchor = document.createElement("a"); anchor.href = URL.createObjectURL(await response.blob());
      anchor.download = (listing.folders.find((folder) => folder.id === item.id)?.name ?? "폴더") + ".zip";
      anchor.click(); URL.revokeObjectURL(anchor.href);
    } else window.location.assign("/api/files/" + item.id + "/download");
  }
  async function downloadSelection() {
    if (selectedRefs.length === 1) { await download(selectedRefs[0]); return; }
    const response = await fetch("/api/download-zip", {
      body: JSON.stringify({ items: selectedRefs }), headers: { "Content-Type": "application/json" },
      method: "POST", credentials: "same-origin"
    });
    if (!response.ok) { setNotice("선택 항목을 압축하지 못했습니다."); return; }
    const anchor = document.createElement("a"); anchor.href = URL.createObjectURL(await response.blob());
    anchor.download = "선택한 항목.zip"; anchor.click(); URL.revokeObjectURL(anchor.href);
  }
  async function compressItems(items: NodeRef[], format: "zip" | "7z" | "tar") {
    if (!items.length) return;
    setCompressMenu(false); setContextMenu(null); setBusy("압축 파일을 만드는 중"); setNotice("");
    try {
      const response = await fetch("/api/download-zip", {
        body: JSON.stringify({ format, items }), headers: { "Content-Type": "application/json" },
        method: "POST", credentials: "same-origin"
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({})) as { error?: string }).error ?? "압축 파일을 만들지 못했습니다.");
      const objectUrl = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a"); anchor.href = objectUrl;
      const itemName = items.length === 1 ? (items[0].type === "folder" ? listing.folders.find((folder) => folder.id === items[0].id)?.name ?? pinned.find((folder) => folder.id === items[0].id)?.name : listing.files.find((file) => file.id === items[0].id)?.name) : "선택한 항목";
      anchor.download = (itemName || "선택한 항목") + "." + format; anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (error) { setNotice(error instanceof Error ? error.message : "압축 파일을 만들지 못했습니다."); }
    finally { setBusy(""); }
  }
  function showItemContext(event: MouseEvent, item: NodeRef, surface?: "sidebar") {
    event.preventDefault();
    const x = event.clientX; const y = event.clientY;
    guardUnsavedEdit(() => {
      if (!selected.includes(keyOf(item))) setSelected([keyOf(item)]);
      setContextMenu({ x, y, item, surface });
    });
  }
  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setAuthBusy(true); setAuthMessage("");
    try {
      const result = await api<{ user: User }>("/api/auth/login", {
        body: JSON.stringify({ username, password }), headers: { "Content-Type": "application/json" }, method: "POST"
      });
      setUser(result.user);
    } catch (error) { setAuthMessage(error instanceof Error ? error.message : "로그인하지 못했습니다."); }
    finally { setAuthBusy(false); }
  }
  async function signOut() {
    await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    setUser(null); setListing({ files: [], folders: [] }); setPinned([]); setPinnedFiles([]); setTrashSidebarFolders([]); setSelected([]); setCrumbs([HOME]); setIsTrash(false);
  }

  useEffect(() => {
    function shortcuts(event: globalThis.KeyboardEvent) {
      if (!user || documentEditorFile) return;
      const typing = event.target instanceof HTMLElement && ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName);
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && textEdit) { event.preventDefault(); if (dirtyEditPrompt) void resolveUnsavedEdit("save"); else void saveTextEdit(textFullscreen); return; }
      if ((event.ctrlKey || event.metaKey) && ["+", "=", "-", "_", "Add", "Subtract"].includes(event.key)) {
        event.preventDefault(); setPreviewZoom((value) => Math.max(0.5, Math.min(3, value + (["-", "_", "Subtract"].includes(event.key) ? -0.1 : 0.1)))); return;
      }
      if (event.key === "Escape") {
        if (dirtyEditPrompt) { void resolveUnsavedEdit("cancel"); return; }
        if (textFullscreen) { closeTextFullscreen(); return; }
        setContextMenu(null); setMovePrompt(null); setUploadPrompt(null); setNewMenu(false); setSortMenu(false); setCompressMenu(false); setCrumbMenu(null); setAddressEditing(false);
        if (textEdit) cancelTextEdit();
        return;
      }
      if (typing) return;
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.shiftKey && event.key.toLowerCase() === "n" && !isTrash) { event.preventDefault(); beginNewItem("folder"); }
      else if (mod && event.key.toLowerCase() === "f") { event.preventDefault(); searchInput.current?.focus(); }
      else if (mod && event.key.toLowerCase() === "a") { event.preventDefault(); setSelected([...visibleFolders.map((folder) => "folder:" + folder.id), ...visibleFiles.map((file) => "file:" + file.id)]); }
      else if (mod && event.key.toLowerCase() === "c" && !isTrash) { event.preventDefault(); copyItems("copy", selectedRefs); }
      else if (mod && event.key.toLowerCase() === "x" && !isTrash) { event.preventDefault(); copyItems("cut", selectedRefs); }
      else if (mod && event.key.toLowerCase() === "v" && !isTrash && !archiveView) {
        // Not prevented: the browser's paste event carries files copied in other apps (handled
        // below). Browsers that fire no paste event on non-editable focus fall back to this timer.
        window.clearTimeout(pasteFallbackTimer.current);
        pasteFallbackTimer.current = window.setTimeout(() => { pasteFallbackTimer.current = 0; if (clipboardRef.current?.items.length) pasteClipboard(); }, 0);
      }
      else if (event.key === "F2" && selectedRefs[0] && !isTrash) { event.preventDefault(); beginRename(selectedRefs[0]); }
      else if (event.key === "Delete" && selectedRefs.length) { event.preventDefault(); if (isTrash) void permanentlyDeleteItems(selectedRefs); else void deleteItems(selectedRefs); }
      else if (event.altKey && event.key === "ArrowLeft") { event.preventDefault(); goBack(); }
      else if (event.altKey && event.key === "ArrowRight") { event.preventDefault(); goForward(); }
      else if (event.altKey && event.key === "ArrowUp") { event.preventDefault(); goUp(); }
      else if (event.key === "Backspace") { event.preventDefault(); goBack(); }
      else if (event.key === "Enter" && archiveSelected) { event.preventDefault(); openArchiveEntry(archiveSelected); }
      else if (event.key === "Enter" && selectedRefs.length === 1) { event.preventDefault(); openNode(selectedRefs[0]); }
      else if (event.key === " " && selectedFile) { event.preventDefault(); void loadPreview(selectedFile); }
    }
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [user, documentEditorFile, visibleFolders, visibleFiles, selectedRefs, selectedFile, selected, isTrash, archiveView, archiveSelected, textEdit, dirtyEditPrompt, textFullscreen]);
  // Ctrl+V / paste: files or screenshots from the system clipboard are uploaded to this folder;
  // otherwise items copied inside the explorer are pasted. Re-bound each render for fresh state.
  useEffect(() => {
    function onPaste(event: ClipboardEvent) {
      if (!user || documentEditorFile || textFullscreen || isTrash || archiveView) return;
      const target = event.target;
      if (target instanceof HTMLElement && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) return;
      window.clearTimeout(pasteFallbackTimer.current); pasteFallbackTimer.current = 0;
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length) { event.preventDefault(); void uploadFiles(files.map(namePastedFile)); return; }
      if (clipboardRef.current?.items.length) { event.preventDefault(); pasteClipboard(); }
    }
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  });

  useEffect(() => {
    const closeOutside = (event: globalThis.PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (!event.target.closest(".win-new-menu-anchor")) setNewMenu(false);
      if (!event.target.closest(".win-sort-anchor")) setSortMenu(false);
      if (!event.target.closest(".win-compress-anchor")) setCompressMenu(false);
      if (!event.target.closest(".win-address")) setCrumbMenu(null);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);

  useEffect(() => {
    const panel = document.querySelector<HTMLElement>(".win-preview-top");
    if (!panel) return;
    const zoomWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      setPreviewZoom((value) => Math.max(0.5, Math.min(3, value + (event.deltaY < 0 ? 0.08 : -0.08))));
    };
    panel.addEventListener("wheel", zoomWheel, { passive: false });
    return () => panel.removeEventListener("wheel", zoomWheel);
  }, [user, preview]);

  if (authLoading) return <main className="win-login-page"><LoaderCircle className="win-spin" /></main>;
  if (!user) return <main className="win-login-page"><form className="win-login-card" onSubmit={handleLogin}>
    <Image alt="" aria-hidden="true" height={48} src="/brand-icon.png" width={48} /><h1>내 클라우드</h1>
    <label>아이디<input autoComplete="username" autoCapitalize="none" onChange={(event) => setUsername(event.target.value)} required value={username} /></label>
    <label>비밀번호<input autoComplete="current-password" onChange={(event) => setPassword(event.target.value)} required type="password" value={password} /></label>
    <button disabled={authBusy} type="submit">{authBusy ? "로그인 중…" : "로그인"}</button>
  </form>{authMessage ? <div className="win-toast win-login-toast" role="alert"><span>{authMessage}</span><button aria-label="알림 닫기" onClick={() => setAuthMessage("")} type="button"><X /></button></div> : null}</main>;

  const resizeColumn = (target: "modified" | "type" | "size", event: PointerEvent<HTMLButtonElement>) => {
    event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resizeState.current = { target, x: event.clientX, width: columnWidth[target] };
    document.body.classList.add("win-is-resizing");
  };
  const selectedLabel = archiveView ? archiveSelected ? "1개 항목 선택함" + (archiveSelected.size ? "  " + formatFileSize(archiveSelected.size) : "") : archiveView.entries.length + "개 항목" : selected.length ? selected.length + "개 항목 선택함" + (selectedBytes ? "  " + formatFileSize(selectedBytes) : "") : totalItems + "개 항목";
  const baseCrumbs = isTrash ? trashCrumbs : crumbs;
  const addressCrumbs = archiveView ? [...baseCrumbs, { id: "__archive__", name: archiveView.file.name }, ...archiveView.path.split("/").filter(Boolean).map((name, index) => ({ id: "__archive_path_" + index, name }))] : baseCrumbs;
  const showSidebarItems = true;
  const usedGb = (storage.usedBytes / (1024 ** 3)).toFixed(3);
  const quotaGb = (storage.quotaBytes / (1024 ** 3)).toFixed(2);
  const selectedTxtFile = Boolean(selectedFile && isPlainTextEditableFile(selectedFile.name));
  const selectedWebEditorEngine = selectedFile ? getWebEditorEngine(selectedFile.name, selectedFile.mime_type) : null;
  const canOpenWebEditor = Boolean(selectedFile && !isTrash && selectedWebEditorEngine && Number(selectedFile.size_bytes) < WEB_EDITOR_MAX_BYTES);
  const editingSelectedFile = Boolean(textEdit && selectedTxtFile && textEdit.fileId === selectedFile?.id);
  const canEditSelectedFile = Boolean(selectedFile && !isTrash && selectedTxtFile && Number(selectedFile.size_bytes) < PREVIEW_LIMIT && preview.status === "ready" && preview.kind === "text");
  const contextMenuFile = contextMenu?.item?.type === "file"
    ? listing.files.find((entry) => entry.id === contextMenu.item?.id) ?? pinnedFiles.find((entry) => entry.id === contextMenu.item?.id) ?? null
    : null;
  const contextMenuWebEditable = Boolean(contextMenuFile && !isTrash && getWebEditorEngine(contextMenuFile.name, contextMenuFile.mime_type));

  // Detail columns (modified/type/size) are shown left to right only while they fit next to a
  // name column of at least nameMin; any that would be cut off are hidden, and names ellipsize.
  const detailWidths = fileArea.compact ? { modified: 145, type: 95, size: 75 } : columnWidth;
  const nameMin = fileArea.compact ? 110 : MIN_FILE_AREA_WIDTH;
  const shownColumns: Array<(typeof DETAIL_COLUMNS)[number]> = [];
  if (!fileArea.width) shownColumns.push(...DETAIL_COLUMNS);
  else {
    let room = fileArea.width - nameMin;
    for (const column of DETAIL_COLUMNS) {
      if (room < detailWidths[column]) break;
      shownColumns.push(column); room -= detailWidths[column];
    }
  }
  const fileGrid = (shownColumns.length ? "minmax(" + nameMin + "px, 1fr) " : "minmax(0, 1fr)") + shownColumns.map((column) => detailWidths[column] + "px").join(" ");
  const hiddenColumnClasses = DETAIL_COLUMNS.filter((column) => !shownColumns.includes(column)).map((column) => "hide-" + column).join(" ");
  const dropHint = dropFolderId && (draggingItems.length ? dropFolderId !== (current.id ?? "root") : true)
    ? (draggingItems.length ? "→ " + folderNameForDrop(dropFolderId) + "(으)로 이동" : "+ " + folderNameForDrop(dropFolderId) + "에 업로드")
    : "";
  const hasPreviewSubject = Boolean(selectedFile || (archiveView && archiveSelected));
  return <><main className={"win-shell " + (sidebarOpen ? "is-sidebar-open " : "") + (hasPreviewSubject ? "has-preview " : "") + (coarsePointer ? "is-touch " : "")} data-theme={theme} onDragLeave={(event) => { if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget as Node)) setDropFolderId(null); }} onDragOver={(event) => !archiveView && dropOver(event, isTrash ? null : current.id)} onDrop={(event) => !archiveView && void dropOnFolder(event, isTrash ? null : current.id)} style={{ "--win-preview-width": previewWidth + "px", "--win-modified-width": columnWidth.modified + "px", "--win-type-width": columnWidth.type + "px", "--win-size-width": columnWidth.size + "px" } as CSSProperties}>
    <input className="win-hidden" multiple onChange={(event: ChangeEvent<HTMLInputElement>) => void uploadFiles(event.target.files)} ref={fileInput} type="file" />
    <input className="win-hidden" multiple onChange={(event: ChangeEvent<HTMLInputElement>) => void handleFolderInput(event)} ref={folderInput} type="file" {...({ webkitdirectory: "" } as InputHTMLAttributes<HTMLInputElement>)} />
    {notice || busy ? <div className={"win-toast " + (notice ? "is-error" : "")} role={notice ? "alert" : "status"}>
      {notice ? <span>{notice}</span> : <><LoaderCircle className="win-spin" /><span>{busy}</span></>}
      {notice ? <button aria-label="알림 닫기" onClick={() => setNotice("")} type="button"><X /></button> : null}
    </div> : null}
    {user && sharedIncoming?.length ? <div className="win-share-banner" role="status">
      <Upload aria-hidden="true" />
      <span className="win-share-banner-text">공유받은 파일 {sharedIncoming.length}개 <small>{isTrash || archiveView ? "업로드할 폴더로 이동해 주세요" : "→ " + current.name}</small></span>
      <button className="is-primary" disabled={isTrash || Boolean(archiveView)} onClick={() => void uploadSharedFiles()} type="button">여기에 업로드</button>
      <button aria-label="공유받은 파일 버리기" onClick={() => setSharedIncoming(null)} type="button"><X /></button>
    </div> : user && shareTargetError ? <div className="win-share-banner is-error" role="alert">
      <Upload aria-hidden="true" />
      <span className="win-share-banner-text">{shareTargetError}</span>
      <button aria-label="알림 닫기" onClick={() => setShareTargetError("")} type="button"><X /></button>
    </div> : preparedShare ? <div className="win-share-banner" role="status">
      <Share2 aria-hidden="true" />
      <span className="win-share-banner-text">공유할 파일 {preparedShare.files.length}개 준비 완료</span>
      <button className="is-primary" onClick={() => void runShare(preparedShare.files, preparedShare.key)} type="button">공유하기</button>
      <button aria-label="공유 취소" onClick={() => setPreparedShare(null)} type="button"><X /></button>
    </div> : null}

    <header className="win-navigation">
      <button aria-label="사이드바 열기" className="win-mobile-sidebar-toggle" onClick={() => setSidebarOpen(true)} type="button"><Menu /></button>
      <div className="win-nav-buttons">
        <button aria-label="뒤로" disabled={isTrash ? trashCrumbs.length <= 1 && !archiveView : !archiveView && crumbs.length <= 1} onClick={goBack} title="뒤로" type="button"><ArrowLeft /></button>
        <button aria-label="앞으로" disabled={isTrash || archiveView !== null || historyIndex >= history.length - 1} onClick={goForward} title="앞으로" type="button"><ArrowRight /></button>
        <button aria-label="상위 폴더" disabled={isTrash ? trashCrumbs.length <= 1 && !archiveView : !archiveView && crumbs.length <= 1} onClick={goUp} title="상위 폴더" type="button"><ArrowUp /></button>
        <button aria-label="새로 고침" onClick={() => void refresh()} title="새로 고침" type="button"><RefreshCw /></button>
      </div>
      <div className={"win-address " + (addressEditing ? "is-editing" : "")} onClick={(event) => { if ((event.target as HTMLElement).closest("button,input")) return; setAddressValue(addressCrumbs.map((crumb) => crumb.name).join(" > ")); setAddressEditing(true); }}>
        <HardDrive aria-hidden="true" className="win-address-drive" />
        {addressEditing ? <input autoFocus aria-label="주소 입력" onFocus={(event) => event.currentTarget.select()} onChange={(event) => setAddressValue(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void commitAddress(); if (event.key === "Escape") setAddressEditing(false); }} onBlur={() => setAddressEditing(false)} value={addressValue} /> :
          <div className="win-breadcrumbs">
            {addressCrumbs.map((crumb, index) => <span className="win-crumb" key={(crumb.id ?? "root") + "-" + index}>
              {index ? <button aria-label={(addressCrumbs[index - 1]?.name ?? "폴더") + " 하위 폴더"} className="win-crumb-separator-button" onClick={() => { if (!archiveView && !isTrash) void showChildFolders(index - 1); }} type="button"><ChevronRight aria-hidden="true" className="win-crumb-separator" /></button> : null}
              <button className="win-crumb-name" onClick={() => chooseAddressCrumb(index)} onDragOver={(event) => !isTrash && !archiveView && dropOver(event, crumb.id)} onDrop={(event) => !isTrash && !archiveView && void dropOnFolder(event, crumb.id)} type="button">{crumb.name}</button>
              {!isTrash && !archiveView ? <button aria-label={crumb.name + " 하위 폴더"} className="win-crumb-menu-button" onClick={() => void showChildFolders(index)} type="button"><ChevronDown /></button> : null}
              {!isTrash && !archiveView && crumbMenu === index ? <div className="win-crumb-menu">{crumbChildren.length ? crumbChildren.map((folder) => <button key={folder.id} onClick={() => { setCrumbMenu(null); void navigate(folder); }} type="button"><ExplorerFolderIcon />{folder.name}</button>) : <span>하위 폴더가 없습니다.</span>}</div> : null}
            </span>)}
          </div>}
      </div>
      <label className={"win-search " + (query ? "has-query" : "")}><Search aria-hidden="true" /><input aria-label={current.name + " 검색"} onChange={(event) => guardUnsavedEdit(() => setQuery(event.target.value))} placeholder={current.name + " 검색"} ref={searchInput} value={query} />{query ? <button aria-label="검색 지우기" onClick={() => guardUnsavedEdit(() => setQuery(""))} type="button"><X /></button> : null}</label>
    </header>

    <nav aria-label="파일 작업" className="win-toolbar">
      {archiveView ? null : isTrash ? <>
        <button className="win-toolbar-trash-action win-trash-empty" disabled={!trashHasItems} onClick={() => void emptyTrash()} type="button"><Trash2 /><span>휴지통 비우기</span></button>
        <button className="win-toolbar-trash-action" disabled={!selected.length} onClick={() => void restoreItems(selectedRefs)} type="button"><ArrowUp /><span>선택 항목 복원</span></button>
        <button className="win-toolbar-trash-action" disabled={!selected.length} onClick={() => void permanentlyDeleteItems(selectedRefs)} type="button"><Trash2 /><span>영구 삭제</span></button>
      </> : <>
      <div className="win-new-menu-anchor"><button className="win-toolbar-new" onClick={() => setNewMenu((open) => !open)} type="button"><Plus /><span>새로 만들기</span><ChevronDown className="win-small-chevron" /></button>
        {newMenu ? <div className="win-menu win-dropdown"><button onClick={() => beginNewItem("folder")} type="button"><ExplorerFolderIcon />폴더</button><button onClick={() => beginNewItem("file")} type="button"><FileText />텍스트 파일</button><button onClick={() => beginNewItem("file", "새 Markdown 문서.md")} type="button"><FileText />Markdown 파일</button><button onClick={() => { setNewMenu(false); fileInput.current?.click(); }} type="button"><Upload />파일 업로드</button><button onClick={() => void chooseFolderUpload()} type="button"><FolderPlus />폴더 업로드</button></div> : null}
      </div>
      <span className="win-toolbar-divider" />
      <button aria-label="잘라내기" disabled={!selected.length} onClick={() => copyItems("cut", selectedRefs)} title="잘라내기" type="button"><Scissors /></button>
      <button aria-label="복사" disabled={!selected.length} onClick={() => copyItems("copy", selectedRefs)} title="복사" type="button"><Copy /></button>
      <button aria-label="붙여넣기" disabled={!clipboard?.items.length && !clipboardReadSupported} onClick={() => void pasteClipboard()} title={clipboard?.items.length ? "붙여넣기" : "붙여넣기 (다른 앱에서 복사한 이미지·텍스트 업로드)"} type="button"><Clipboard /></button>
      <button aria-label="이름 바꾸기" disabled={!selectedSingle} onClick={() => selectedSingle && beginRename(selectedSingle)} title="이름 바꾸기" type="button"><Pencil /></button>
      <button aria-label="삭제" disabled={!selected.length} onClick={() => void deleteItems(selectedRefs)} title="삭제" type="button"><Trash2 /></button>
      {shareSupported ? <button aria-label="공유" disabled={!selectedRefs.some((item) => item.type === "file")} onClick={() => void shareItems(selectedRefs)} title="공유 (다른 앱으로 보내기)" type="button"><Share2 /></button> : null}
      <span className="win-toolbar-divider" />
      <div className="win-compress-anchor"><button aria-label="압축" disabled={!selected.length} onClick={() => setCompressMenu((open) => !open)} title="선택 항목 압축" type="button"><Archive /><ChevronDown className="win-small-chevron" /></button>
        {compressMenu ? <div className="win-menu win-dropdown win-compress-menu"><p>압축 형식</p>
          <button onClick={() => void compressItems(selectedRefs, "zip")} type="button"><Archive />ZIP으로 압축</button>
          <button onClick={() => void compressItems(selectedRefs, "7z")} type="button"><Archive />7z으로 압축</button>
          <button onClick={() => void compressItems(selectedRefs, "tar")} type="button"><Archive />TAR로 압축</button>
        </div> : null}
      </div>
      <span className="win-toolbar-divider" />
      <div className="win-sort-anchor"><button className="win-sort-button" onClick={() => setSortMenu((open) => !open)} type="button"><span className="win-sort-glyph"><ArrowUp /><ArrowDown /></span><span>정렬</span><ChevronDown className="win-small-chevron" /></button>
        {sortMenu ? <div className="win-menu win-dropdown win-sort-menu"><p>정렬 기준</p>
          {([["name", "이름"], ["modified", "수정한 날짜"], ["type", "유형"], ["size", "크기"]] as Array<[SortBy, string]>).map(([value, label]) => <button key={value} onClick={() => { setSortBy(value); setSortMenu(false); }} type="button">{sortBy === value ? <Check /> : <span className="win-menu-spacer" />}{label}</button>)}
          <hr /><button onClick={() => { setDescending(false); setSortMenu(false); }} type="button">{!descending ? <Check /> : <span className="win-menu-spacer" />}오름차순</button><button onClick={() => { setDescending(true); setSortMenu(false); }} type="button">{descending ? <Check /> : <span className="win-menu-spacer" />}내림차순</button>
        </div> : null}
      </div>
      </>}
      <span className="win-toolbar-spacer" /><span className="win-toolbar-location">{archiveView ? archiveView.file.name + " 내부 항목" : current.name}</span>
    </nav>

    <aside className="win-sidebar">
      <div className="win-sidebar-heading">{isTrash ? "삭제된 항목" : "고정됨"}</div>
      <div className="win-pinned-list">
        {showSidebarItems ? isTrash ? <>
          {trashSidebarFolders.map((folder) => {
            const key = "folder:" + folder.id;
            const isCurrent = trashCrumbs[1]?.id === folder.id;
            return <button aria-current={isCurrent ? "location" : undefined} aria-pressed={selected.includes(key)} className={"win-sidebar-item " + (isCurrent ? "is-current " : "") + (selected.includes(key) ? "is-multi-selected" : "")} key={folder.id} onClick={(event) => handleSidebarFolderClick(folder, event)} onContextMenu={(event) => showItemContext(event, { id: folder.id, type: "folder", trashRootId: folder.trash_root_id, trashRootType: folder.trash_root_type })} type="button"><ExplorerFolderIcon /><span title={folder.name}>{folder.name}</span></button>;
          })}
        </> : <>
          {pinned.map((folder) => {
            const key = "folder:" + folder.id;
            const isCurrent = crumbs.some((crumb) => crumb.id === folder.id);
            if (editName?.key === key && editName.surface === "sidebar") {
              return <div className="win-sidebar-item is-name-editing" key={folder.id}><ExplorerFolderIcon />{renderNameEditor(key, "folder", "폴더 이름", folder.name, "sidebar")}</div>;
            }
            return <button aria-current={isCurrent ? "location" : undefined} aria-pressed={selected.includes(key)} className={"win-sidebar-item " + (isCurrent ? "is-current " : "") + (selected.includes(key) ? "is-multi-selected " : "") + (dropFolderId === folder.id ? "is-drop-target" : "")} draggable key={folder.id} onClick={(event) => handleSidebarFolderClick(folder, event)} onContextMenu={(event) => { event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY, pinned: folder }); }} onDragStart={(event) => itemDragStart(event, { id: folder.id, type: "folder" })} onDragEnd={() => { setDraggingItems([]); setDropFolderId(null); }} onDragOver={(event) => dropOver(event, folder.id)} onDrop={(event) => void dropOnFolder(event, folder.id)} type="button"><ExplorerFolderIcon /><span title={folder.name}>{folder.name}</span><Pin aria-hidden="true" className="win-pin" /></button>;
          })}
        </> : null}
      </div>
      <div className="win-sidebar-footer">
        <button className="win-sidebar-item win-trash-sidebar" onClick={() => { setSidebarOpen(false); if (isTrash) { sidebarSelectionAnchor.current = null; setIsTrash(false); setSelected([]); setQuery(""); } else showTrash(); }} type="button">{isTrash ? <HardDrive /> : <TrashIcon filled={trashHasItems} />}<span>{isTrash ? "내 클라우드" : "휴지통"}</span></button>
        <div aria-hidden="true" className="win-sidebar-divider" />
        <div className="win-sidebar-bottom"><div><span>저장 공간</span><strong>사용 중 {usedGb} GB / 전체 {quotaGb} GB</strong></div><div aria-label={"저장 공간 " + usedGb + " GB / " + quotaGb + " GB"} className="win-storage-meter"><span style={{ width: (storage.quotaBytes ? Math.min(100, storage.usedBytes / storage.quotaBytes * 100) : 0) + "%" }} /></div></div>
        <button className="win-theme-toggle" onClick={() => setTheme((value) => value === "dark" ? "light" : "dark")} type="button">{theme === "dark" ? <Sun /> : <Moon />}{theme === "dark" ? "라이트 모드" : "다크 모드"}</button>
        <button className="win-signout" onClick={() => void signOut()} type="button"><LogOut />로그아웃 · {user.username}</button>
      </div>
    </aside>
    {sidebarOpen ? <button aria-label="사이드바 닫기" className="win-sidebar-backdrop" onClick={() => setSidebarOpen(false)} type="button" /> : null}

    <section className={"win-file-area " + hiddenColumnClasses} onContextMenu={showBackgroundContext} ref={fileAreaRef} style={{ "--win-file-grid": fileGrid } as CSSProperties} onDragOver={(event) => !archiveView && dropOver(event, current.id)} onDrop={(event) => !archiveView && void dropOnFolder(event, current.id)}>
      {archiveView ? <>
        <div className="win-table-head" role="row"><div className="win-name-head">이름</div><div className="win-name-head win-col-modified">수정한 날짜</div><div className="win-name-head win-col-type">유형</div><div className="win-name-head win-col-size">크기</div></div>
        <div className="win-items">
          {archiveView.entries.map((entry) => {
            const file: CloudFile = { ...archiveView.file, name: entry.name, mime_type: "application/octet-stream", size_bytes: entry.size };
            return <div aria-selected={archiveSelected?.path === entry.path} className={"win-row " + (archiveSelected?.path === entry.path ? "is-selected" : "")} key={entry.path} onClick={() => { setArchiveSelected(entry); if (entry.type === "file") void loadArchivePreview(entry); else setPreview({ status: "idle" }); }} onDoubleClick={() => openArchiveEntry(entry)} role="row" tabIndex={0}>
              <div className="win-cell win-cell-name">{entry.type === "folder" ? <ExplorerFolderIcon /> : <span className={"win-file-icon win-file-" + getPreviewKind(file.mime_type, file.name)}><FileKindIcon file={file} /></span>}<span title={entry.name}>{entry.name}</span></div>
              <span className="win-cell win-cell-modified" /><span className="win-cell win-cell-type">{entry.type === "folder" ? "파일 폴더" : fileType(file)}</span><span className="win-cell win-cell-size">{entry.type === "folder" ? "" : formatFileSize(entry.size)}</span>
            </div>;
          })}
          {!archiveView.entries.length ? <div className="win-empty">압축 파일이 비어 있습니다.</div> : null}
        </div>
      </> : <>
      {view === "details" ? <div className="win-table-head" role="row">
        <button className="win-name-head" onClick={() => { setSortBy("name"); setDescending((value) => sortBy === "name" ? !value : false); }} type="button">이름{sortBy === "name" ? <span>{descending ? " ↓" : " ↑"}</span> : null}</button>
        {(["modified", "type", "size"] as const).map((column) => <div className={"win-col-head win-col-" + column} key={column}><button onClick={() => { setSortBy(column); setDescending((value) => sortBy === column ? !value : false); }} type="button">{isTrash ? (column === "modified" ? "원래 위치" : column === "type" ? "삭제한 날짜" : "크기") : (column === "modified" ? "수정한 날짜" : column === "type" ? "유형" : "크기")}{!isTrash && sortBy === column ? <span>{descending ? " ↓" : " ↑"}</span> : null}</button>{!isTrash ? <button aria-label={(column === "modified" ? "수정한 날짜" : column === "type" ? "유형" : "크기") + " 열 너비 조절"} className="win-column-resizer" onPointerDown={(event) => resizeColumn(column, event)} type="button" /> : null}</div>)}
      </div> : null}
      <div className={"win-items " + (view === "icons" ? "is-icons " : "") + (virtualized ? "is-virtualized" : "")} onClick={(event) => { if (event.target === event.currentTarget) guardUnsavedEdit(() => setSelected([])); }} onPointerDown={(event) => { if (event.target === event.currentTarget && event.button === 0 && event.pointerType === "mouse") { event.preventDefault(); setSelectionBox({ startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY }); } }} onDragOver={(event) => dropOver(event, current.id)} onDrop={(event) => void dropOnFolder(event, current.id)} onScroll={(event) => setItemsViewport({ height: event.currentTarget.clientHeight, scrollTop: event.currentTarget.scrollTop, width: event.currentTarget.clientWidth })} ref={itemsViewportRef} style={virtualized ? { height: Math.ceil(totalItems / virtualColumns) * virtualRowHeight, flex: "0 0 auto" } : undefined}>
        {selectionBox ? <div aria-hidden="true" className="win-selection-rectangle" style={{ left: Math.min(selectionBox.startX, selectionBox.x), top: Math.min(selectionBox.startY, selectionBox.y), width: Math.abs(selectionBox.x - selectionBox.startX), height: Math.abs(selectionBox.y - selectionBox.startY) }} /> : null}
        {newItemDraft ? <div className={"win-row win-new-item-row is-name-editing " + (view === "icons" ? "win-tile" : "")}><div className="win-cell win-cell-name is-name-editing">{newItemDraft === "folder" ? <ExplorerFolderIcon /> : <span className="win-file-icon win-file-text"><FileText aria-hidden="true" /></span>}{renderNameEditor("new-item", newItemDraft, newItemDraft === "folder" ? "새 폴더 이름" : "새 텍스트 파일 이름", newItemDraft === "folder" ? "새 폴더" : "새 텍스트 문서.txt", undefined, true)}</div><span className="win-cell win-cell-modified" /><span className="win-cell win-cell-type" /><span className="win-cell win-cell-size" /></div> : null}
        {renderFolders.map((folder, localIndex) => { const index = visibleStart + localIndex; const key = "folder:" + folder.id; const editing = editName?.key === key && editName.surface !== "sidebar"; return <div aria-selected={selected.includes(key)} className={"win-row " + (view === "icons" ? "win-tile " : "") + (selected.includes(key) ? "is-selected " : "") + (dropFolderId === folder.id ? "is-drop-target " : "") + (editing ? "is-name-editing" : "")} data-item-key={key} draggable={!isTrash} onClick={(event) => itemClick(event, { id: folder.id, type: "folder" })} onContextMenu={(event) => showItemContext(event, { id: folder.id, type: "folder" })} onPointerCancel={cancelLongPress} onPointerDown={(event) => itemPointerDown(event, { id: folder.id, type: "folder" })} onPointerMove={itemPointerMove} onPointerUp={cancelLongPress} onDoubleClick={() => openNode({ id: folder.id, type: "folder" })} onDragStart={(event) => itemDragStart(event, { id: folder.id, type: "folder" })} onDragEnd={() => { setDraggingItems([]); setDropFolderId(null); }} onDragOver={(event) => dropOver(event, folder.id)} onDrop={(event) => void dropOnFolder(event, folder.id)} key={folder.id} role="row" style={virtualStyle(index)} tabIndex={0}>
          <div className={"win-cell win-cell-name " + (editing ? "is-name-editing" : "")}><ExplorerFolderIcon />{editing ? renderNameEditor(key, "folder", "폴더 이름", folder.name) : <span title={folder.name}>{folder.name}</span>}</div>
          <span className="win-cell win-cell-modified">{isTrash ? (folder.original_path ?? "내 클라우드") : dateLabel(folder.updated_at)}</span><span className="win-cell win-cell-type">{isTrash ? dateLabel(folder.deleted_at ?? folder.updated_at) : "파일 폴더"}</span><span className="win-cell win-cell-size" />
        </div>; })}
        {renderFiles.map((file, localIndex) => { const index = visibleFolders.length + firstFileIndex + localIndex; const key = "file:" + file.id; const editing = editName?.key === key; return <div aria-selected={selected.includes(key)} className={"win-row " + (view === "icons" ? "win-tile " : "") + (selected.includes(key) ? "is-selected " : "") + (editing ? "is-name-editing" : "")} data-item-key={key} draggable={!isTrash} onClick={(event) => itemClick(event, { id: file.id, type: "file" })} onContextMenu={(event) => showItemContext(event, { id: file.id, type: "file" })} onPointerCancel={cancelLongPress} onPointerDown={(event) => itemPointerDown(event, { id: file.id, type: "file" })} onPointerMove={itemPointerMove} onPointerUp={cancelLongPress} onDoubleClick={() => openNode({ id: file.id, type: "file" })} onDragStart={(event) => itemDragStart(event, { id: file.id, type: "file" })} onDragEnd={() => { setDraggingItems([]); setDropFolderId(null); }} key={file.id} role="row" style={virtualStyle(index)} tabIndex={0}>
          <div className={"win-cell win-cell-name " + (editing ? "is-name-editing" : "")}>{view === "icons" && getPreviewKind(file.mime_type, file.name) === "image" ? <img alt="" className="win-icon-thumbnail" loading="lazy" src={"/api/files/" + file.id + "/content"} /> : <span className={"win-file-icon win-file-" + getPreviewKind(file.mime_type, file.name)}><FileKindIcon file={file} /></span>}{editing ? renderNameEditor(key, "file", "파일 이름", file.name) : <span title={file.name}>{file.name}</span>}</div>
          <span className="win-cell win-cell-modified">{isTrash ? (file.original_path ?? "내 클라우드") : dateLabel(file.updated_at)}</span><span className="win-cell win-cell-type">{isTrash ? dateLabel(file.deleted_at ?? file.updated_at) : fileType(file)}</span><span className="win-cell win-cell-size">{formatFileSize(Number(file.size_bytes))}</span>
        </div>; })}
        {totalItems === 0 && !newItemDraft && (isTrash ? trashCrumbs.length > 1 : current.id !== null) ? <div className="win-empty">이 폴더는 비어 있습니다.</div> : null}
      </div>
      </>}
    </section>

    <aside className="win-preview-panel">
      <button aria-label="미리보기 패널 너비 조절" className="win-preview-resizer" onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resizeState.current = { target: "preview", x: event.clientX, width: previewWidth }; document.body.classList.add("win-is-resizing"); }} type="button" />
      {selectedTxtFile ? <div className="win-text-edit-toolbar">
        <span>{editingSelectedFile && textEdit?.draft !== textEdit?.original ? "수정됨" : isTrash ? "휴지통 파일은 읽기 전용입니다." : Number(selectedFile?.size_bytes) >= PREVIEW_LIMIT ? "20 MB 이상 파일은 읽기 전용입니다." : ""}</span>
        {editingSelectedFile ? <><button className="win-edit-save-button" onClick={() => void saveTextEdit()} type="button"><Save aria-hidden="true" />저장</button><button onClick={cancelTextEdit} type="button">취소</button></> : <button disabled={!canEditSelectedFile} onClick={beginTextEdit} type="button">편집</button>}
        <button aria-label="전체화면으로 편집" className="win-mobile-only win-fullscreen-button" disabled={!canEditSelectedFile && !editingSelectedFile} onClick={openTextFullscreen} title="전체화면으로 편집" type="button"><Maximize2 aria-hidden="true" />전체화면</button>
        <button aria-label="미리보기 닫기" className="win-mobile-only win-preview-close" onClick={closeMobilePreview} title="미리보기 닫기" type="button"><X /></button>
      </div> : selectedWebEditorEngine && !archiveView ? <div className="win-text-edit-toolbar">
        <span>{isTrash ? "휴지통 파일은 읽기 전용입니다." : Number(selectedFile?.size_bytes) >= WEB_EDITOR_MAX_BYTES ? "50 MB 이상 파일은 읽기 전용입니다." : selectedWebEditorEngine === "hwp" ? "한글(HWP/HWPX) 웹 편집기 지원" : "오피스 웹 편집기 지원"}</span>
        <button className="win-edit-primary-button" disabled={!canOpenWebEditor} onClick={() => selectedFile && openDocumentEditor(selectedFile)} type="button">웹에서 편집</button>
        <button aria-label="미리보기 닫기" className="win-mobile-only win-preview-close" onClick={closeMobilePreview} title="미리보기 닫기" type="button"><X /></button>
      </div> : hasPreviewSubject ? <div className="win-text-edit-toolbar win-mobile-only win-preview-mobile-bar">
        <span>{archiveView ? archiveSelected?.name : selectedFile?.name}</span>
        <button aria-label="미리보기 닫기" className="win-mobile-only win-preview-close" onClick={closeMobilePreview} title="미리보기 닫기" type="button"><X /></button>
      </div> : null}
      <div className="win-preview-top" onPointerDown={(event) => { if (event.ctrlKey) { event.preventDefault(); previewDragY.current = event.clientY; event.currentTarget.setPointerCapture(event.pointerId); } }} onPointerMove={(event) => { if (previewDragY.current !== null) { const delta = previewDragY.current - event.clientY; previewDragY.current = event.clientY; setPreviewZoom((value) => Math.max(0.5, Math.min(3, value + delta * 0.01))); } }} onPointerUp={() => { previewDragY.current = null; }}>
        <div className="win-preview-zoom" style={{ zoom: previewZoom }}>
        {archiveView ? archiveSelected?.type === "file" ? <PreviewContent preview={preview} theme={theme} /> : archiveSelected ? <div className="win-folder-summary"><ExplorerFolderIcon className="is-large" /><strong>{archiveSelected.name}</strong><span>{archiveSelected.type === "folder" ? "폴더" : formatFileSize(archiveSelected.size)}</span></div> : <div className="win-folder-summary"><Archive className="win-archive-summary-icon" /><strong>{archiveView.file.name}</strong><span>{archiveView.entries.length}개 항목</span></div>
          : selected.length > 1 ? <div className="win-selection-summary"><div className="win-summary-icon"><FileText /></div><strong>{selected.length}개 항목 선택됨</strong><span>{formatFileSize(selectedBytes)}</span></div>
          : selectedFolder ? <div className="win-folder-summary"><ExplorerFolderIcon className="is-large" /><strong>{selectedFolder.name}</strong><span>{folderChildCount ?? 0}개 항목</span></div>
            : selectedFile && getPreviewKind(selectedFile.mime_type, selectedFile.name) === "archive" ? <div className="win-preview-placeholder"><Archive /></div>
              : selectedFile ? editingSelectedFile && textEdit ? <EditableText value={textEdit.draft} onChange={(draft) => setTextEdit((old) => old ? { ...old, draft } : old)} /> : <PreviewContent onOpenEditor={canOpenWebEditor ? () => openDocumentEditor(selectedFile) : undefined} preview={preview} theme={theme} />
              : <div className="win-folder-summary"><ExplorerFolderIcon className="is-large" /><strong>{current.name}</strong><span>{totalItems}개 항목</span></div>}
        </div>
      </div>
    </aside>

    <footer className="win-statusbar"><span>{selectedLabel}</span>{uploadProgress ? <div aria-label="업로드 진행률" className="win-upload-progress" role="progressbar" aria-valuemax={100} aria-valuemin={0} aria-valuenow={uploadProgress.percent}>
      <span>{uploadProgress.total > 1 ? `${uploadProgress.current}/${uploadProgress.total} 업로드 중 · ` : ""}{uploadProgress.fileName}</span><strong>{uploadProgress.percent}%</strong><i><b style={{ width: uploadProgress.percent + "%" }} /></i>
    </div> : null}<div className="win-view-switch">
      <button aria-label="자세히 보기" aria-pressed={view === "details"} className={view === "details" ? "is-active" : ""} onClick={() => setView("details")} title="자세히" type="button"><List /></button>
      <button aria-label="큰 아이콘" aria-pressed={view === "icons"} className={view === "icons" ? "is-active" : ""} onClick={() => setView("icons")} title="큰 아이콘" type="button"><Grid2X2 /></button>
    </div></footer>

    {movePrompt ? <div className="win-dialog-backdrop" onClick={() => setMovePrompt(null)}><section aria-labelledby="win-move-conflict-title" aria-modal="true" className="win-dialog" onClick={(event) => event.stopPropagation()} role="dialog">
      <h2 id="win-move-conflict-title">같은 이름의 항목이 있습니다</h2><p>기존 항목을 덮어쓰거나, 새 이름으로 이동할 수 있습니다. 덮어쓴 항목은 휴지통으로 이동합니다.</p>
      <div className="win-conflict-list">{movePrompt.collisions.map((collision) => <div key={keyOf(collision.source)}><span>{collision.sourceName}</span><span>→</span><span>{collision.targetName}</span></div>)}</div>
      <div className="win-dialog-actions"><button onClick={() => setMovePrompt(null)} type="button">취소</button><button onClick={() => void executeMove(movePrompt.items, movePrompt.targetId, movePrompt.collisions, false)} type="button">이름 변경</button><button className="is-primary" onClick={() => void executeMove(movePrompt.items, movePrompt.targetId, movePrompt.collisions, true)} type="button">덮어쓰기</button></div>
    </section></div> : null}
    {uploadPrompt ? <div className="win-dialog-backdrop" onClick={() => setUploadPrompt(null)}><section aria-labelledby="win-upload-conflict-title" aria-modal="true" className="win-dialog" onClick={(event) => event.stopPropagation()} role="dialog">
      <h2 id="win-upload-conflict-title">같은 이름의 항목이 있습니다</h2><p>기존 항목을 덮어쓰거나 업로드 항목의 이름을 바꿀 수 있습니다.</p>
      <div className="win-conflict-list">{uploadPrompt.collisions.map((collision) => <div key={collision.path.join("/") + keyOf(collision.existing)}><span>{collision.path.join("/")}</span><span>→</span><span>{collision.name}</span></div>)}</div>
      <div className="win-dialog-actions"><button onClick={() => setUploadPrompt(null)} type="button">취소</button><button onClick={() => void finishUpload(uploadPrompt.plan, "rename", uploadPrompt.collisions)} type="button">이름 변경</button><button className="is-primary" onClick={() => void finishUpload(uploadPrompt.plan, "overwrite", uploadPrompt.collisions)} type="button">덮어쓰기</button></div>
    </section></div> : null}
    {dirtyEditPrompt ? <div className="win-dialog-backdrop"><section aria-labelledby="win-unsaved-title" aria-modal="true" className="win-dialog" role="dialog">
      <h2 id="win-unsaved-title">저장하지 않은 변경 사항</h2><p>파일을 저장하거나, 변경 사항을 버린 뒤 이동할 수 있습니다.</p>
      <div className="win-dialog-actions"><button onClick={() => void resolveUnsavedEdit("cancel")} type="button">취소</button><button onClick={() => void resolveUnsavedEdit("discard")} type="button">버리기</button><button className="is-primary" onClick={() => void resolveUnsavedEdit("save")} type="button">저장</button></div>
    </section></div> : null}
    {contextMenu ? <div className="win-context-backdrop" onClick={() => { if (consumeLongPress()) return; setContextMenu(null); }} onContextMenu={(event) => { event.preventDefault(); setContextMenu(null); }}><div className={"win-menu win-context-menu " + (!contextMenu.item && !contextMenu.pinned ? "is-background" : "")} onClick={(event) => event.stopPropagation()} style={{ left: Math.min(contextMenu.x, window.innerWidth - 235), top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - (!contextMenu.item && !contextMenu.pinned ? 140 : 360))) }}>
      {contextMenu.pinned ? <>
        <button onClick={() => { setContextMenu(null); void navigate(contextMenu.pinned!); }} type="button"><ExplorerFolderIcon />열기</button>
        <button onClick={() => { setContextMenu(null); void renamePinned(contextMenu.pinned!); }} type="button"><Pencil />이름 바꾸기</button>
        <button onClick={() => void togglePin(contextMenu.pinned!, false)} type="button"><PinOff />고정 해제</button>
        <button className="is-danger" onClick={() => { setContextMenu(null); void deleteItems([{ id: contextMenu.pinned!.id, type: "folder" }]); }} type="button"><Trash2 />삭제</button>
      </> : contextMenu.item && isTrash ? <>
        <button onClick={() => { const item = contextMenu.item!; setContextMenu(null); void restoreItems([item]); }} type="button"><ArrowUp />복원</button>
        <button className="is-danger" onClick={() => { const item = contextMenu.item!; setContextMenu(null); void permanentlyDeleteItems([item]); }} type="button"><Trash2 />영구 삭제</button>
      </> : contextMenu.item ? <>
        <button onClick={() => { setContextMenu(null); openNode(contextMenu.item!); }} type="button"><ArrowRight />열기</button>
        {contextMenuWebEditable && contextMenuFile ? <button onClick={() => { setContextMenu(null); openDocumentEditor(contextMenuFile); }} type="button"><FileText />웹에서 편집</button> : null}
        <button onClick={() => { const item = contextMenu.item!; const surface = contextMenu.surface; setContextMenu(null); beginRename(item, surface); }} type="button"><Pencil />이름 바꾸기</button>
        <button onClick={() => { copyItems("cut", selected.includes(keyOf(contextMenu.item!)) ? selectedRefs : [contextMenu.item!]); setContextMenu(null); }} type="button"><Scissors />잘라내기</button>
        <button onClick={() => { copyItems("copy", selected.includes(keyOf(contextMenu.item!)) ? selectedRefs : [contextMenu.item!]); setContextMenu(null); }} type="button"><Copy />복사</button>
        {shareSupported && contextMenu.item.type === "file" ? <button onClick={() => { const items = selected.includes(keyOf(contextMenu.item!)) ? selectedRefs : [contextMenu.item!]; setContextMenu(null); void shareItems(items); }} type="button"><Share2 />공유</button> : null}
        {([["zip", "ZIP"], ["7z", "7z"], ["tar", "TAR"]] as const).map(([format, label]) => <button key={format} onClick={() => void compressItems(selected.includes(keyOf(contextMenu.item!)) ? selectedRefs : [contextMenu.item!], format)} type="button"><Archive />{label}으로 압축</button>)}
        <button onClick={() => { setContextMenu(null); void (selectedRefs.length > 1 ? downloadSelection() : download(contextMenu.item!)); }} type="button"><ArrowDown />{selectedRefs.length > 1 ? "선택 항목 다운로드" : "다운로드"}</button>
        {contextMenu.item.type === "folder" ? <button onClick={() => { const folder = listing.folders.find((entry) => entry.id === contextMenu.item?.id); if (folder) void togglePin(folder, !folder.is_pinned); else setContextMenu(null); }} type="button">{contextMenu.item && listing.folders.find((entry) => entry.id === contextMenu.item?.id)?.is_pinned ? <PinOff /> : <Pin />}{contextMenu.item && listing.folders.find((entry) => entry.id === contextMenu.item?.id)?.is_pinned ? "고정 해제" : "사이드바에 고정"}</button> : null}
        <button className="is-danger" onClick={() => { setContextMenu(null); void deleteItems([contextMenu.item!]); }} type="button"><Trash2 />휴지통으로 이동</button>
      </> : <>
        <div className="win-context-submenu-anchor" onPointerEnter={(event) => { if (event.pointerType === "mouse") setContextNewMenu(true); }} onPointerLeave={(event) => { if (event.pointerType === "mouse") setContextNewMenu(false); }}>
          <button aria-expanded={contextNewMenu} aria-haspopup="menu" className={contextNewMenu ? "is-open" : ""} onClick={() => setContextNewMenu((open) => !open)} type="button"><Plus />새로 만들기<ChevronRight className="win-submenu-chevron" /></button>
          {contextNewMenu ? <div className={"win-menu win-context-submenu " + (contextMenu.x > window.innerWidth - 450 ? "is-left" : "")} role="menu">
            <button onClick={() => beginNewItem("folder")} role="menuitem" type="button"><ExplorerFolderIcon />폴더</button>
            <button onClick={() => beginNewItem("file")} role="menuitem" type="button"><FileText />텍스트 문서</button>
            <button onClick={() => beginNewItem("file", "새 Markdown 문서.md")} role="menuitem" type="button"><FileText />Markdown 문서</button>
            <hr />
            <button onClick={() => { setContextMenu(null); fileInput.current?.click(); }} role="menuitem" type="button"><Upload />파일 업로드</button>
            <button onClick={() => { setContextMenu(null); void chooseFolderUpload(); }} role="menuitem" type="button"><FolderPlus />폴더 업로드</button>
          </div> : null}
        </div>
        <hr />
        <button disabled={!clipboard?.items.length && !clipboardReadSupported} onClick={() => { setContextMenu(null); void pasteClipboard(); }} type="button"><Clipboard />{clipboard?.items.length ? "붙여넣기" : "클립보드에서 붙여넣기"}</button>
        <button onClick={() => { setContextMenu(null); void refresh(); }} type="button"><RefreshCw />새로 고침</button>
      </>}
    </div></div> : null}
    <div aria-hidden="true" className={"win-drag-hint " + (dropHint ? "is-visible" : "")} ref={dragHintRef}>{dropHint}</div>
    <div aria-hidden="true" className="win-drag-ghost" ref={dragGhostRef}><span className="win-drag-ghost-icon" /><span className="win-drag-ghost-count" /></div>
  </main>
  {textFullscreen && textEdit && selectedFile && textEdit.fileId === selectedFile.id ? <div aria-label={selectedFile.name + " 편집"} aria-modal="true" className="doc-editor-modal win-text-fullscreen" data-theme={theme} role="dialog">
    <header className="doc-editor-header">
      <div className="doc-editor-title-group">
        <span className="doc-editor-badge is-text"><FileText />{(selectedFile.name.split(".").pop() ?? "TXT").toUpperCase()}</span>
        <strong className="doc-editor-filename" title={selectedFile.name}>{selectedFile.name}</strong>
        {textEdit.draft !== textEdit.original ? <span className="doc-editor-pill is-dirty">수정됨</span> : null}
      </div>
      <div className="doc-editor-actions">
        <div aria-label="화면 모드" className="win-mode-toggle" role="group">
          <button aria-pressed={!textFullscreenView} className={!textFullscreenView ? "is-active" : ""} onClick={() => setTextFullscreenView(false)} title="편집" type="button"><Pencil aria-hidden="true" /><span>편집</span></button>
          <button aria-pressed={textFullscreenView} className={textFullscreenView ? "is-active" : ""} onClick={() => setTextFullscreenView(true)} title={isMarkdownFile(selectedFile.name) ? "보기 (Markdown 적용)" : "보기"} type="button"><Eye aria-hidden="true" /><span>보기</span></button>
        </div>
        <button aria-label="저장" className="doc-editor-btn is-primary" onClick={() => void saveTextEdit(true)} title="클라우드에 저장 (Ctrl+S)" type="button"><Save /><span>저장</span></button>
        <a aria-label="다운로드" className="doc-editor-btn" href={"/api/files/" + selectedFile.id + "/download"} title="저장된 파일 다운로드"><Download /><span>다운로드</span></a>
        <button aria-label="편집기 닫기" className="doc-editor-btn is-icon" onClick={closeTextFullscreen} title="닫기" type="button"><X /></button>
      </div>
    </header>
    <div className="doc-editor-body win-text-fullscreen-body">{textFullscreenView
      ? <div className="win-text-fullscreen-view">{isMarkdownFile(selectedFile.name) ? <MarkdownPreview text={textEdit.draft} /> : <pre className="win-text-fullscreen-plain">{textEdit.draft}</pre>}</div>
      : <EditableText onChange={(draft) => setTextEdit((old) => old ? { ...old, draft } : old)} value={textEdit.draft} />}</div>
  </div> : null}
  {documentEditorFile ? <DocumentEditorModal file={documentEditorFile} onClose={closeDocumentEditor} onFileSaved={handleDocumentEditorSaved} theme={theme} /> : null}</>;
}

function InlineNameEditor({ ariaLabel, dataKey, error, isSidebar = false, onBlur, onCancel, onChange, onConfirm, shaking, value }: {
  ariaLabel: string;
  dataKey: string;
  error: string;
  isSidebar?: boolean;
  onBlur: () => void;
  onCancel: () => void;
  onChange: (value: string) => void;
  onConfirm: () => void;
  shaking: boolean;
  value: string;
}) {
  // The hidden ::after copy of the value (data-value) sizes the box to the rendered text, so wide
  // (Korean) and narrow characters both fit exactly and the start of the name is never scrolled away.
  return <div className={"win-inline-editor " + (isSidebar ? "is-sidebar" : "")}>
    <span className="win-inline-sizer" data-value={value + " "}><input aria-invalid={Boolean(error)} aria-label={ariaLabel} className={"win-inline-input " + (error ? "has-error " : "") + (shaking ? "is-shaking" : "")} data-edit-key={dataKey} onBlur={onBlur} onChange={(event) => onChange(event.target.value)} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => {
      if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); onConfirm(); }
      if (event.key === "Escape") { event.preventDefault(); }
    }} onDoubleClick={(event) => event.stopPropagation()} size={1} value={value} /></span>
    {error ? <span className="win-inline-validation" role="alert">{error}</span> : null}
  </div>;
}

function EditableText({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [scrollTop, setScrollTop] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const lineCount = Math.max(1, value.split("\n").length);
  useEffect(() => { input.current?.focus(); }, []);
  return <div className="win-text-editor">
    <pre aria-hidden="true" className="win-text-editor-gutter" style={{ transform: "translateY(-" + scrollTop + "px)" }}>{Array.from({ length: lineCount }, (_, index) => index + 1).join("\n")}</pre>
    <textarea aria-label="텍스트 파일 내용" onChange={(event) => onChange(event.target.value)} onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)} ref={input} spellCheck={false} value={value} />
  </div>;
}

const MAX_HIGHLIGHT_CHARS = 512 * 1024;

function PreviewContent({ onOpenEditor, preview, theme }: { onOpenEditor?: () => void; preview: Preview; theme: "dark" | "light" }) {
  const [activeSheet, setActiveSheet] = useState(0);
  const plainTextLines = useMemo(() => preview.status === "ready" && preview.kind === "text" && !preview.file.name.toLowerCase().endsWith(".csv") && (preview.text?.length ?? 0) > MAX_HIGHLIGHT_CHARS
    ? (preview.text ?? "").split(/\r?\n/)
    : null, [preview]);
  const codeLines = useMemo(() => preview.status === "ready" && preview.kind === "text" && !preview.file.name.toLowerCase().endsWith(".csv") && (preview.text?.length ?? 0) <= MAX_HIGHLIGHT_CHARS
    ? hljs.highlightAuto(preview.text ?? "").value.split(/\r?\n/)
    : [], [preview]);
  useEffect(() => { setActiveSheet(0); }, [preview.status === "ready" ? preview.file.id : ""]);
  if (preview.status === "idle") return <div className="win-preview-placeholder"><FileText /></div>;
  if (preview.status === "loading") return <div className="win-preview-placeholder"><LoaderCircle className="win-spin" /></div>;
  if (preview.status === "error") return <div className="win-preview-placeholder"><FileKindIcon file={preview.file} /><span>{preview.message}</span></div>;
  if (preview.status === "blocked") return <div className="win-preview-large-notice"><FileKindIcon file={preview.file} /><strong>{onOpenEditor ? "20 MB 이상 파일은 미리보기가 생략됩니다" : "20 MB 이상 파일은 미리보기 및 편집이 제한됩니다"}</strong><span>{formatFileSize(Number(preview.file.size_bytes))}</span>{onOpenEditor ? <button onClick={onOpenEditor} type="button">웹 편집기에서 열기</button> : null}</div>;
  if (preview.kind === "archive") return <div className="win-preview-placeholder"><Archive /><span>압축 파일을 열면 내부 항목을 탐색할 수 있습니다.</span></div>;
  if (preview.kind === "image") return <img alt={preview.file.name} className="win-preview-image" src={preview.url} />;
  if (preview.kind === "pdf") return <iframe className="win-preview-frame" src={preview.url} title={preview.file.name} />;
  if (preview.kind === "audio") return <div className="win-preview-media"><FileAudio /><audio controls src={preview.url} /></div>;
  if (preview.kind === "video") return <video className="win-preview-media-video" controls src={preview.url} />;
  if (preview.kind === "text") {
    if (isMarkdownFile(preview.file.name)) return <MarkdownPreview text={preview.text ?? ""} />;
    if (preview.file.name.toLowerCase().endsWith(".csv")) {
      const rows = (preview.text ?? "").split(/\r?\n/).slice(0, 80).map((row) => row.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).slice(0, 12));
      return <div className="win-preview-table-scroll"><table className="win-preview-table"><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell.replace(/^"|"$/g, "")}</td>)}</tr>)}</tbody></table></div>;
    }
    if (plainTextLines) {
      return <pre className="win-preview-code"><code>{plainTextLines.map((line, index) => <span key={index}><i>{index + 1}</i><b>{line || " "}</b></span>)}</code></pre>;
    }
    return <pre className="win-preview-code"><code>{codeLines.map((line, index) => <span key={index}><i>{index + 1}</i><b dangerouslySetInnerHTML={{ __html: line || " " }} /></span>)}</code></pre>;
  }
  if (preview.kind === "office") return <OfficePreview name={preview.file.name} theme={theme} url={preview.url} />;
  if (preview.kind === "hwp") {
    return <div className="win-preview-large-notice">
      <FileKindIcon file={preview.file} />
      <strong>{preview.file.name}</strong>
      <span>{preview.kind === "hwp" ? "한글(HWP/HWPX) 문서를 브라우저에서 바로 열고 수정할 수 있습니다." : "오피스 문서를 브라우저에서 바로 열고 수정할 수 있습니다."}</span>
      {onOpenEditor ? <button onClick={onOpenEditor} type="button">웹 편집기에서 열기</button> : null}
    </div>;
  }
  if (preview.kind === "document" && preview.docxBuffer) return <DocxCanvas buffer={preview.docxBuffer} />;
  if (preview.kind === "spreadsheet" && preview.spreadsheet) {
    const sheet = preview.spreadsheet.sheets[Math.min(activeSheet, preview.spreadsheet.sheets.length - 1)];
    return <div className="win-spreadsheet-preview">
      <div aria-label="시트 선택" className="win-preview-sheet-tabs" role="tablist">{preview.spreadsheet.sheets.map((entry, index) => <button aria-selected={activeSheet === index} className={activeSheet === index ? "is-active" : ""} key={entry.name} onClick={() => setActiveSheet(index)} role="tab" type="button">{entry.name}</button>)}</div>
      <div className="win-preview-table-scroll"><table className="win-preview-table"><tbody>{sheet?.rows.slice(0, 100).map((row, rowIndex) => <tr key={rowIndex}>{row.slice(0, 24).map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody></table></div>
    </div>;
  }
  return <div className="win-preview-placeholder"><FileKindIcon file={preview.file} /><span>미리 볼 수 없습니다.</span></div>;
}

// Raw HTML in the file is dropped (skipHtml) and react-markdown's default urlTransform strips
// javascript:/data: style links, so user content cannot run script in the app origin.
function MarkdownPreview({ text }: { text: string }) {
  return <article className="win-markdown-preview">
    <Markdown components={{ a: ({ node: _node, ...props }) => <a {...props} rel="noopener noreferrer" target="_blank" /> }} remarkPlugins={[remarkGfm]} skipHtml>{text}</Markdown>
  </article>;
}

function DocxCanvas({ buffer }: { buffer: ArrayBuffer }) {
  const styleRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setFailed(false);
    void import("docx-preview").then(({ renderAsync }) => {
      if (!active || !contentRef.current || !styleRef.current) return;
      return renderAsync(new Blob([buffer]), contentRef.current, styleRef.current, { breakPages: true, className: "win-docx-page", renderHeaders: true, renderFooters: true });
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; if (contentRef.current) contentRef.current.replaceChildren(); if (styleRef.current) styleRef.current.replaceChildren(); };
  }, [buffer]);
  if (failed) return <div className="win-preview-placeholder"><FileText /><span>Word 문서를 렌더링하지 못했습니다.</span></div>;
  return <div className="win-docx-render"><div ref={styleRef} /><div ref={contentRef} /></div>;
}
