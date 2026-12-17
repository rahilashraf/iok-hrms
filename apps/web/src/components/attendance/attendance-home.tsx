import { Users, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { Alert } from '@/components/ui/alert';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading } from '@/components/ui/feedback';

const LINK =
  'inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus';

/**
 * Attendance landing (Phase 4.8 F1). Only the Person-day view exists so far: the daily list,
 * timesheets and dashboard need read APIs that are not built yet (G1, batch A1), so nothing here
 * pretends to list or count attendance. People are opened from the directory or My Team.
 */
export function AttendanceHome({ directory, team }: { directory: boolean; team: boolean }) {
  return (
    <div className="space-y-5">
      <PageHeading
        title="Attendance"
        description="Review one person's attendance for a day: clocked time, breaks, presence confirmations and anything that needs attention."
      />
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
      <Alert tone="info" title="Coming later">
        Daily attendance lists, timesheets, the attendance dashboard, exception queues and approvals
        will appear here in later releases.
      </Alert>
    </div>
  );
}
