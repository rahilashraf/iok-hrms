# Kiosk tablet verification (initial deployment)

**Status:** procedure for the Owner's physical verification of both Samsung tablets. Not yet run.

**When:** on the single Railway deployment, during synthetic-data acceptance, **before** any real employee data. That deployment is reinitialized before onboarding (INITIAL-DEPLOYMENT-PLAN.md §11). Then the tablets are re-enrolled and T1, T6 and T12 are repeated once on the production data set.

**How:** directly against the deployment's HTTPS address in Chrome. No USB debugging, ADB or local HTTPS is needed.

**Data:**

- one synthetic test Person, with a synthetic employee ID (5–10 digits, not all zeros, entered when the profile is created; never a real person's ID) and a server-issued PIN;
- test devices named "Synthetic tablet 1/2";
- no real names.

**Who:** the Owner (or a delegate) with both tablets, and an administrator account on a laptop or phone.

## What the kiosk does for reliability (B2)

- **Storage persistence.** After enrollment, the kiosk asks Chrome to keep its storage, which holds the device key (`navigator.storage.persist()`). Chrome decides; a refusal is not an error. T3 and T4 show that the enrollment survives normal use (reboots and a long sleep). They do not prove that persistence was granted: Chrome evicts storage only under storage pressure, often refuses `persist()` for a site that is not installed, and the result is not visible on the tablet in this release (no status panel). If a tablet loses its enrollment, re-enroll it (T1) and record it.
- **Screen wake lock.** While the kiosk is enrolled, it asks Chrome to keep the screen on. Chrome drops the lock when the page is hidden or the screen goes off. The kiosk takes it again when the page is visible, or on the next touch. Where Chrome refuses (for example in battery saver), the tablet's own screen-timeout setting applies.
- **Not provided:** offline attendance. With no connection the kiosk shows "Not recorded" and queues nothing (P4-D8).

## Tablet setup (each tablet, before T1)

1. **Software.** Update Android and Chrome. Record the model, Android version and Chrome version.
2. **Date and time.** Turn on automatic date and time. The time zone is America/Toronto.
3. **Screen lock.** Set a device PIN known only to the administrators. Turn off battery saver. Keep the tablet on its charger when mounted.
4. **Screen timeout.** Set it to the maximum offered. This is the fallback if the wake lock is refused.
5. **Kiosk page.** In Chrome, open `https://<deployment address>/kiosk`.
6. **Screen pinning.** Turn on "Pin app/windows". On Samsung this is usually under Settings → Security and privacy → Other security settings; record the actual path. Enable "Ask for PIN before unpinning". Pin Chrome showing the kiosk page.

## Checks

Record for each tablet: result, date, time and notes.

| #   | Check              | Steps                                                                                                                                                                                                                                                                                             | Pass                                                                                                                                                  |
| --- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | Enrollment         | An administrator creates a kiosk device and gives its one-time code. Enter it on the tablet.                                                                                                                                                                                                      | The PIN pad appears. The administrator device list shows the device as active.                                                                        |
| T2  | Clock in and out   | Synthetic Person: type the employee ID, press **Next**, type the PIN, press **Confirm**; confirm, clock in; later clock out                                                                                                                                                                       | "Recorded" only after the server confirms; events visible on the administrator day view with the correct device and times                             |
| T3  | Reboots            | Reboot the tablet 3 times; re-open and re-pin the kiosk page each time                                                                                                                                                                                                                            | The PIN pad appears each time with no re-enrollment                                                                                                   |
| T4  | Long sleep         | Leave the tablet off the charger, screen off, for at least 12 hours (overnight)                                                                                                                                                                                                                   | Opens to the PIN pad with no re-enrollment                                                                                                            |
| T5  | Screen stays on    | Mounted on the charger, leave it untouched for longer than the screen timeout (for example 30 minutes)                                                                                                                                                                                            | The screen stays on. If it turns off and the lock screen appears, record it: the device-timeout fallback and its exposure are then an Owner decision. |
| T6  | Pinning            | Try Home, Back, Recents, notifications and the address bar                                                                                                                                                                                                                                        | You cannot leave the kiosk without the device PIN. Record what is reachable.                                                                          |
| T7  | Wi-Fi off          | Turn Wi-Fi off, then try to clock in                                                                                                                                                                                                                                                              | "No connection" or "Not recorded". Nothing appears on the administrator view. Turn Wi-Fi on again.                                                    |
| T8  | Uncertain outcome  | Turn Wi-Fi off just after tapping a clock action (best effort), then Try again with Wi-Fi on                                                                                                                                                                                                      | "Not confirmed", then exactly one recorded event after Try again                                                                                      |
| T9  | Lost-device revoke | An administrator suspends, then revokes, the device                                                                                                                                                                                                                                               | The tablet shows "not registered" within 5 minutes. Nothing can be recorded.                                                                          |
| T10 | Time               | Compare the kiosk clock with a reference clock                                                                                                                                                                                                                                                    | Within 1 minute; America/Toronto                                                                                                                      |
| T11 | Keypad             | At the mounted angle: readability and reach of the employee ID entry (one fixed-size field, up to 10 digits, **Clear** and Backspace, **Next**) and the PIN entry (**Confirm**); Next and Confirm labels legible in every state. An all-zero ID gets the generic message. The PIN is never shown. | No PIN echoed. Usable by the staff who will use it.                                                                                                   |
| T12 | Network flagging   | Clock in on IOK Wi-Fi, then once on a phone hotspot                                                                                                                                                                                                                                               | IOK Wi-Fi is not flagged. The hotspot capture is flagged `NETWORK_UNEXPECTED`. Needs IOK's egress addresses configured first (P4-R2).                 |

**The employee ID is not a secret.** It is entered manually, may be sequential, and is visible in the workforce directory. A wrong ID or PIN gets the same generic message. Protection rests on the PIN, the per-Person and per-(device, Person) lockouts, and the per-device throttle (KIOSK-SECURITY §4.4).

**After T9:** enroll the tablet again with a new code to continue. Re-enrollment uses "Set up with a new code", then "Remove and set up again", on the "not registered" screen.

## Before real onboarding

Before the deployment is reinitialized for real data (INITIAL-DEPLOYMENT-PLAN.md §11):

1. Clear the old enrollment on each tablet. After the reset, open the kiosk page: it shows "not registered". Choose "Set up with a new code", then "Remove and set up again", and enroll with a new code from the production data set.
2. Re-pin Chrome.
3. Repeat T1, T6 and T12.
