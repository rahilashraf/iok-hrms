'use client';

import {
  KIOSK_ROUTES,
  KIOSK_SELF_SET_PIN_PATTERN,
  MFA_ROUTES,
  mfaStatusResponseSchema,
  setOwnPinResponseSchema,
  type SetOwnPinResponse,
  trivialPinReason,
} from '@iok/contracts';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { ApiErrorAlert, retryText } from '@/components/auth/api-error-alert';
import { CodeField } from '@/components/auth/code-field';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Field, PasswordField } from '@/components/ui/field';
import { PageHeading } from '@/components/ui/feedback';
import { type ApiError, apiRequest, authRedirectFor } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { toApiError } from '@/lib/use-api';
import { fieldErrorsOf } from '@/lib/workforce';

const digits = (value: string) => value.replace(/\D/g, '').slice(0, 6);

/**
 * PIN inputs are masked text, not `type="password"`: with a current-password field above them a
 * browser would treat the form as a password change and offer to save the PIN as the account's
 * password. Password managers are asked to ignore them.
 */
export const PIN_INPUT = {
  type: 'text',
  inputMode: 'numeric',
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'none',
  'data-1p-ignore': 'true',
  'data-lpignore': 'true',
  'data-form-type': 'other',
  // Masks the digits like a password field (supported by current Chromium, Safari and Firefox).
  className: '[&_input]:[-webkit-text-security:disc]',
} as const;

/** Whether the account has an authenticator (the API's MFA status; false when unknown). */
async function enrolledInMfa(): Promise<boolean> {
  try {
    const res = await apiRequest(MFA_ROUTES.status, { schema: mfaStatusResponseSchema });
    return res.data.enrolled;
  } catch {
    return false;
  }
}

/**
 * Kiosk PIN self-service (FRONTEND-AND-UX §3; P4-D4; `POST /me/attendance/pin`). The current
 * password and a fresh authenticator code are verified by the API in the same request (step-up);
 * a signed-in session alone is not enough. The PIN is used only for this one request: it is never
 * stored (no browser storage, no URL, no logs), the form is cleared after every attempt, and the
 * API never returns it. The client-side rule check is a hint only; the API decides.
 */
export function KioskPinForm() {
  const router = useRouter();
  const { csrfToken } = useSession();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [pin, setPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [done, setDone] = useState<SetOwnPinResponse | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const next: Record<string, string> = {};
    if (!password) next.currentPassword = 'Enter your current password.';
    if (!/^\d{6}$/.test(code))
      next.totpCode = 'Enter the 6-digit code from your authenticator app.';
    // A self-set PIN stays six digits (4- and 5-digit PINs are set only by an Owner).
    const rule = KIOSK_SELF_SET_PIN_PATTERN.test(pin)
      ? trivialPinReason(pin, null)
      : 'must be six digits';
    if (rule) next.newPin = `The PIN ${rule}.`;
    if (!next.newPin && confirm !== pin) next.confirmPin = 'The two PINs do not match.';
    setErrors(next);
    setError(null);
    setDone(null);
    if (Object.keys(next).length > 0) return;
    setBusy(true);
    try {
      const res = await apiRequest(KIOSK_ROUTES.myPin, {
        method: 'POST',
        body: { currentPassword: password, totpCode: code, newPin: pin },
        csrfToken,
        schema: setOwnPinResponseSchema,
      });
      setDone(res.data);
    } catch (err) {
      const apiError = toApiError(err);
      if (apiError.sessionEnded) {
        router.replace('/login?reason=expired');
        return;
      }
      // MFA_REQUIRED has two causes: the step-up refusal for an account with no authenticator
      // (shown with the API's explanation), or a session that has not proved its second factor
      // (the shared handling: sign in again). The MFA status read tells them apart.
      if (apiError.mfaRequired && (await enrolledInMfa())) {
        router.replace(authRedirectFor(apiError) ?? '/login?reason=mfa');
        return;
      }
      setError(apiError);
    } finally {
      // Never keep secrets after an attempt: the person retypes them.
      setPassword('');
      setCode('');
      setPin('');
      setConfirm('');
      setBusy(false);
    }
  };

  const apiFields = fieldErrorsOf(error, ['currentPassword', 'totpCode', 'newPin']);
  const pinRule = pin.length === 6 ? trivialPinReason(pin, null) : null;

  return (
    <div className="space-y-5">
      <PageHeading
        title="Kiosk PIN"
        description="Set or change the 6-digit PIN you use with your employee ID at an attendance kiosk."
      />
      <Card>
        <CardHeader
          title="Set a new PIN"
          description="For your security, confirm it is you with your password and an authenticator code."
        />
        <CardBody>
          <form noValidate onSubmit={(e) => void submit(e)} className="max-w-md space-y-4">
            {done ? (
              <Alert tone="success" title="Your kiosk PIN was changed">
                Use it with employee ID {done.attendanceNumber}. Changed{' '}
                {formatDateTime(done.pinSetAt)}.
              </Alert>
            ) : null}
            {error ? <PinError error={error} /> : null}
            <Alert tone="info" title="PIN rules">
              <ul className="ml-4 list-disc">
                <li>Exactly 6 digits.</li>
                <li>Not one digit repeated (like 111111).</li>
                <li>Not a run of digits (like 123456 or 654321).</li>
                <li>Must not repeat your employee ID.</li>
                <li>Do not share your PIN. Staff will never ask for it.</li>
              </ul>
            </Alert>
            <PasswordField
              label="Current password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              error={errors.currentPassword ?? apiFields.currentPassword}
              required
            />
            <CodeField
              label="Authenticator code"
              value={code}
              onChange={setCode}
              error={errors.totpCode ?? apiFields.totpCode}
            />
            <Field
              label="New PIN"
              {...PIN_INPUT}
              maxLength={6}
              spellCheck={false}
              value={pin}
              onChange={(e) => setPin(digits(e.target.value))}
              hint={pinRule ? `This PIN ${pinRule}.` : undefined}
              error={errors.newPin ?? apiFields.newPin}
              required
            />
            <Field
              label="Confirm new PIN"
              {...PIN_INPUT}
              maxLength={6}
              spellCheck={false}
              value={confirm}
              onChange={(e) => setConfirm(digits(e.target.value))}
              error={errors.confirmPin}
              required
            />
            <Button type="submit" loading={busy}>
              Save PIN
            </Button>
          </form>
        </CardBody>
      </Card>
    </div>
  );
}

function PinError({ error }: { error: ApiError }) {
  if (error.code === 'RATE_LIMITED') {
    return (
      <Alert tone="danger" title="Too many attempts">
        {retryText(error)}
      </Alert>
    );
  }
  if (error.code === 'MFA_REQUIRED') {
    return (
      <Alert tone="warning" title="An authenticator app is needed">
        {error.detail} If you have not set one up, ask an administrator.
      </Alert>
    );
  }
  if (error.code === 'ATTENDANCE_NUMBER_REQUIRED') {
    return (
      <Alert tone="warning" title="No employee ID yet">
        You need an employee ID before you can set a PIN. Ask someone who manages workforce profiles
        to assign one.
      </Alert>
    );
  }
  if (error.code === 'NOT_FOUND') {
    return (
      <Alert tone="warning" title="No attendance record to update">
        {error.detail} Ask an administrator to link your account and assign an employee ID.
      </Alert>
    );
  }
  return <ApiErrorAlert error={error} title="Your PIN was not changed" />;
}
