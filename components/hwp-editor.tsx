"use client";

import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { LoaderCircle } from "lucide-react";
import { createEditor, type RhwpEditor } from "@rhwp/editor";
import { getFileExtension, getMimeTypeForExtension } from "@/lib/file-utils";
import type { CloudFile } from "@/lib/types";
import type { DocumentEditorHandle } from "@/components/office-editor";

type HwpEditorProps = {
  editorRef?: Ref<DocumentEditorHandle>;
  file: CloudFile;
  onDirtyChange: (dirty: boolean) => void;
  onError: (message: string) => void;
  onSaved: (file: CloudFile, message: string, converted?: boolean) => void;
  onSavingChange: (saving: boolean) => void;
};

function toBlobBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function HwpEditor({
  editorRef,
  file,
  onDirtyChange,
  onError,
  onSaved,
  onSavingChange
}: HwpEditorProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<RhwpEditor | null>(null);
  const savingRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    const abortController = new AbortController();
    setLoading(true);
    setLoadError("");
    onDirtyChange(false);

    async function mount() {
      try {
        const [response, editor] = await Promise.all([
          fetch(`/api/files/${file.id}/content`, {
            cache: "no-store",
            credentials: "same-origin",
            signal: abortController.signal
          }),
          createEditor(container!, {
            height: "100%",
            studioUrl: process.env.NEXT_PUBLIC_RHWP_STUDIO_URL || undefined,
            width: "100%"
          })
        ]);

        if (cancelled) {
          editor.destroy();
          return;
        }

        if (response.status === 401) {
          window.dispatchEvent(new Event("cloud-session-expired"));
        }
        if (!response.ok) {
          editor.destroy();
          const payload = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(payload.error ?? "한글 문서를 불러오지 못했습니다.");
        }

        const buffer = await response.arrayBuffer();
        if (cancelled) {
          editor.destroy();
          return;
        }

        await editor.loadFile(buffer, file.name, {
          skipUnsavedGuard: true,
          suppressDialogs: true
        });

        if (cancelled) {
          editor.destroy();
          return;
        }

        instanceRef.current = editor;
        setLoading(false);
      } catch (error) {
        if (cancelled) return;
        const message =
          error instanceof Error
            ? error.message
            : "한글(HWP/HWPX) 웹 에디터를 초기화하지 못했습니다.";
        setLoadError(message);
        setLoading(false);
        onError(message);
      }
    }

    void mount();

    return () => {
      cancelled = true;
      abortController.abort();
      if (instanceRef.current) {
        instanceRef.current.destroy();
        instanceRef.current = null;
      }
      container.replaceChildren();
    };
  }, [file.id, file.name, onDirtyChange, onError]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const editor = instanceRef.current;
      if (!editor) return;
      void editor
        .getDocumentState()
        .then((state) => {
          onDirtyChange(Boolean(state.dirty));
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [onDirtyChange]);

  const saveInPlace = useCallback(async () => {
    const editor = instanceRef.current;
    if (!editor || savingRef.current) return false;
    savingRef.current = true;
    onSavingChange(true);

    try {
      const extension = getFileExtension(file.name);
      let bytes: Uint8Array;
      if (extension === "hwpx") {
        bytes = await editor.exportHwpx();
      } else if (extension === "hml") {
        bytes = await editor.exportHml();
      } else {
        bytes = await editor.exportHwp();
      }

      if (!bytes.byteLength) {
        throw new Error("내보낸 한글 문서 데이터가 비어 있습니다.");
      }

      const response = await fetch(`/api/files/${file.id}/content`, {
        body: new Blob([toBlobBuffer(bytes)], { type: getMimeTypeForExtension(extension) }),
        credentials: "same-origin",
        headers: {
          "Content-Type": getMimeTypeForExtension(extension)
        },
        method: "PUT"
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string; file?: CloudFile };
      if (response.status === 401) {
        window.dispatchEvent(new Event("cloud-session-expired"));
      }
      if (!response.ok || !payload.file) {
        throw new Error(payload.error ?? "한글 문서를 저장하지 못했습니다.");
      }

      await editor.notifySaved(file.name).catch(() => undefined);
      onDirtyChange(false);
      onSaved(payload.file, "저장했습니다.", false);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "한글 문서를 저장하지 못했습니다.";
      onError(message);
      return false;
    } finally {
      savingRef.current = false;
      onSavingChange(false);
    }
  }, [file.id, file.name, onDirtyChange, onError, onSaved, onSavingChange]);

  const saveAsHwpx = useCallback(async () => {
    const editor = instanceRef.current;
    if (!editor || savingRef.current) return false;
    savingRef.current = true;
    onSavingChange(true);

    try {
      const bytes = await editor.exportHwpx();
      if (!bytes.byteLength) {
        throw new Error("HWPX 변환 데이터가 비어 있습니다.");
      }
      const dotIndex = file.name.lastIndexOf(".");
      const baseName = dotIndex > 0 ? file.name.slice(0, dotIndex) : file.name;
      const targetName = `${baseName}.hwpx`;
      const formData = new FormData();
      formData.append("folderId", file.folder_id ?? "");
      formData.append(
        "file",
        new File([toBlobBuffer(bytes)], targetName, { type: getMimeTypeForExtension("hwpx") })
      );

      const response = await fetch("/api/files/upload", {
        body: formData,
        credentials: "same-origin",
        method: "POST"
      });
      const payload = (await response.json().catch(() => ({}))) as { error?: string; file?: CloudFile };
      if (response.status === 401) {
        window.dispatchEvent(new Event("cloud-session-expired"));
      }
      if (!response.ok || !payload.file) {
        throw new Error(payload.error ?? "HWPX 파일로 저장하지 못했습니다.");
      }

      await editor.notifySaved(payload.file.name).catch(() => undefined);
      onDirtyChange(false);
      onSaved(payload.file, `"${payload.file.name}" 파일로 복사 저장했습니다.`, true);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "HWPX 파일로 저장하지 못했습니다.";
      onError(message);
      return false;
    } finally {
      savingRef.current = false;
      onSavingChange(false);
    }
  }, [file.folder_id, file.name, onDirtyChange, onError, onSaved, onSavingChange]);

  useImperativeHandle(
    editorRef,
    () => ({
      save: saveInPlace,
      saveAsHwpx,
      hasUnsavedChanges: async () => {
        const editor = instanceRef.current;
        if (!editor) return false;
        try {
          const state = await editor.getDocumentState();
          return Boolean(state.dirty);
        } catch {
          return false;
        }
      }
    }),
    [saveAsHwpx, saveInPlace]
  );

  return (
    <div className="doc-editor-surface">
      {loading ? (
        <div className="doc-editor-overlay-state">
          <LoaderCircle className="doc-editor-spin" />
          <span>한글(HWP/HWPX) 웹 에디터를 불러오는 중…</span>
        </div>
      ) : null}
      {loadError ? (
        <div className="doc-editor-overlay-state is-error">
          <strong>한글 문서를 열지 못했습니다</strong>
          <span>{loadError}</span>
          <small>
            네트워크 환경에서 RHWP 웹 어셈블리 스튜디오를 불러올 수 있는지 확인해 주세요.
          </small>
        </div>
      ) : null}
      <div className="doc-editor-hwp-host" ref={containerRef} />
    </div>
  );
}
