import type { MetadataRoute } from "next";

// Installable web app. share_target lets the installed app appear in the Android share sheet
// (Web Share Target API); public/sw.js receives the POST and hands the files to the page.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "내 클라우드",
    short_name: "내 클라우드",
    description: "나만의 파일과 폴더를 안전하게 보관하는 공간",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#1f6fbf",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" }
    ],
    share_target: {
      action: "/share-target",
      method: "POST",
      enctype: "multipart/form-data",
      params: {
        title: "title",
        text: "text",
        url: "url",
        files: [{ name: "files", accept: ["*/*"] }]
      }
    }
  };
}
