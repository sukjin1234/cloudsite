// Service worker: only handles the Web Share Target POST (/share-target). Every other request
// goes straight to the network; nothing is cached for offline use.
const SHARE_CACHE = "cloud-share-target";
const SHARE_PREFIX = "/__shared__/";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "POST" || url.origin !== self.location.origin || url.pathname !== "/share-target") return;
  event.respondWith(receiveShare(event.request));
});

async function receiveShare(request) {
  try {
    const form = await request.formData();
    const cache = await caches.open(SHARE_CACHE);
    // Replace any earlier share that was never uploaded.
    for (const key of await cache.keys()) await cache.delete(key);
    const files = form.getAll("files").filter((entry) => typeof entry !== "string" && entry.size >= 0);
    let index = 0;
    for (const file of files) {
      await cache.put(SHARE_PREFIX + index++, new Response(file, {
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          "X-File-Name": encodeURIComponent(file.name || "shared-file")
        }
      }));
    }
    // Shared text/links (no file) become a small text file the user can choose to upload.
    if (!files.length) {
      const text = [form.get("title"), form.get("text"), form.get("url")]
        .filter((value) => typeof value === "string" && value.trim()).join("\n");
      if (text) {
        await cache.put(SHARE_PREFIX + "0", new Response(new Blob([text], { type: "text/plain" }), {
          headers: { "Content-Type": "text/plain;charset=utf-8", "X-File-Name": encodeURIComponent("공유된 텍스트.txt") }
        }));
      }
    }
    return Response.redirect("/?share-target=1", 303);
  } catch {
    return Response.redirect("/?share-target=failed", 303);
  }
}
