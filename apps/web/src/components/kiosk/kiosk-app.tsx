'use client';

import {
  EMPLOYEE_ID_MAX_DIGITS,
  EMPLOYEE_ID_MIN_DIGITS,
  EMPLOYEE_ID_PATTERN,
  KIOSK_CODE_ALPHABET,
  KIOSK_CODE_LENGTH,
  KIOSK_HEARTBEAT_INTERVAL_MS,
  KIOSK_PIN_MAX_DIGITS,
  KIOSK_PIN_MIN_DIGITS,
  KIOSK_PIN_PATTERN,
  type KioskAttendanceState,
  type KioskCaptureAction,
  type KioskCaptureResponse,
  type KioskIdentifyResponse,
  type KioskPresenceChoice,
} from '@iok/contracts';
import { CheckCircle2, CircleAlert, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { cx } from '@/lib/cx';
import {
  confirmationOf,
  formatTime,
  isDeviceRefusal,
  isFinalAfterReplay,
  isStateConflict,
  offeredActions,
  type Pending,
  presenceLabel,
  presenceOffered,
  refusalMessage,
  stateSummary,
} from '@/lib/kiosk/actions';
import { captureBody, enroll, KioskClient, type KioskOutcome } from '@/lib/kiosk/client';
import {
  requestStoragePersistence,
  ScreenWakeLock,
  type StoragePersistence,
  type WakeLockStatus,
} from '@/lib/kiosk/device-readiness';
import { clearCredential, loadCredential, saveCredential } from '@/lib/kiosk/device-store';
import { generateDeviceKey } from '@/lib/kiosk/signing';
import { registerKioskServiceWorker } from '@/lib/kiosk/pwa';
import { PinPad } from './pin-pad';

/** Reported in heartbeats (KIOSK-SECURITY §2.3). */
export const KIOSK_APP_VERSION = 'web-4.7a';
/** FRONTEND-AND-UX §4.1: back to the PIN pad 5 s after a confirmation, 20 s after inactivity. */
export const CONFIRMATION_RESET_MS = 5_000;
export const IDLE_RESET_MS = 20_000;
/** The last part of the idle period, announced so a touch can extend it. */
const IDLE_WARNING_MS = 5_000;

interface Identified {
  readonly token: string;
  readonly displayName: string;
  readonly state: KioskAttendanceState;
  readonly categories: KioskIdentifyResponse['actions'];
  readonly choices: readonly KioskPresenceChoice[];
}

type Screen =
  | { readonly name: 'loading' }
  | { readonly name: 'unsupported' }
  | { readonly name: 'enroll'; readonly error: string | null; readonly busy: boolean }
  | { readonly name: 'not-registered'; readonly suspended: boolean }
  | {
      readonly name: 'pad';
      readonly step: 'number' | 'pin';
      readonly number: string;
      readonly pin: string;
      readonly error: string | null;
      readonly busy: boolean;
    }
  | { readonly name: 'confirm-identity'; readonly who: Identified }
  | { readonly name: 'actions'; readonly who: Identified; readonly error: string | null }
  | { readonly name: 'sending'; readonly who: Identified; readonly pending: Pending }
  | {
      readonly name: 'not-confirmed';
      readonly who: Identified;
      readonly pending: Pending;
      /** Why the last retry could not settle it, when known. */
      readonly note: string | null;
    }
  | { readonly name: 'not-recorded'; readonly message: string }
  | { readonly name: 'done'; readonly title: string; readonly lines: readonly string[] };

const PAD: Screen = { name: 'pad', step: 'number', number: '', pin: '', error: null, busy: false };

function padWith(error: string | null): Screen {
  return { ...PAD, error } as Screen;
}

function whoFrom(response: KioskIdentifyResponse): Identified {
  return {
    token: response.interactionToken,
    displayName: response.displayName,
    state: response.state,
    categories: response.actions,
    choices: response.presenceChoices,
  };
}

export function KioskApp() {
  const [screen, setScreen] = useState<Screen>({ name: 'loading' });
  const [client, setClient] = useState<KioskClient | null>(null);
  const [offline, setOffline] = useState(false);
  /** Server time minus device time, from the last heartbeat (display only). */
  const clockOffsetMs = useRef(0);
  const [now, setNow] = useState<Date | null>(null);
  const lastTouch = useRef(0);
  /** The screen as last rendered, for callbacks that leave an interaction. */
  const current = useRef<Screen>(screen);
  useEffect(() => {
    current.current = screen;
  }, [screen]);

  /** Close the current interaction token on the server, if any (best effort). */
  const leaveInteraction = useCallback(() => {
    const s = current.current;
    if (
      client &&
      (s.name === 'confirm-identity' ||
        s.name === 'actions' ||
        s.name === 'not-confirmed' ||
        s.name === 'sending')
    ) {
      void client.endInteraction(s.who.token);
    }
  }, [client]);

  // ---- Device bootstrap and heartbeat -------------------------------------------------------
  const heartbeat = useCallback(
    async (c: KioskClient): Promise<void> => {
      const outcome = await c.heartbeat(KIOSK_APP_VERSION, new Date());
      if (outcome.kind === 'ok') {
        setOffline(false);
        clockOffsetMs.current = Date.parse(outcome.data.serverTime) - Date.now();
        if (outcome.data.status === 'SUSPENDED') {
          leaveInteraction();
          setScreen({ name: 'not-registered', suspended: true });
        } else {
          setScreen((s) => (s.name === 'not-registered' || s.name === 'loading' ? PAD : s));
        }
      } else if (outcome.kind === 'refused' && isDeviceRefusal(outcome.code)) {
        leaveInteraction();
        setScreen({ name: 'not-registered', suspended: outcome.code === 'DEVICE_SUSPENDED' });
      } else if (outcome.kind === 'refused') {
        // Throttled or similar: keep the current screen; the next heartbeat tries again.
        setScreen((s) => (s.name === 'loading' ? PAD : s));
      } else {
        setOffline(true);
        setScreen((s) => (s.name === 'loading' ? PAD : s));
      }
    },
    [leaveInteraction],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (
        typeof window === 'undefined' ||
        !window.isSecureContext ||
        !globalThis.crypto?.subtle ||
        typeof indexedDB === 'undefined'
      ) {
        if (!cancelled) setScreen({ name: 'unsupported' });
        return;
      }
      const credential = await loadCredential().catch(() => undefined);
      if (cancelled) return;
      if (credential === undefined) {
        setScreen({ name: 'unsupported' });
        return;
      }
      if (!credential) {
        setScreen({ name: 'enroll', error: null, busy: false });
        return;
      }
      setClient(new KioskClient(credential));
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // ---- Tablet reliability (B2): keep the device key's storage and keep the screen on ----------
  const [storage, setStorage] = useState<StoragePersistence | 'unknown'>('unknown');
  const [wakeLock, setWakeLock] = useState<WakeLockStatus | 'off'>('off');
  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    void requestStoragePersistence().then((result) => {
      if (!cancelled) setStorage(result);
    });
    const lock = new ScreenWakeLock({ onChange: (status) => !cancelled && setWakeLock(status) });
    lock.start();
    return () => {
      cancelled = true;
      void lock.stop();
      setWakeLock('off');
    };
  }, [client]);

  useEffect(() => {
    if (!client) return;
    const run = () => void heartbeat(client);
    const first = setTimeout(run, 0);
    const timer = setInterval(run, KIOSK_HEARTBEAT_INTERVAL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [client, heartbeat]);

  // Installable kiosk (IOK Attendance PWA): network-only service worker, /kiosk scope only.
  useEffect(() => {
    void registerKioskServiceWorker();
  }, []);

  useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  // ---- Clock (server-corrected when a heartbeat succeeded) -----------------------------------
  useEffect(() => {
    const update = () => setNow(new Date(Date.now() + clockOffsetMs.current));
    const first = setTimeout(update, 0);
    const timer = setInterval(update, 1_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, []);

  // ---- Leaving an interaction: forget everything, close the token (best effort) --------------
  const reset = useCallback(
    (error: string | null = null) => {
      leaveInteraction();
      setScreen(padWith(error));
    },
    [leaveInteraction],
  );

  // ---- Inactivity and confirmation timers ----------------------------------------------------
  useEffect(() => {
    const touch = () => {
      lastTouch.current = Date.now();
    };
    window.addEventListener('pointerdown', touch, true);
    window.addEventListener('keydown', touch, true);
    return () => {
      window.removeEventListener('pointerdown', touch, true);
      window.removeEventListener('keydown', touch, true);
    };
  }, []);

  const idleWatched =
    screen.name === 'confirm-identity' ||
    screen.name === 'actions' ||
    screen.name === 'not-confirmed' ||
    screen.name === 'not-recorded' ||
    (screen.name === 'pad' && !screen.busy && (screen.number !== '' || screen.error !== null));

  // FRONTEND-AND-UX §4.5: the timeout announces "Returning to start" and any touch extends it.
  const [idleWarning, setIdleWarning] = useState(false);
  useEffect(() => {
    if (!idleWatched) return;
    lastTouch.current = Date.now();
    const timer = setInterval(() => {
      const idle = Date.now() - lastTouch.current;
      setIdleWarning(idle >= IDLE_RESET_MS - IDLE_WARNING_MS);
      if (idle >= IDLE_RESET_MS) {
        setIdleWarning(false);
        reset();
      }
    }, 500);
    return () => {
      clearInterval(timer);
      setIdleWarning(false);
    };
  }, [idleWatched, screen.name, reset]);

  useEffect(() => {
    if (screen.name !== 'done') return;
    const timer = setTimeout(() => setScreen(PAD), CONFIRMATION_RESET_MS);
    return () => clearTimeout(timer);
  }, [screen]);

  // ---- Enrollment ----------------------------------------------------------------------------
  const submitEnrollment = useCallback(async (code: string) => {
    setScreen({ name: 'enroll', error: null, busy: true });
    try {
      const key = await generateDeviceKey();
      const outcome = await enroll(code, key.spki, KIOSK_APP_VERSION);
      if (outcome.kind !== 'ok') {
        setScreen({
          name: 'enroll',
          busy: false,
          error:
            outcome.kind === 'refused'
              ? outcome.code === 'KIOSK_THROTTLED'
                ? 'Too many attempts. Please wait before trying again.'
                : 'This code was not accepted. Check it, or ask for a new code.'
              : 'The server could not be reached. Please try again.',
        });
        return;
      }
      const credential = {
        deviceId: outcome.data.deviceId,
        credentialVersion: outcome.data.credentialVersion,
        privateKey: key.privateKey,
      };
      await saveCredential(credential);
      setClient(new KioskClient(credential));
      setScreen(PAD);
    } catch {
      setScreen({
        name: 'enroll',
        busy: false,
        error: 'This device could not be set up. Please try again.',
      });
    }
  }, []);

  const forgetDevice = useCallback(async () => {
    try {
      await clearCredential();
    } finally {
      setClient(null);
      setScreen({ name: 'enroll', error: null, busy: false });
    }
  }, []);

  // ---- Identification ------------------------------------------------------------------------
  const identify = useCallback(
    async (number: string, pin: string) => {
      if (!client) return;
      setScreen({ name: 'pad', step: 'pin', number, pin, error: null, busy: true });
      const outcome = await client.identify(number, pin);
      if (outcome.kind === 'ok') {
        setOffline(false);
        setScreen({ name: 'confirm-identity', who: whoFrom(outcome.data) });
        return;
      }
      if (outcome.kind === 'refused') {
        if (isDeviceRefusal(outcome.code)) {
          setScreen({ name: 'not-registered', suspended: outcome.code === 'DEVICE_SUSPENDED' });
          return;
        }
        setScreen(padWith(refusalMessage(outcome.code)));
        return;
      }
      setOffline(true);
      setScreen(
        padWith('The server could not be reached. Attendance cannot be recorded right now.'),
      );
    },
    [client],
  );

  // ---- Capture -------------------------------------------------------------------------------
  const settle = useCallback(
    (
      who: Identified,
      pending: Pending,
      outcome: KioskOutcome<KioskCaptureResponse>,
      retry: boolean,
    ) => {
      if (outcome.kind === 'ok') {
        setOffline(false);
        const text = confirmationOf(pending, outcome.data, outcome.replayed);
        setScreen({ name: 'done', title: text.title, lines: text.lines });
        if (client) void client.endInteraction(who.token);
        return;
      }
      if (outcome.kind === 'refused' && retry && !isFinalAfterReplay(outcome.code)) {
        // Refused before the server looked for the first attempt's result (throttling, a rate
        // limit, a device refusal): the first attempt may still have been recorded. Never say
        // "Not recorded" here (P4-D8).
        setScreen({
          name: 'not-confirmed',
          who,
          pending,
          note: isDeviceRefusal(outcome.code)
            ? 'This device can no longer check it. Please ask a supervisor to check your record for today.'
            : 'It could not be checked just now. Please wait a moment and try again.',
        });
        return;
      }
      if (outcome.kind === 'refused') {
        if (isDeviceRefusal(outcome.code)) {
          setScreen({ name: 'not-registered', suspended: outcome.code === 'DEVICE_SUSPENDED' });
          return;
        }
        if (outcome.code === 'INTERACTION_EXPIRED') {
          setScreen(padWith(refusalMessage(outcome.code)));
          return;
        }
        if (isStateConflict(outcome.code) && outcome.attendanceState) {
          setScreen({
            name: 'actions',
            who: { ...who, state: outcome.attendanceState },
            error: `${refusalMessage(outcome.code)} Nothing new was recorded.`,
          });
          return;
        }
        if (client) void client.endInteraction(who.token);
        setScreen({
          name: 'not-recorded',
          message: `Not recorded. ${refusalMessage(outcome.code)}`,
        });
        return;
      }
      if (outcome.kind === 'unreachable' && !retry) {
        // Nothing was sent: a definite "Not recorded" (P4-D8, no offline queue).
        setOffline(true);
        if (client) void client.endInteraction(who.token);
        setScreen({
          name: 'not-recorded',
          message: 'Not recorded. The server could not be reached. Please try again later.',
        });
        return;
      }
      // No definite answer (or a retry that could not be sent): the first attempt may have been
      // recorded. Only a retry with the same key can tell (it replays a committed result).
      setOffline(true);
      setScreen({ name: 'not-confirmed', who, pending, note: null });
    },
    [client],
  );

  const send = useCallback(
    async (who: Identified, pending: Pending, retry: boolean) => {
      if (!client) return;
      setScreen({ name: 'sending', who, pending });
      const outcome = await client.capture(who.token, pending.body);
      settle(who, pending, outcome, retry);
    },
    [client, settle],
  );

  const start = useCallback(
    (who: Identified, action: KioskCaptureAction, label: string, occurrenceId?: string | null) => {
      const body = captureBody({
        idempotencyKey: crypto.randomUUID(),
        action,
        clientTime: new Date().toISOString(),
        ...(action === 'PRESENCE_CONFIRM' ? { occurrenceId: occurrenceId ?? null } : {}),
      });
      void send(who, { action, label, body }, false);
    },
    [send],
  );

  // ---- Render ---------------------------------------------------------------------------------
  return (
    <div
      className="flex min-h-dvh flex-col bg-canvas text-[20px] text-ink"
      data-storage-persistence={storage}
      data-wake-lock={wakeLock}
    >
      <header className="flex items-center justify-between border-b border-line bg-surface px-6 py-4">
        <span className="flex items-center gap-3">
          <span
            aria-hidden
            className="inline-flex size-11 items-center justify-center rounded-lg bg-brand-700 text-[15px] font-bold tracking-wide text-white"
          >
            IOK
          </span>
          <span className="text-[22px] font-semibold">Attendance</span>
        </span>
        <time className="text-[24px] font-semibold tabular-nums">
          {now
            ? now.toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit', hour12: false })
            : ''}
        </time>
      </header>
      {offline ? (
        <div
          role="status"
          className="flex items-center justify-center gap-3 bg-warning-50 px-6 py-3 font-semibold text-warning-700"
        >
          <WifiOff aria-hidden className="size-6" />
          No connection. Attendance cannot be recorded until the connection returns.
        </div>
      ) : null}
      {idleWarning ? (
        <div role="status" className="bg-info-50 px-6 py-3 text-center font-semibold text-info-700">
          Returning to start. Touch the screen to continue.
        </div>
      ) : null}
      <main className="flex flex-1 flex-col items-center justify-center px-6 py-6">
        <Body
          screen={screen}
          now={now ?? new Date(0)}
          onEnroll={(code) => void submitEnrollment(code)}
          onForget={() => void forgetDevice()}
          onCheckAgain={() => {
            if (client) void heartbeat(client);
          }}
          onPadChange={(step, number, pin) =>
            setScreen({ name: 'pad', step, number, pin, error: null, busy: false })
          }
          onIdentify={(number, pin) => void identify(number, pin)}
          onRefuseNumber={() => setScreen(padWith(refusalMessage('KIOSK_IDENTIFICATION_FAILED')))}
          onConfirmIdentity={(who) => setScreen({ name: 'actions', who, error: null })}
          onReset={() => reset()}
          onAction={start}
          onRetry={(who, pending) => void send(who, pending, true)}
          onDone={() => setScreen(PAD)}
        />
      </main>
    </div>
  );
}

const big =
  'flex min-h-16 w-full items-center justify-center rounded-card px-6 py-4 text-[24px] font-semibold outline-none focus-visible:ring-4 focus-visible:ring-focus focus-visible:ring-offset-2 disabled:opacity-50';
const primary = `${big} bg-brand-700 text-white active:bg-brand-800`;
const secondary = `${big} border-2 border-brand-700 bg-surface text-brand-800 active:bg-brand-50`;
const quiet = `${big} border border-line-strong bg-surface text-ink active:bg-surface-muted`;

function Alert({ children }: { children: string }) {
  return (
    <p
      role="alert"
      className="flex items-center gap-3 rounded-card border border-danger-600 bg-danger-50 px-5 py-4 font-semibold text-danger-700"
    >
      <CircleAlert aria-hidden className="size-7 shrink-0" />
      {children}
    </p>
  );
}

function Body({
  screen,
  now,
  onEnroll,
  onForget,
  onCheckAgain,
  onPadChange,
  onRefuseNumber,
  onIdentify,
  onConfirmIdentity,
  onReset,
  onAction,
  onRetry,
  onDone,
}: {
  screen: Screen;
  now: Date;
  onEnroll: (code: string) => void;
  onForget: () => void;
  onCheckAgain: () => void;
  onPadChange: (step: 'number' | 'pin', number: string, pin: string) => void;
  /** A 5–10 digit entry that is not a valid employee ID (all zeros) on Next: the generic refusal. Shorter entries cannot reach Next. */
  onRefuseNumber: () => void;
  onIdentify: (number: string, pin: string) => void;
  onConfirmIdentity: (who: Identified) => void;
  onReset: () => void;
  onAction: (
    who: Identified,
    action: KioskCaptureAction,
    label: string,
    occurrenceId?: string | null,
  ) => void;
  onRetry: (who: Identified, pending: Pending) => void;
  onDone: () => void;
}) {
  switch (screen.name) {
    case 'loading':
      return (
        <p role="status" className="text-[24px] text-ink-muted">
          Starting…
        </p>
      );
    case 'unsupported':
      return (
        <Panel title="This browser cannot be used for attendance">
          <p>
            The kiosk needs a secure (HTTPS) page with device storage and cryptography enabled.
            Please contact the administrator.
          </p>
        </Panel>
      );
    case 'enroll':
      return <EnrollForm error={screen.error} busy={screen.busy} onSubmit={onEnroll} />;
    case 'not-registered':
      return (
        <NotRegistered
          suspended={screen.suspended}
          onCheckAgain={onCheckAgain}
          onForget={onForget}
        />
      );
    case 'pad': {
      const isNumber = screen.step === 'number';
      return (
        <div className="flex w-full flex-col items-center gap-6">
          {screen.error ? (
            <div className="w-full max-w-md">
              <Alert>{screen.error}</Alert>
            </div>
          ) : null}
          {isNumber ? (
            <PinPad
              key="number"
              label="Enter your employee ID"
              value={screen.number}
              length={EMPLOYEE_ID_MAX_DIGITS}
              minLength={EMPLOYEE_ID_MIN_DIGITS}
              masked={false}
              onChange={(v) => onPadChange('number', v, '')}
              onSubmit={() => {
                // ID-1: 5 to 10 digits, not all zeros; never advances by itself (an explicit Next
                // press). An invalid entry gets the same generic refusal as an unknown ID.
                if (EMPLOYEE_ID_PATTERN.test(screen.number)) {
                  onPadChange('pin', screen.number, '');
                } else {
                  onRefuseNumber();
                }
              }}
              submitLabel="Next"
            />
          ) : (
            <>
              <PinPad
                key="pin"
                label="Enter your PIN"
                value={screen.pin}
                length={KIOSK_PIN_MAX_DIGITS}
                minLength={KIOSK_PIN_MIN_DIGITS}
                masked
                disabled={screen.busy}
                onChange={(v) => onPadChange('pin', screen.number, v)}
                onSubmit={() => {
                  if (KIOSK_PIN_PATTERN.test(screen.pin)) onIdentify(screen.number, screen.pin);
                }}
                submitLabel="Confirm"
              />
              {screen.busy ? (
                <p role="status" className="text-ink-muted">
                  Checking…
                </p>
              ) : (
                <button type="button" className={cx(quiet, 'max-w-sm')} onClick={onReset}>
                  Start again
                </button>
              )}
            </>
          )}
        </div>
      );
    }
    case 'confirm-identity':
      return (
        <Panel title="Is this you?">
          <p className="text-center text-[40px] font-bold">{screen.who.displayName}</p>
          <div className="mt-8 grid gap-4">
            <button type="button" className={primary} onClick={() => onConfirmIdentity(screen.who)}>
              Yes, it&apos;s me
            </button>
            <button type="button" className={quiet} onClick={onReset}>
              Not me
            </button>
          </div>
        </Panel>
      );
    case 'actions':
      return (
        <ActionScreen
          who={screen.who}
          error={screen.error}
          now={now}
          onAction={onAction}
          onReset={onReset}
        />
      );
    case 'sending':
      return (
        <Panel title={screen.pending.label}>
          <p role="status" className="text-center text-[28px] text-ink-muted">
            Sending… please wait.
          </p>
        </Panel>
      );
    case 'not-confirmed':
      return (
        <Panel title="Not confirmed">
          <Alert>Not confirmed — please tap Try again.</Alert>
          {screen.note ? <p className="mt-4 font-semibold">{screen.note}</p> : null}
          <p className="mt-4 text-ink-muted">
            We did not get an answer. Trying again is safe: if it was already recorded, you will see
            that, and it will not be recorded twice.
          </p>
          <div className="mt-6 grid gap-4">
            <button
              type="button"
              className={primary}
              onClick={() => onRetry(screen.who, screen.pending)}
            >
              Try again
            </button>
            <button type="button" className={quiet} onClick={onReset}>
              Cancel
            </button>
          </div>
        </Panel>
      );
    case 'not-recorded':
      return (
        <Panel title="Not recorded">
          <Alert>{screen.message}</Alert>
          <div className="mt-6">
            <button type="button" className={quiet} onClick={onReset}>
              Back to start
            </button>
          </div>
        </Panel>
      );
    case 'done':
      return (
        <Panel>
          <div role="status" className="flex flex-col items-center gap-4 text-center">
            <CheckCircle2 aria-hidden className="size-20 text-success-700" />
            <p className="text-[32px] font-bold">{screen.title}</p>
            {screen.lines.map((line) => (
              <p key={line} className="text-[22px] text-ink-muted">
                {line}
              </p>
            ))}
            <p className="mt-2 text-ink-muted">Returning to start…</p>
          </div>
          <div className="mt-6">
            <button type="button" className={quiet} onClick={onDone}>
              Done
            </button>
          </div>
        </Panel>
      );
  }
}

function Panel({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <section className="w-full max-w-xl rounded-card border border-line bg-surface p-8 shadow-card">
      {title ? <h1 className="mb-6 text-center text-[32px] font-bold">{title}</h1> : null}
      {children}
    </section>
  );
}

function NotRegistered({
  suspended,
  onCheckAgain,
  onForget,
}: {
  suspended: boolean;
  onCheckAgain: () => void;
  onForget: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  return (
    <Panel title="This device is not registered for attendance">
      <p className="text-center text-ink-muted">Please contact the administrator.</p>
      <div className="mt-8 grid gap-4">
        <button type="button" className={secondary} onClick={onCheckAgain}>
          Check again
        </button>
        {/* A suspended device keeps its key: an administrator can resume it. */}
        {suspended ? null : confirming ? (
          <div className="grid gap-3 rounded-card border border-line-strong p-4">
            <p>
              Remove this device&apos;s key and set it up with a new enrollment code? Only an
              administrator can provide a code.
            </p>
            <button type="button" className={secondary} onClick={onForget}>
              Remove and set up again
            </button>
            <button type="button" className={quiet} onClick={() => setConfirming(false)}>
              Keep this device as it is
            </button>
          </div>
        ) : (
          <button type="button" className={quiet} onClick={() => setConfirming(true)}>
            Set up with a new code
          </button>
        )}
      </div>
    </Panel>
  );
}

const CODE_CHARS = new RegExp(`[^${KIOSK_CODE_ALPHABET}]`, 'g');

function EnrollForm({
  error,
  busy,
  onSubmit,
}: {
  error: string | null;
  busy: boolean;
  onSubmit: (code: string) => void;
}) {
  const [code, setCode] = useState('');
  const valid = code.length === KIOSK_CODE_LENGTH;
  return (
    <Panel title="Set up this attendance kiosk">
      <form
        className="grid gap-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && !busy) onSubmit(code);
        }}
      >
        <p className="text-ink-muted">
          Enter the {KIOSK_CODE_LENGTH}-character enrollment code from the administrator. It expires
          15 minutes after it was created.
        </p>
        <label className="grid gap-2 font-semibold" htmlFor="kiosk-enrollment-code">
          Enrollment code
          <input
            id="kiosk-enrollment-code"
            name="enrollment-code"
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            inputMode="text"
            maxLength={KIOSK_CODE_LENGTH + 4}
            value={code}
            disabled={busy}
            onChange={(e) =>
              setCode(
                e.target.value.toUpperCase().replace(CODE_CHARS, '').slice(0, KIOSK_CODE_LENGTH),
              )
            }
            className="h-16 rounded-control border-2 border-line-strong bg-surface px-4 font-mono text-[28px] tracking-[0.3em] outline-none focus-visible:border-brand-700 focus-visible:ring-4 focus-visible:ring-focus"
          />
        </label>
        {error ? <Alert>{error}</Alert> : null}
        <button type="submit" className={primary} disabled={!valid || busy}>
          {busy ? 'Setting up…' : 'Set up'}
        </button>
      </form>
    </Panel>
  );
}

function ActionScreen({
  who,
  error,
  now,
  onAction,
  onReset,
}: {
  who: Identified;
  error: string | null;
  now: Date;
  onAction: (
    who: Identified,
    action: KioskCaptureAction,
    label: string,
    occurrenceId?: string | null,
  ) => void;
  onReset: () => void;
}) {
  const actions = offeredActions(who.state, who.categories);
  const presence = presenceOffered(who.categories);
  return (
    <div className="grid w-full max-w-5xl gap-6 landscape:grid-cols-2">
      <section className="flex flex-col gap-4 rounded-card border border-line bg-surface p-6 shadow-card">
        <div>
          <h1 className="text-[32px] font-bold">{who.displayName}</h1>
          <p className="mt-1 text-[22px] text-ink-muted">{stateSummary(who.state, now)}</p>
        </div>
        {error ? <Alert>{error}</Alert> : null}
        {actions.length === 0 && !presence ? (
          <p className="text-ink-muted">
            There is nothing you can record on this device. Please speak to your supervisor.
          </p>
        ) : null}
        {actions.map((a) => (
          <div key={a.action} className="grid gap-1">
            <button
              type="button"
              className={a.tone === 'primary' ? primary : secondary}
              onClick={() => onAction(who, a.action, a.label)}
            >
              {a.label}
            </button>
            {a.note ? <p className="text-[20px] text-ink-muted">{a.note}</p> : null}
          </div>
        ))}
        <button type="button" className={cx(quiet, 'mt-auto')} onClick={onReset}>
          Not me / Cancel
        </button>
      </section>
      {presence ? (
        <section className="flex max-h-[70dvh] flex-col gap-3 rounded-card border border-line bg-surface p-6 shadow-card">
          <h2 className="text-[26px] font-bold">Confirm a responsibility</h2>
          {who.choices.length === 0 ? (
            <p className="text-ink-muted">No scheduled responsibility to confirm right now.</p>
          ) : null}
          <ul className="grid gap-3 overflow-y-auto">
            {who.choices.map((c) => {
              const label = presenceLabel(c);
              return (
                <li key={c.occurrenceId}>
                  <button
                    type="button"
                    className={cx(secondary, 'justify-between text-left')}
                    onClick={() => onAction(who, 'PRESENCE_CONFIRM', label, c.occurrenceId)}
                  >
                    <span>{label}</span>
                    <span className="tabular-nums">{formatTime(c.startAt, now)}</span>
                  </button>
                  {c.alreadyCovered ? (
                    <p
                      className="mt-1 text-[20px] font-semibold text-success-700"
                      data-testid="presence-already-covered"
                    >
                      Already covered by your clock-in. No need to confirm.
                    </p>
                  ) : null}
                  {c.withinWindow ? null : (
                    <p className="mt-1 text-[20px] text-ink-muted">
                      Outside the usual time: it will be recorded for review.
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
          <button
            type="button"
            className={quiet}
            onClick={() => onAction(who, 'PRESENCE_CONFIRM', 'Presence', null)}
          >
            Not listed: record my presence for review
          </button>
        </section>
      ) : null}
    </div>
  );
}
