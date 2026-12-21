import {
  AlertTriangle,
  CheckCircle2,
  FilePen,
  History,
  KeyRound,
  ListChecks,
  Search,
  SlidersHorizontal,
  Table2,
  Tablet,
  Users,
  UsersRound,
} from 'lucide-react';
import Link from 'next/link';
import { Alert } from '@/components/ui/alert';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading } from '@/components/ui/feedback';

const LINK =
  'inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus';

/**
 * Attendance landing (Phase 4.8 F1–F6-MVP). Links to the daily list, timesheets, the Person-day
 * view, the review queues and settings. Nothing here counts attendance: the dashboard is a later
 * batch. People are also opened from the directory or My Team.
 */
export function AttendanceHome({
  timesheets,
  directory,
  team,
  corrections,
  policies,
  kiosks,
  pins,
}: {
  /** Organization-wide or program attendance readers (the API decides). */
  timesheets: boolean;
  directory: boolean;
  team: boolean;
  corrections: boolean;
  /** Organization-wide attendance readers and policy managers (the API decides). */
  policies: boolean;
  /** Organization-wide kiosks.manage (the API decides). */
  kiosks: boolean;
  /** attendance.manage_pins at any non-self scope (the API decides each Person). */
  pins: boolean;
}) {
  return (
    <div className="space-y-5">
      <PageHeading
        title="Attendance"
        description="Review one person's attendance for a day: clocked time, breaks, presence confirmations and anything that needs attention."
      />
      <Card>
        <CardHeader
          title="Daily attendance and timesheets"
          description="Everyone your access covers for one day, and calculated time over a week or a custom range."
        />
        <CardBody className="flex flex-wrap gap-2">
          <Link href="/attendance/daily" className={LINK}>
            <ListChecks aria-hidden className="size-4" />
            Daily attendance
          </Link>
          {timesheets ? (
            <Link href="/attendance/timesheets" className={LINK}>
              <Table2 aria-hidden className="size-4" />
              Program timesheets
            </Link>
          ) : null}
        </CardBody>
      </Card>
      <Card>
        <CardHeader
          title="Open a person's attendance"
          description="Choose a person, then select View attendance on their profile."
        />
        <CardBody className="flex flex-wrap gap-2">
          {directory ? (
            <Link href="/workforce" className={LINK}>
              <Users aria-hidden className="size-4" />
              Workforce directory
            </Link>
          ) : null}
          {team ? (
            <Link href="/team" className={LINK}>
              <UsersRound aria-hidden className="size-4" />
              My team
            </Link>
          ) : null}
          {!directory && !team ? (
            <p className="text-sm text-ink-muted">
              Your access does not include the people lists. Ask an administrator for a link to the
              person you need.
            </p>
          ) : null}
        </CardBody>
      </Card>
      <Card>
        <CardHeader
          title="Review"
          description="Records that need attention, and approval decisions."
        />
        <CardBody className="flex flex-wrap gap-2">
          <Link href="/attendance/exceptions" className={LINK}>
            <AlertTriangle aria-hidden className="size-4" />
            Exceptions
          </Link>
          {corrections ? (
            <Link href="/attendance/correction-requests" className={LINK}>
              <FilePen aria-hidden className="size-4" />
              Correction requests
            </Link>
          ) : null}
          <Link href="/attendance/approvals" className={LINK}>
            <CheckCircle2 aria-hidden className="size-4" />
            Approvals
          </Link>
        </CardBody>
      </Card>
      <Card>
        <CardHeader
          title="Settings"
          description="Attendance policies, where they apply, and changes applied to past days."
        />
        <CardBody className="flex flex-wrap gap-2">
          {policies ? (
            <>
              <Link href="/attendance/policies" className={LINK}>
                <SlidersHorizontal aria-hidden className="size-4" />
                Policies
              </Link>
              <Link href="/attendance/recalculations" className={LINK}>
                <History aria-hidden className="size-4" />
                Recalculations
              </Link>
            </>
          ) : null}
          <Link href="/attendance/policies/effective" className={LINK}>
            <Search aria-hidden className="size-4" />
            Effective policy
          </Link>
        </CardBody>
      </Card>
      {kiosks || pins ? (
        <Card>
          <CardHeader
            title="Kiosks and PINs"
            description="Tablets for on-site attendance, and the numbers and PINs people use at them."
          />
          <CardBody className="flex flex-wrap gap-2">
            {kiosks ? (
              <Link href="/attendance/kiosks" className={LINK}>
                <Tablet aria-hidden className="size-4" />
                Kiosk devices
              </Link>
            ) : null}
            {pins ? (
              <Link href="/attendance/pins" className={LINK}>
                <KeyRound aria-hidden className="size-4" />
                Kiosk PINs
              </Link>
            ) : null}
          </CardBody>
        </Card>
      ) : null}
      <Alert tone="info" title="Coming later">
        The attendance dashboard will appear here in a later release.
      </Alert>
    </div>
  );
}
