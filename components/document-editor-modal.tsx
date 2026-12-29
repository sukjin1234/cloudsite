"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { CopyPlus, Download, FileSpreadsheet, FileText, LoaderCircle, Save, X } from "lucide-react";
import {
  getConvertedOfficeExtension,
  getFileExtension,
  getWebEditorEngine
} from "@/lib/file-utils";
import type { CloudFile } from "@/lib/types";
import type { DocumentEditorHandle } from "@/components/office-editor";
import "./document-editor.css";

const OfficeEditor = dynamic(
  () => import("@/components/office-editor").then((mod) => mod.OfficeEditor),
  {
    ssr: false,
    loading: () => (
      <div className="doc-editor-state">
        <LoaderCircle className="doc-editor-spin" />
        <span>오피스 에디터를 준비하는 중…</span>
      </div>
    )
  }
);

const HwpEditor = dynamic(
  () => import("@/components/hwp-editor").then((mod) => mod.HwpEditor),
  {
    ssr: false,
    loading: () => (
      <div className="doc-editor-state">
        <LoaderCircle className="doc-editor-spin" />
        <span>한글 에디터를 준비하는 중…</span>
      </div>
    )
  }
);

type DocumentEditorModalProps = {
  file: CloudFile;
  onClose: () => void;
  onFileSaved: (savedFile: CloudFile, converted?: boolean) => void;
  theme: "dark" | "light";
};

