// Reached only when the service worker did not intercept the share (not installed yet / cleared).
// Shared files are discarded; the user is sent back to the app with an explanation.
export function POST() {
  return new Response(null, { status: 303, headers: { Location: "/?share-target=failed" } });
}

export function GET() {
  return new Response(null, { status: 303, headers: { Location: "/" } });
}
