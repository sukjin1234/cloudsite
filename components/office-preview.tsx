"use client";

import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { DocViewer } from "@p10node/office-engine";
import { ko } from "@/lib/office-engine-ko";

type OfficePreviewProps = {
  name: string;
  theme: "dark" | "light";
  url: string;
};

/** Read-only preview (slides, documents, sheets) in the explorer's preview panel. */
export function OfficePreview({ name, theme, url }: OfficePreviewProps) {
  const [source, setSource] = useState<Blob | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setSource(null);
    setError("");
    fetch(url, { credentials: "same-origin", signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error("파일을 불러오지 못했습니다.");
        return response.blob();
      })
      .then(setSource)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "파일을 불러오지 못했습니다.");
      });
    return () => controller.abort();
  }, [url]);

  if (error) return <div className="win-preview-placeholder"><span>{error}</span></div>;
  if (!source) return <div className="win-preview-placeholder"><LoaderCircle className="win-spin" /><span>미리보기를 불러오는 중입니다.</span></div>;
  return <div className="win-office-preview">
    <DocViewer
      allowDownload={false}
      allowEdit={false}
      allowOpen={false}
      allowSave={false}
      comments={false}
      editable={false}
      fileMenu={false}
      name={name}
      onError={(reason) => setError(reason.message || "미리 볼 수 없습니다.")}
      src={source}
      strings={ko}
      theme={theme}
      thumbnails={false}
      toolbar={false}
      zoom="fit"
    />
  </div>;
}
