# Installable kiosk: IOK Attendance (PWA)

Pre-go-live requirement (Owner, 2026-12-30). The attendance kiosk at `/kiosk` can be installed on the two Samsung Galaxy Tab A (SM-T510, Android 11) tablets as a standalone app called **IOK Attendance**, with no address bar. Nothing else changes: it is the same kiosk page, the same device key and enrollment, the same PIN flow, the same API checks.

## 1. What was added

| Piece            | Where                                                                                 | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web app manifest | `apps/web/public/kiosk/manifest.webmanifest`, served at `/kiosk/manifest.webmanifest` | `name` and `short_name` "IOK Attendance"; `id`, `start_url` and `scope` `/kiosk`; `display: standalone`; `orientation: portrait`; icons 192×192, 512×512 and 512×512 maskable.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Icons            | `apps/web/public/kiosk/icon-192.png`, `icon-512.png`, `icon-maskable-512.png`         | The current IOK monogram (white "IOK" on brand blue `#184a60`). The repository has no official IOK logo file yet; replace these three files when the logo is provided (same names and sizes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Manifest link    | `apps/web/src/app/kiosk/page.tsx` metadata                                            | **Only** the kiosk page links the manifest. The login, dashboard and every administrative page have none, so the HRMS admin app cannot be installed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Service worker   | `apps/web/public/kiosk-sw.js`, registered by `apps/web/src/lib/kiosk/pwa.ts`          | Scope `/kiosk`. **Network only**: it handles only top-level navigations inside `/kiosk` and passes them straight to the network. It uses no Cache Storage and stores nothing. It never sees API calls, which are not navigations. When the network is unreachable it shows a static "No connection. This kiosk works online only. Nothing was recorded." page that retries every 15 seconds. It gives a clear "nothing recorded" page instead of Chrome's generic network error, and it satisfies older Chrome versions on Android, which offered a full app install only to sites with a fetch-handling worker. Current Chromium (158, checked headless on desktop) reports the kiosk installable even without it, so it can be removed later without losing installability on current Chrome. |
| CSP              | `apps/web/src/proxy.ts`                                                               | Adds `worker-src 'self'`. With `'strict-dynamic'` in `script-src`, the `'self'` fallback for workers no longer applies, so without this directive the worker could not register. Nothing else in the policy changed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

**Not added, by design:**

- offline attendance, background sync or queued punches;
- caching of any page, API response, employee information, credential or attendance record;
- push notifications.

A punch either reaches the API online, signed by the enrolled device key, or it is not recorded, exactly as before.

## 2. Security properties (verified by `apps/web/e2e/kiosk-pwa.e2e.ts`)

- **Installability.** Chromium reports a valid manifest and **no installability errors** for `/kiosk` (DevTools protocol `Page.getAppManifest` and `Page.getInstallabilityErrors`). The manifest fields and icon sizes are checked byte for byte.
- **Admin not installable.** `/login`, `/dashboard` and `/attendance/kiosks` have no manifest link.
- **Admin not controlled.** After the worker is installed, administrative pages load with no service-worker controller. The worker's scope is `/kiosk`, and its own handler also ignores anything outside `/kiosk`.
- **No caching.** Cache Storage stays empty after enrollment and identification. The worker script contains no `caches` or `indexedDB` use, and is itself served `Cache-Control: no-store` with a JavaScript content type.
- **Headers.** The kiosk page keeps its nonce-based CSP (now with `worker-src 'self'`), `Cache-Control: no-store` and `X-Frame-Options: DENY`. The proxy suite (`e2e/proxy.e2e.ts`) still passes. The offline page carries its own restrictive CSP (`default-src 'none'`), `no-store`, `nosniff` and `no-referrer`.
- **Enrollment preserved.** A device enrolled in a profile **without** the worker (the current production state) stays enrolled when the same profile loads the new release and the worker registers. No set-up screen appears, and identification works under the worker.
- **Online only.** With the network cut, the kiosk shows "No connection … Nothing was recorded." and sends nothing. When the network returns, the kiosk loads normally.

**Updates.** The worker is registered with `updateViaCache: 'none'` and served `no-store`, so Chrome checks for a new worker script on every navigation without using its HTTP cache. Because the worker passes every navigation to the network, each kiosk load is always the current production release. Nothing is pinned to an old version. A kiosk that is never reloaded keeps running the JavaScript it loaded, as before this change; the kiosk returns to its start screen after each interaction, and a daily reload (or the restart check in §4) picks up a new release. Manifest changes (name, icons) reach the installed app through Chrome's own periodic WebAPK update; that is cosmetic only.

**Device identity and storage.** On Android, an app installed from Chrome (a WebAPK) uses **the same Chrome profile storage** as the website at the same origin. The non-extractable device key in IndexedDB is therefore the same key the tablet already uses in Chrome: no re-enrollment and no new credential. The page's existing requests for wake lock (screen stays on) and persistent storage work the same in the installed app. This holds only if the app is installed **from the same Chrome profile, at the same origin `https://hr.iokfoundation.org`** where the tablet was enrolled. An app installed from another browser (for example Samsung Internet) or another origin has separate storage and would show the set-up screen. Do not enroll it again in that case: uninstall that app and install from Chrome.

## 3. Installing on the two tablets (SM-T510, Android 11)

Do this on each tablet after the release containing this change is deployed and verified. No employee data is involved. Existing enrollment is kept: do **not** revoke, re-create or re-enroll the devices.

**Before you start**

1. Connect the tablet to the IOK Wi-Fi network (the kiosk's network allowlist still applies).
2. Update Chrome. Open **Play Store → Manage apps and device → Updates**, and update **Chrome** and **Android System WebView** if offered.
3. Confirm the tablet's time zone: **Settings → General management → Date and time**, with the time zone set to **Toronto (America/Toronto)** and automatic date and time on.

**Install**

4. Open **Chrome** (the same Chrome used when the tablet was enrolled; not Samsung Internet), go to `https://hr.iokfoundation.org/kiosk`, and check that the kiosk shows **"Enter your employee ID"**, not "Set up this attendance kiosk".
   - If it shows the set-up screen, **stop**. This tablet's Chrome profile does not hold the enrollment. Check with the Owner before doing anything else, and do not enroll again without the Owner's decision.
5. Wait about 30 seconds on the kiosk page, so the worker registers. Then reload the page once.
6. Open Chrome's **⋮** menu → **Install app**.
   - On some Chrome versions it reads **Add to Home screen**, followed by a dialog with an **Install** button. Choose **Install**, not "Create shortcut".
   - If the menu offers only a shortcut, the release is not deployed yet, or the worker has not registered. Reload `/kiosk` and wait.
7. Confirm **Install**. The **IOK Attendance** icon appears on the home screen and in the app drawer. It is an app: it appears in **Settings → Apps** as "IOK Attendance".
8. Close Chrome, then open **IOK Attendance** from its icon.
9. Check that:
   - there is no address bar or browser toolbar;
   - the screen is portrait;
   - "Enter your employee ID" shows, with no set-up screen;
   - the device appears as **Active** with a recent "last seen" in **Attendance → Kiosks** in the HRMS (on another computer).

**Do not**, on the tablets:

- clear Chrome's data or the site's data, or use "Delete browsing data";
- uninstall or disable Chrome (the installed app runs on Chrome);
- uninstall IOK Attendance (if a dialog offers to delete the site's data, decline);
- use Samsung Internet, Incognito or another Chrome profile for the kiosk;
- let a "device care", cleaner or storage-optimiser app clear Chrome's data.

Clearing Chrome's data or the site's data deletes the device key, and the tablet would then need to be re-enrolled by an administrator.

## 4. Screen pinning (Android 11, Samsung One UI 3)

Screen pinning keeps IOK Attendance in front so a passer-by cannot switch apps.

Menu names below are those of Samsung One UI 3 on Android 11 as we understand them. They are **unverified on these tablets** and may differ slightly. If a path does not match, search Settings for "pin".

**Turn it on (once per tablet)**

1. Set a tablet screen lock (a PIN known only to the Owner or the site lead) under **Settings → Lock screen → Screen lock type**. This is the tablet's own PIN, **not** anyone's kiosk PIN, and must not be a door code.
2. Go to **Settings → Biometrics and security → Other security settings → Pin windows**. Turn it **on**, and turn on **Ask for PIN before unpinning** (or "Lock device when unpinning").

**Pin the kiosk (after every restart)**

3. Open **IOK Attendance**.
4. Open **Recents** (the ||| button, or swipe up and hold if gestures are used).
5. Tap the **IOK Attendance icon** at the top of its card, then **Pin this app**.
6. To unpin: touch and hold **Back** and **Recents** together (with gestures: swipe up and hold). The tablet locks and asks for the tablet PIN.

**Limitations: screen pinning is not a locked-down kiosk mode.**

- **Anyone who knows the tablet PIN can unpin.** Keep it private and different from every kiosk PIN and door code. Without "Ask for PIN before unpinning", anyone can unpin with the button gesture.
- **Pinning ends when the tablet restarts** (power loss, Android or Chrome update, a crash), and someone must pin again. After a restart the tablet also needs its screen-lock PIN, so the kiosk is unavailable until a staff member unlocks it. Check both tablets each morning.
- **The power and volume buttons still work.** Anyone can turn the screen off or start a power-off (a restart then needs the tablet PIN). The page's wake lock keeps the screen on only while IOK Attendance is in front and the tablet is charging or has battery.
- **Notifications and system dialogs** (low battery, updates) can still appear on top, and some system screens can be reached from them. Turn off notifications for other apps, and set software updates to manual or overnight.
- **It is not mobile device management.** There is no remote lock, wipe, inventory, or policy enforcement (such as Samsung Knox or Android Enterprise dedicated-device mode). Those would need an MDM product. That is a cost decision for the Owner, outside this change and the $0 budget.
- **It is not a security boundary for attendance.** The real controls remain server-side: the device key, the network allowlist, the employee PIN with lockouts, and administrator review. A tablet that is unpinned, or even stolen, cannot record attendance without an employee PIN, from outside the allowed network, or after the device is revoked.
- **Physical security still matters.** Mount the tablet, keep it charging, and keep it in view of staff.

## 5. Deployment, verification and rollback

**Deployment.** Web service only. There is no API change, no migration and no environment-variable change, and the API deployment stays as it is. If it ships together with the custom-PIN release, both deploy in the same window. Each can be verified on its own.

**Post-deploy checks** (no employee data needed). Each should succeed:

```bash
curl -sI https://hr.iokfoundation.org/kiosk/manifest.webmanifest
```

Expect `200` with `Content-Type: application/manifest+json`.

```bash
curl -sI https://hr.iokfoundation.org/kiosk-sw.js
```

Expect `200`, a JavaScript content type and `Cache-Control: no-store`.

```bash
curl -sI https://hr.iokfoundation.org/kiosk
```

Expect a `content-security-policy` header that includes `worker-src 'self'`.

```bash
curl -s https://hr.iokfoundation.org/login | grep -c 'rel="manifest"'
```

Expect `0`: the login page links no manifest.

Then follow §3 on the first tablet, and only then on the second.

**Rollback.** Redeploy the previous web release.

- Already-installed apps keep working: they open `/kiosk` like any browser page.
- A worker left registered on a tablet only forwards navigations to the network, so it cannot serve stale content or hold data.
- If the worker itself has to be removed, one option is to deploy a `kiosk-sw.js` that calls `self.registration.unregister()` (a "kill switch"). The file must be part of whichever release is live, including a rolled-back one: after a plain rollback `/kiosk-sw.js` returns 404, the update check fails and the old worker simply stays registered (harmless, as above). Chrome fetches it on the next kiosk load and removes the worker.
- Do not clear Chrome data to remove it: that would also delete the device key.

**Manual checks still required on the real tablets.** These cannot be done in automated tests:

- install via Chrome;
- standalone launch with no address bar;
- enrollment kept;
- one synthetic or test identification, which the Owner chooses;
- wake lock (the screen stays on for 10 minutes);
- screen pinning and unpinning;
- behaviour after a tablet restart.
