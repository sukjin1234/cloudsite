/** @type {import('next').NextConfig} */
function resolveRhwpOrigin() {
  const raw = process.env.NEXT_PUBLIC_RHWP_STUDIO_URL;
  if (!raw) return "https://edwardkim.github.io";
  try {
    return new URL(raw).origin;
  } catch {
    return "https://edwardkim.github.io";
  }
}

const isDev = process.env.NODE_ENV !== "production";
const rhwpOrigin = resolveRhwpOrigin();
const appCsp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self' blob: data:",
  "worker-src 'self' blob: data:",
  `frame-src 'self' ${rhwpOrigin}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

const nextConfig = {
  devIndicators: false,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/((?!api/files/).*)",
        headers: [
          { key: "Content-Security-Policy", value: appCsp },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          // same-origin (not no-referrer): no-referrer makes browsers send "Origin: null" on
          // same-origin POSTs, which breaks the CSRF origin check. Cross-origin still gets nothing.
          { key: "Referrer-Policy", value: "same-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
          }
        ]
      },
      {
        // Service worker: always revalidated so a fix ships on the next visit.
        source: "/sw.js",
        headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }]
      },
      {
        source: "/api/files/:path*",
        headers: [
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" }
        ]
      }
    ];
  }
};

export default nextConfig;
