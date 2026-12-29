"use client";

import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { LoaderCircle, Save } from "lucide-react";
import { createViewerController, DocViewer, type DocumentClient } from "@p10node/office-engine";
import {
  getConvertedOfficeExtension,
  getFileExtension,
  getMimeTypeForExtension,
  isDelimitedSpreadsheet
} from "@/lib/file-utils";
import { ko } from "@/lib/office-engine-ko";
import type { CloudFile } from "@/lib/types";

// The engine's Save button uses a download arrow; show the familiar floppy-disk save icon instead.
const ENGINE_ICONS = { save: <Save aria-hidden="true" height="1em" width="1em" /> };

export type DocumentEditorHandle = {
  save: () => Promise<boolean>;
  saveAsHwpx?: () => Promise<boolean>;
  hasUnsavedChanges: () => Promise<boolean>;
};

type OfficeEditorProps = {
  editorRef?: Ref<DocumentEditorHandle>;
  file: CloudFile;
  onClose: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onError: (message: string) => void;
  onSaved: (file: CloudFile, message: string, converted?: boolean) => void;
  onSavingChange: (saving: boolean) => void;
  theme: "dark" | "light";
  /** Host controls appended to the right end of the engine's toolbar (and shown while loading). */
  toolbarExtra?: ReactNode;
};

export function OfficeEditor({
  editorRef,
  file,
  onClose,
  onDirtyChange,
  onError,
  onSaved,
  onSavingChange,
  theme,
  toolbarExtra
}: OfficeEditorProps) {
  // A Blob, not an ArrayBuffer: the engine transfers ArrayBuffers to its worker (detaching them),
  // so a remount would post a detached buffer. Blobs are cloned and stay usable.
  const [buffer, setBuffer] = useState<Blob | null>(null);
  const [loadError, setLoadError] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const clientRef = useRef<DocumentClient | null>(null);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const controller = useMemo(() => createViewerController(), []);

  useEffect(() => {
    const abortController = new AbortController();
    setLoading(true);
    setLoadError("");
    setBuffer(null);
    clientRef.current = null;
    dirtyRef.current = false;
    onDirtyChange(false);

    fetch(`/api/files/${file.id}/content`, {
      cache: "no-store",
      credentials: "same-origin",
      signal: abortController.signal
    })
      .then(async (response) => {
        if (response.status === 401) {
          window.dispatchEvent(new Event("cloud-session-expired"));
        }
        if (!response.ok) {
          const payload = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(payload.error ?? "문서를 불러오지 못했습니다.");
        }
        return response.blob();
      })
      .then((data) => {
        if (!abortController.signal.aborted) {
          setBuffer(data);
          setLoading(false);
        }
      })
      .catch((error: unknown) => {
        if (abortController.signal.aborted) return;
        const message = error instanceof Error ? error.message : "문서를 불러오지 못했습니다.";
        setLoadError(message);
        setLoading(false);
        onError(message);
      });

    return () => {
      abortController.abort();
    };
  }, [file.id, onDirtyChange, onError]);

  const handleSave = useCallback(
    async (blob: Blob, savedName: string) => {
      if (savingRef.current) return;
      savingRef.current = true;
      onSavingChange(true);

      try {
        const convertedExt = getConvertedOfficeExtension(file.name);
        if (convertedExt) {
          const dotIndex = file.name.lastIndexOf(".");
          const baseName = dotIndex > 0 ? file.name.slice(0, dotIndex) : file.name;
          const targetName = savedName && getFileExtension(savedName) === convertedExt
            ? savedName
            : `${baseName}.${convertedExt}`;
          const formData = new FormData();
          formData.append("folderId", file.folder_id ?? "");
          formData.append(
            "file",
            new File([blob], targetName, { type: getMimeTypeForExtension(convertedExt) })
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
            throw new Error(payload.error ?? "변환된 문서를 저장하지 못했습니다.");
          }
          dirtyRef.current = false;
          onDirtyChange(false);
          onSaved(
            payload.file,
            `원본을 유지하고 "${payload.file.name}" 파일로 저장했습니다.`,
            true
          );
          return;
        }

        let payloadBlob = blob;
        const extension = getFileExtension(file.name);
        if (isDelimitedSpreadsheet(file.name) && clientRef.current) {
          const separator = extension === "tsv" ? "\t" : ",";
          payloadBlob = await clientRef.current.call("xlsx.text", 0, separator);
        }

        const response = await fetch(`/api/files/${file.id}/content`, {
          body: payloadBlob,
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
          throw new Error(payload.error ?? "문서를 저장하지 못했습니다.");
        }
        dirtyRef.current = false;
        onDirtyChange(false);
        onSaved(payload.file, "저장했습니다.", false);
      } catch (error) {
        const message = error instanceof Error ? error.message : "문서를 저장하지 못했습니다.";
        onError(message);
        throw error;
      } finally {
        savingRef.current = false;
        onSavingChange(false);
      }
    },
    [file.folder_id, file.id, file.name, onDirtyChange, onError, onSaved, onSavingChange]
  );

  useImperativeHandle(
    editorRef,
    () => ({
      save: async () => {
        try {
          await controller.save();
          return true;
        } catch {
          return false;
        }
      },
      hasUnsavedChanges: async () => dirtyRef.current || controller.snapshot().dirty
    }),
    [controller]
  );

  // The engine's toolbar (which hosts the Download/Close controls) only exists once the viewer
  // renders, so keep those controls reachable while loading or after a load failure.
  if (loading || loadError || !buffer) {
    return (
      <div className="doc-editor-fallback">
        <div className="doc-editor-fallback-bar">
          <strong className="doc-editor-filename" title={file.name}>{file.name}</strong>
          {toolbarExtra}
        </div>
        {loading ? (
          <div className="doc-editor-state">
            <LoaderCircle className="doc-editor-spin" />
            <span>문서를 불러오는 중…</span>
          </div>
        ) : (
          <div className="doc-editor-state is-error">
            <strong>문서를 열지 못했습니다</strong>
            <span>{loadError || "파일 내용을 읽지 못했습니다."}</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="doc-editor-surface">
      <DocViewer
        allowDownload
        allowEdit
        allowOpen={false}
        allowSave
        captureSelectAll={false}
        controller={controller}
        credentials="same-origin"
        editable
        fileMenu
        icons={ENGINE_ICONS}
        locale="ko-KR"
        name={file.name}
        onClose={onClose}
        onDirtyChange={(dirty) => {
          dirtyRef.current = dirty;
          onDirtyChange(dirty);
        }}
        onError={(error) => {
          onError(error.message || "문서 편집기 오류가 발생했습니다.");
        }}
        onLoad={(client) => {
          clientRef.current = client;
        }}
        onSave={handleSave}
        src={buffer}
        strings={ko}
        style={{ height: "100%", width: "100%" }}
        theme={theme}
        toolbar
        toolbarExtra={toolbarExtra}
      />
    </div>
  );
}
