/*
 * IOK Attendance kiosk service worker (installable kiosk PWA, 2026-12-30).
 *
 * NETWORK ONLY. It never uses the Cache API, IndexedDB or any other storage, never caches or
 * replays a request, and never queues anything: attendance is recorded online only.
 *
 * Registered by the /kiosk page with scope "/kiosk". It handles only top-level GET navigations
 * to /kiosk and /kiosk/... (the path check below is exact, so /kiosk-anything and every
 * administrative route are never touched). Those navigations are passed to the network
 * unchanged (the page's own CSP and no-store headers reach the browser as sent); only when the
 * network is unreachable is a static, script-free "no connection, nothing recorded" page shown.
 * API requests, assets and everything else are not intercepted at all.
 */
'use strict';

const OFFLINE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>IOK Attendance: no connection</title></head>
<body style="margin:0;font-family:Arial,Helvetica,sans-serif;background:#f5f6f8;color:#1b2430;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center">
<main style="max-width:32rem;padding:2rem">
<h1 style="font-size:2rem;margin:0 0 1rem">No connection</h1>
<p style="font-size:1.25rem;margin:0 0 .5rem">This kiosk works online only. Nothing was recorded.</p>
<p style="font-size:1.25rem;margin:0">It tries again every 15 seconds. Please tell a supervisor if this continues.</p>
</main></body></html>`;

function inKioskScope(url) {
  const u = new URL(url);
  return (
    u.origin === self.location.origin &&
    (u.pathname === '/kiosk' || u.pathname.startsWith('/kiosk/'))
  );
}

self.addEventListener('install', () => {
  // A new version takes over at once: there is nothing cached that could be stale.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.mode !== 'navigate' || request.method !== 'GET' || !inKioskScope(request.url)) {
    return; // not intercepted: the browser handles it exactly as without a service worker
  }
  event.respondWith(
    fetch(request).catch(
      () =>
        new Response(OFFLINE_PAGE, {
          status: 503,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy':
              "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          },
        }),
    ),
  );
});