export function DocumentEditorModal({
  file,
  onClose,
  onFileSaved,
  theme
}: DocumentEditorModalProps) {
  const editorRef = useRef<DocumentEditorHandle | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);

  const engine = getWebEditorEngine(file.name, file.mime_type);
  const extension = getFileExtension(file.name).toUpperCase();
  const convertedExt = getConvertedOfficeExtension(file.name);
  const isLegacyHwp = engine === "hwp" && getFileExtension(file.name) === "hwp";

  useEffect(() => {
    setDirty(false);
    setSaving(false);
    setStatusMessage("");
    setErrorMessage("");
    setConfirmClose(false);
  }, [file.id]);

  useEffect(() => {
    if (!statusMessage) return;
    const timer = window.setTimeout(() => setStatusMessage(""), 4000);
    return () => window.clearTimeout(timer);
  }, [statusMessage]);

  const handleSaved = useCallback(
    (savedFile: CloudFile, message: string, converted = false) => {
      setErrorMessage("");
      setStatusMessage(message);
      onFileSaved(savedFile, converted);
    },
    [onFileSaved]
  );

  const handleError = useCallback((message: string) => {
    setErrorMessage(message);
  }, []);

  const triggerSave = useCallback(async () => {
    if (!editorRef.current || saving) return false;
    setErrorMessage("");
    return editorRef.current.save();
  }, [saving]);

  const triggerSaveAsHwpx = useCallback(async () => {
    if (!editorRef.current?.saveAsHwpx || saving) return;
    setErrorMessage("");
    await editorRef.current.saveAsHwpx();
  }, [saving]);

  const requestClose = useCallback(async () => {
    if (saving) return;
    const unsaved = dirty || Boolean(await editorRef.current?.hasUnsavedChanges().catch(() => false));
    if (unsaved) {
      setConfirmClose(true);
      return;
    }
    onClose();
  }, [dirty, onClose, saving]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        void triggerSave();
        return;
      }
      if (event.key === "Escape") {
        if (confirmClose) {
          event.preventDefault();
          setConfirmClose(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [confirmClose, triggerSave]);

  if (!engine) return null;

  // Office files: the engine's own toolbar already shows the file name, size and Save, so the host
  // header is dropped and only status, Download and Close are added to that toolbar's right end.
  const officeToolbarExtra = (
    <div className="doc-editor-toolbar-extra">
      {saving ? (
        <span className="doc-editor-pill is-saving">
          <LoaderCircle className="doc-editor-spin" />
          저장 중…
        </span>
      ) : statusMessage ? (
        <span className="doc-editor-pill is-saved" title={statusMessage}>{statusMessage}</span>
      ) : convertedExt ? (
        <span className="doc-editor-hint" title={`저장 시 원본을 보존하고 .${convertedExt} 새 파일로 저장됩니다`}>
          .{convertedExt}로 저장
        </span>
      ) : null}
      {errorMessage ? (
        <span className="doc-editor-error-text" role="alert" title={errorMessage}>
          {errorMessage}
        </span>
      ) : null}
      <a className="de-mode doc-editor-extra-btn" href={`/api/files/${file.id}/download`} title="원본 파일 다운로드">
        <Download />
        <span>다운로드</span>
      </a>
      <button
        aria-label="편집기 닫기"
        className="de-mode doc-editor-extra-btn is-icon"
        disabled={saving}
        onClick={() => void requestClose()}
        title="닫기"
        type="button"
      >
        <X />
      </button>
    </div>
  );

  const isSpreadsheet = ["XLSX", "XLSM", "XLTX", "XLTM", "XLS", "ODS", "CSV", "TSV"].includes(extension);

  return (
    <div
      aria-label={`${file.name} 웹 문서 편집기`}
      aria-modal="true"
      className="doc-editor-modal"
      data-theme={theme}
      role="dialog"
    >
      {engine === "hwp" ? (
        <header className="doc-editor-header">
          <div className="doc-editor-title-group">
            <span className={`doc-editor-badge is-${engine}`}>
              {isSpreadsheet ? <FileSpreadsheet /> : <FileText />}
              {extension || "DOC"}
            </span>
            <strong className="doc-editor-filename" title={file.name}>
              {file.name}
            </strong>
            {saving ? (
              <span className="doc-editor-pill is-saving">
                <LoaderCircle className="doc-editor-spin" />
                저장 중…
              </span>
            ) : dirty ? (
              <span className="doc-editor-pill is-dirty">수정됨</span>
            ) : statusMessage ? (
              <span className="doc-editor-pill is-saved">{statusMessage}</span>
            ) : null}
            {convertedExt ? (
              <span className="doc-editor-hint">
                저장 시 원본을 보존하고 .{convertedExt} 새 파일로 저장됩니다
              </span>
            ) : null}
          </div>

          <div className="doc-editor-actions">
            {errorMessage ? (
              <span className="doc-editor-error-text" role="alert" title={errorMessage}>
                {errorMessage}
              </span>
            ) : null}
            {isLegacyHwp ? (
              <button
                aria-label="HWPX로 복사 저장"
                className="doc-editor-btn doc-editor-hwpx-btn"
                disabled={saving}
                onClick={() => void triggerSaveAsHwpx()}
                title="현재 문서를 HWPX 형식으로 같은 폴더에 복사 저장합니다"
                type="button"
              >
                <CopyPlus />
                <span>HWPX로 복사 저장</span>
              </button>
            ) : null}
            <button
              className="doc-editor-btn is-primary"
              disabled={saving}
              onClick={() => void triggerSave()}
              title="클라우드에 저장 (Ctrl+S)"
              type="button"
            >
              <Save />
              <span>{convertedExt ? `.${convertedExt}로 저장` : "저장"}</span>
            </button>
            <a
              className="doc-editor-btn"
              href={`/api/files/${file.id}/download`}
              title="원본 파일 다운로드"
            >
              <Download />
              <span>다운로드</span>
            </a>
            <button
              aria-label="편집기 닫기"
              className="doc-editor-btn is-icon"
              disabled={saving}
              onClick={() => void requestClose()}
              title="닫기"
              type="button"
            >
              <X />
            </button>
          </div>
        </header>
      ) : null}

      <div className="doc-editor-body">
        {engine === "hwp" ? (
          <HwpEditor
            editorRef={editorRef}
            file={file}
            onDirtyChange={setDirty}
            onError={handleError}
            onSaved={handleSaved}
            onSavingChange={setSaving}
          />
        ) : (
          <OfficeEditor
            editorRef={editorRef}
            file={file}
            onClose={() => void requestClose()}
            toolbarExtra={officeToolbarExtra}
            onDirtyChange={setDirty}
            onError={handleError}
            onSaved={handleSaved}
            onSavingChange={setSaving}
            theme={theme}
          />
        )}
      </div>

      {confirmClose ? (
        <div className="doc-editor-confirm-backdrop" onClick={() => setConfirmClose(false)}>
          <section
            aria-labelledby="doc-editor-unsaved-title"
            aria-modal="true"
            className="doc-editor-confirm-dialog"
            onClick={(event) => event.stopPropagation()}
            role="dialog"
          >
            <h2 id="doc-editor-unsaved-title">저장하지 않은 변경 사항이 있습니다</h2>
            <p>변경 내용을 클라우드에 저장하거나, 저장하지 않고 편집기를 닫을 수 있습니다.</p>
            <div className="doc-editor-confirm-actions">
              <button
                className="doc-editor-btn"
                onClick={() => setConfirmClose(false)}
                type="button"
              >
                계속 편집
              </button>
              <button
                className="doc-editor-btn is-danger"
                onClick={() => {
                  setConfirmClose(false);
                  onClose();
                }}
                type="button"
              >
                저장 안 함
              </button>
              <button
                className="doc-editor-btn is-primary"
                onClick={async () => {
                  setConfirmClose(false);
                  const ok = await triggerSave();
                  if (ok) onClose();
                }}
                type="button"
              >
                저장 후 닫기
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
