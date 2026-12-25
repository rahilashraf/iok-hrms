/**
 * Local manual-UAT seed for IOK-HRMS (docs/MANUAL-UAT-LOCAL.md). Run by `scripts/uat/uat.sh`,
 * never in CI and never against anything but the local UAT database and a local API.
 *
 *   node --env-file=<UAT_HOME>/api.env e2e/uat/seed.ts seed            first seed (empty DB)
 *   node --env-file=<UAT_HOME>/api.env e2e/uat/seed.ts activity        sample attendance
 *   node --env-file=<UAT_HOME>/api.env e2e/uat/seed.ts code <email>    current TOTP code
 *   node --env-file=<UAT_HOME>/api.env e2e/uat/seed.ts reset-database  drop + recreate the UAT DB
 *
 * Everything goes through the real HTTP API as a signed-in user, so every validation,
 * authorization, idempotency and audit path is the production one. The single exception is the
 * first Owner, created by the official operator CLI (`bootstrap-owner`), exactly as on a new
 * installation; it has no HTTP endpoint by design. The database is only read (an emptiness check),
 * except by `reset-database`, which drops and recreates the guarded UAT database itself.
 *
 * Synthetic data only: invented names, example.test addresses. Passwords, PINs and
 * authenticator keys are generated here at random and written only to files under UAT_HOME
 * (mode 0600, directory 0700). Nothing secret is printed.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Secret, TOTP } from 'otpauth';
import pg from 'pg';
import { checkUatTargets, seedDecision } from './safety.ts';

// ---------------------------------------------------------------------------------------------
// Environment and files
// ---------------------------------------------------------------------------------------------

const TZ = 'America/Toronto';
const API_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../api');

function fail(message: string): never {
  process.stderr.write(`uat-seed: ${message}\n`);
  process.exit(1);
}

function log(message: string): void {
  process.stdout.write(`  - ${message}\n`);
}

const targets = checkUatTargets(process.env);
if (!targets.ok) {
  fail(`refusing to run:\n${targets.problems.map((p) => `    * ${p}`).join('\n')}`);
}
const DATABASE_URL = process.env.DATABASE_URL ?? '';
const API = (process.env.UAT_API_ORIGIN ?? '').replace(/\/$/, '');
const WEB = (process.env.UAT_WEB_ORIGIN ?? '').replace(/\/$/, '');
const HOME = process.env.UAT_HOME ?? '';
if (!isAbsolute(HOME)) fail('UAT_HOME must be an absolute path.');
const STATE_DIR = join(HOME, 'state');
const STATE_FILE = join(STATE_DIR, 'seed.json');
const CREDENTIALS_FILE = join(HOME, 'credentials.txt');

function writePrivate(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------------------------
// Dates (organization time zone)
// ---------------------------------------------------------------------------------------------

function localDate(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

function localTime(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday. */
function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** A Toronto wall-clock time on a date, as an ISO instant with its offset. */
function instant(date: string, hhmm: string): string {
  const guess = new Date(`${date}T${hhmm}:00Z`);
  const name =
    new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'longOffset' })
      .formatToParts(guess)
      .find((p) => p.type === 'timeZoneName')?.value ?? 'GMT-05:00';
  const offset = name === 'GMT' ? '+00:00' : name.replace('GMT', '');
  return new Date(`${date}T${hhmm}:00${offset}`).toISOString();
}

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------------------------

/** A random password (≥ 12 characters required; 24 here, mixed classes). */
function newPassword(): string {
  return `Uat-${randomBytes(15).toString('base64url')}-${randomBytes(2).toString('hex')}`;
}

/**
 * A TOTP "phone": each code is for a later time step than the last one used (the API refuses a
 * replayed step, so a code the tester has just used in the browser makes this wait up to 30 s).
 */
async function totpCode(account: StoredAccount): Promise<string> {
  if (!account.totpSecret) throw new Error(`${account.email} has no seeded authenticator`);
  for (;;) {
    const current = Math.floor(Date.now() / 30_000);
    const step = Math.max(current, (account.lastStep ?? 0) + 1);
    if (step <= current + 1) {
      account.lastStep = step;
      return new TOTP({ secret: Secret.fromBase32(account.totpSecret) }).generate({
        timestamp: step * 30_000,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

// ---------------------------------------------------------------------------------------------
// The HTTP client (as a browser would call the API: Origin, cookie, CSRF, Idempotency-Key)
// ---------------------------------------------------------------------------------------------

interface Session {
  cookie: string;
  csrf: string;
}

interface Problem {
  code?: string;
  title?: string;
  detail?: string;
}

const AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 (IOK UAT seed)';

class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(method: string, path: string, status: number, problem: Problem | null) {
    // Problem details only (never request bodies): no secret reaches the message.
    super(
      `${method} ${path} -> ${status} ${problem?.code ?? ''} ${problem?.detail ?? problem?.title ?? ''}`.trim(),
    );
    this.status = status;
    this.code = problem?.code;
  }
}

interface CallOptions {
  readonly key?: boolean;
  readonly expect?: readonly number[];
}

async function call<T>(
  session: Session | null,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  body?: unknown,
  options: CallOptions = {},
): Promise<{ status: number; body: T; response: Response }> {
  const headers = new Headers({ origin: WEB, 'user-agent': AGENT, accept: 'application/json' });
  if (body !== undefined) headers.set('content-type', 'application/json');
  if (session) {
    headers.set('cookie', session.cookie);
    if (method !== 'GET') headers.set('x-csrf-token', session.csrf);
  }
  if (options.key) headers.set('idempotency-key', randomUUID());
  const response = await fetch(`${API}/api/v1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  const expected = options.expect ?? [200, 201];
  if (!expected.includes(response.status)) {
    throw new ApiError(method, path.split('?')[0] ?? path, response.status, parsed as Problem);
  }
  return { status: response.status, body: parsed as T, response };
}

async function get<T>(session: Session, path: string): Promise<T> {
  return (await call<T>(session, 'GET', path)).body;
}

async function post<T>(
  session: Session | null,
  path: string,
  body: unknown,
  options: CallOptions = {},
): Promise<T> {
  return (await call<T>(session, 'POST', path, body, options)).body;
}

function sessionFrom(response: Response, csrf: string): Session {
  const cookie = response.headers
    .getSetCookie()
    .find((c) => /^(__Host-)?iok_session=/.test(c))
    ?.split(';')[0];
  if (!cookie) throw new Error('the API set no session cookie');
  return { cookie, csrf };
}

interface LoginBody {
  csrfToken?: string;
  mfaChallenge?: { token: string; purpose: 'VERIFY' | 'ENROLL' };
}

/**
 * Sign in through the real flow. An `ENROLL` challenge is completed with a new authenticator
 * whose key is stored for the tester (the account must allow seeded enrollment); `VERIFY` uses
 * the stored key.
 */
async function signIn(account: StoredAccount): Promise<Session> {
  const login = await call<LoginBody>(
    null,
    'POST',
    '/auth/login',
    { email: account.email, password: account.password },
    { expect: [200, 202] },
  );
  if (login.status === 200) return sessionFrom(login.response, login.body.csrfToken ?? '');
  const challenge = login.body.mfaChallenge;
  if (!challenge) throw new Error('sign-in returned neither a session nor a challenge');
  if (challenge.purpose === 'ENROLL') {
    const setup = await post<{ secret: string; otpauthUri: string }>(
      null,
      '/auth/mfa/challenge/enrollment',
      { challengeToken: challenge.token },
    );
    account.totpSecret = setup.secret;
    account.otpauthUri = setup.otpauthUri;
    account.lastStep = 0;
    const confirm = await call<{ csrfToken: string; recoveryCodes: string[] }>(
      null,
      'POST',
      '/auth/mfa/challenge/enrollment/confirm',
      { challengeToken: challenge.token, code: await totpCode(account) },
    );
    account.recoveryCodes = confirm.body.recoveryCodes;
    account.mfa = 'SEEDED';
    return sessionFrom(confirm.response, confirm.body.csrfToken);
  }
  const verified = await call<{ csrfToken: string }>(null, 'POST', '/auth/mfa/challenge/verify', {
    challengeToken: challenge.token,
    code: await totpCode(account),
  });
  return sessionFrom(verified.response, verified.body.csrfToken);
}

// ---------------------------------------------------------------------------------------------
// The synthetic organization (names invented; structure as docs/ORGANIZATION.md describes it)
// ---------------------------------------------------------------------------------------------

type ProgramKey = 'SCHOOL' | 'MASJID' | 'WEEKEND';
type PositionKey = 'TEACHER' | 'TA' | 'OFFICE' | 'CARETAKER' | 'MASJID_ADMIN';
type LocationKey = 'CAMPUS' | 'MASJID';
type AccountKind = 'EMPLOYEE' | 'PROGRAM_MANAGER' | 'PENDING' | 'NONE';

const PROGRAMS: Record<ProgramKey, { name: string; code: string; location: LocationKey }> = {
  SCHOOL: { name: 'IOK Islamic School', code: 'IOK-SCHOOL', location: 'CAMPUS' },
  MASJID: { name: 'IOK Masjid', code: 'IOK-MASJID', location: 'MASJID' },
  WEEKEND: { name: 'Weekend School', code: 'IOK-WEEKEND', location: 'CAMPUS' },
};
const POSITIONS: Record<PositionKey, { title: string; category: string }> = {
  TEACHER: { title: 'Teacher', category: 'Teaching' },
  TA: { title: 'Teaching Assistant', category: 'Teaching' },
  OFFICE: { title: 'Office Administrator', category: 'Administration' },
  CARETAKER: { title: 'Caretaker', category: 'Facilities' },
  MASJID_ADMIN: { title: 'Masjid Administrator', category: 'Administration' },
};
const LOCATIONS: Record<LocationKey, string> = {
  CAMPUS: 'Main Campus (synthetic)',
  MASJID: 'Masjid Building (synthetic)',
};

/** Weekly duty patterns: weekdays (0 = Sunday), start, end, label. */
const PATTERNS = {
  SCHOOL_DAY: { days: [1, 2, 3, 4, 5], start: '08:30', end: '15:30', label: 'School day' },
  MWF_MORNING: { days: [1, 3, 5], start: '08:30', end: '12:00', label: 'Morning support' },
  SUPPLY_TUE_THU: { days: [2, 4], start: '08:30', end: '15:30', label: 'Supply cover' },
  OFFICE_DAY: { days: [1, 2, 3, 4, 5], start: '08:00', end: '16:00', label: 'Office hours' },
  EVENING: { days: [1, 2, 3, 4, 5], start: '15:00', end: '19:00', label: 'Evening caretaking' },
  MASJID_DAY: { days: [1, 2, 3, 4, 5, 6], start: '10:00', end: '18:00', label: 'Masjid duty' },
  WEEKEND_SAT: { days: [6], start: '09:30', end: '13:30', label: 'Weekend School' },
  WEEKEND_BOTH: { days: [0, 6], start: '09:30', end: '13:30', label: 'Weekend School' },
} as const;
type PatternKey = keyof typeof PATTERNS;

interface WorkSpec {
  program: ProgramKey;
  position: PositionKey;
  pattern: PatternKey;
  kind?: 'REGULAR' | 'SUPPLY_POOL';
}
interface PersonSpec {
  key: string;
  given: string;
  family: string;
  category: 'FULL_TIME' | 'PART_TIME' | 'CASUAL';
  work: WorkSpec[];
  account: AccountKind;
  /** For PROGRAM_MANAGER: the program the manager role is granted for. */
  manages?: ProgramKey;
  note?: string;
}

const PEOPLE: readonly PersonSpec[] = [
  {
    key: 'yusuf',
    given: 'Yusuf',
    family: 'Haddad',
    category: 'FULL_TIME',
    work: [
      { program: 'SCHOOL', position: 'TEACHER', pattern: 'SCHOOL_DAY' },
      { program: 'WEEKEND', position: 'TEACHER', pattern: 'WEEKEND_SAT' },
    ],
    account: 'EMPLOYEE',
    note: 'two assignments in two Programs (one Person, never duplicated)',
  },
  {
    key: 'maryam',
    given: 'Maryam',
    family: 'Siddiqui',
    category: 'FULL_TIME',
    work: [{ program: 'SCHOOL', position: 'TEACHER', pattern: 'SCHOOL_DAY' }],
    account: 'EMPLOYEE',
  },
  {
    key: 'omar',
    given: 'Omar',
    family: 'Farouk',
    category: 'FULL_TIME',
    work: [{ program: 'SCHOOL', position: 'TEACHER', pattern: 'SCHOOL_DAY' }],
    account: 'PENDING',
    note: 'invitation issued, not yet activated (test the activation page)',
  },
  {
    key: 'layla',
    given: 'Layla',
    family: 'Mansour',
    category: 'FULL_TIME',
    work: [{ program: 'SCHOOL', position: 'TEACHER', pattern: 'SCHOOL_DAY' }],
    account: 'NONE',
  },
  {
    key: 'khadija',
    given: 'Khadija',
    family: 'Noor',
    category: 'PART_TIME',
    work: [{ program: 'SCHOOL', position: 'TA', pattern: 'MWF_MORNING' }],
    account: 'EMPLOYEE',
    note: 'part-time (Mon/Wed/Fri mornings)',
  },
  {
    key: 'bilal',
    given: 'Bilal',
    family: 'Chaudhry',
    category: 'CASUAL',
    work: [
      { program: 'SCHOOL', position: 'TEACHER', pattern: 'SUPPLY_TUE_THU', kind: 'SUPPLY_POOL' },
    ],
    account: 'EMPLOYEE',
    note: 'supply teacher (SUPPLY_POOL assignment, casual)',
  },
  {
    key: 'fatima',
    given: 'Fatima',
    family: 'Ali',
    category: 'FULL_TIME',
    work: [{ program: 'SCHOOL', position: 'OFFICE', pattern: 'OFFICE_DAY' }],
    account: 'PROGRAM_MANAGER',
    manages: 'SCHOOL',
  },
  {
    key: 'sulaiman',
    given: 'Sulaiman',
    family: 'Idris',
    category: 'PART_TIME',
    work: [{ program: 'SCHOOL', position: 'CARETAKER', pattern: 'EVENING' }],
    account: 'NONE',
    note: 'part-time evenings',
  },
  {
    key: 'hamza',
    given: 'Hamza',
    family: 'Qureshi',
    category: 'FULL_TIME',
    work: [{ program: 'MASJID', position: 'CARETAKER', pattern: 'MASJID_DAY' }],
    account: 'NONE',
  },
  {
    key: 'zainab',
    given: 'Zainab',
    family: 'Hussain',
    category: 'FULL_TIME',
    work: [{ program: 'MASJID', position: 'MASJID_ADMIN', pattern: 'OFFICE_DAY' }],
    account: 'PROGRAM_MANAGER',
    manages: 'MASJID',
  },
  {
    key: 'ibrahim',
    given: 'Ibrahim',
    family: 'Saleh',
    category: 'PART_TIME',
    work: [{ program: 'WEEKEND', position: 'TEACHER', pattern: 'WEEKEND_BOTH' }],
    account: 'NONE',
  },
  {
    key: 'aisha',
    given: 'Aisha',
    family: 'Karim',
    category: 'PART_TIME',
    work: [{ program: 'WEEKEND', position: 'TA', pattern: 'WEEKEND_BOTH' }],
    account: 'NONE',
  },
];

/**
 * The UAT Program Manager role: the documented recommended Program Manager (PERMISSIONS-AND-
 * SCOPES §3, P24: `workforce.read`, `assignments.manage`) plus the scheduling and attendance
 * permissions a program supervisor needs for the Dec 31 workflows. Created by the Owner through
 * the API (custom roles are documented, not seeded) and granted at PROGRAM scope only.
 */
const MANAGER_PERMISSIONS = [
  'workforce.read',
  'assignments.manage',
  'schedules.read',
  'schedules.manage',
  'schedules.publish',
  'attendance.read',
  'attendance.manage',
  'attendance.approve',
];

/** Synthetic policy values (not an IOK policy decision): marked as such in the names. */
function timedRules(grace: number | null) {
  return {
    rounding: 'NONE',
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: true },
    recordingMethods: ['KIOSK', 'MANUAL'],
    kioskActions: ['CLOCK', 'BREAK'],
    timed: {
      graceLateMinutes: grace,
      graceEarlyDepartureMinutes: grace,
      earlyArrival: 'UNSCHEDULED',
      unscheduledTimed: 'FLAG',
    },
    breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  };
}

const ENGAGEMENT_START = '2026-09-01';

// ---------------------------------------------------------------------------------------------
// Stored state (UAT_HOME/state/seed.json, mode 0600)
// ---------------------------------------------------------------------------------------------

interface StoredAccount {
  label: string;
  role: string;
  email: string;
  displayName: string;
  password: string;
  /** SEEDED: the seed enrolled an authenticator (key below). FIRST_SIGN_IN: the tester enrols. */
  mfa: 'SEEDED' | 'FIRST_SIGN_IN' | 'OPTIONAL' | 'PENDING_ACTIVATION';
  personKey?: string;
  userId?: string;
  totpSecret?: string;
  otpauthUri?: string;
  lastStep?: number;
  recoveryCodes?: string[];
  activationUrl?: string;
}

interface StoredAssignment {
  id: string;
  program: string;
  programId: string;
  position: string;
  kind: string;
  pattern: PatternKey;
}

interface StoredPerson {
  key: string;
  name: string;
  id: string;
  category: string;
  attendanceNumber: string;
  pin: string;
  note?: string;
  account?: string;
  assignments: StoredAssignment[];
}

interface State {
  version: 1;
  seededAt: string;
  seededOn: string;
  apiOrigin: string;
  webOrigin: string;
  policyStart: string;
  scheduleFrom: string;
  scheduleTo: string;
  draftNote: string;
  accounts: StoredAccount[];
  people: StoredPerson[];
  programs: Record<string, string>;
  kiosks: { name: string; id: string; location: string; code: string; expiresAt: string }[];
  activity: { recordedDates: string[] };
}

function readState(): State {
  if (!existsSync(STATE_FILE)) fail(`no seed state at ${STATE_FILE}: run the seed first.`);
  return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as State;
}

function saveState(state: State): void {
  writePrivate(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

// ---------------------------------------------------------------------------------------------
// Database checks (read-only) and reset
// ---------------------------------------------------------------------------------------------

async function userCount(): Promise<number> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const org = await client.query('SELECT 1 FROM organizations LIMIT 1');
    if (org.rowCount !== 1) fail('the UAT database is not migrated (no organization row).');
    const users = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM users');
    return Number(users.rows[0]?.n ?? '0');
  } finally {
    await client.end();
  }
}

/** Drop and recreate the guarded UAT database (its own database only; the server stays). */
async function resetDatabase(): Promise<void> {
  const target = new URL(DATABASE_URL);
  const name = decodeURIComponent(target.pathname.slice(1));
  const admin = new URL(DATABASE_URL);
  admin.pathname = '/postgres';
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
  log(`database ${name} dropped and recreated (empty; migrations follow)`);
}

// ---------------------------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------------------------

/** The first Owner, through the official operator CLI (link written to a new 0600 file). */
function bootstrapOwnerToken(email: string): string {
  const linkFile = join(STATE_DIR, `bootstrap-link-${randomUUID()}.txt`);
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const run = spawnSync(
    process.execPath,
    [
      '--enable-source-maps',
      'dist/cli/iok-cli.js',
      'bootstrap-owner',
      '--email',
      email,
      '--name',
      'UAT Owner',
      '--operator',
      'UAT seed script',
      '--output',
      linkFile,
    ],
    { cwd: API_DIR, env: { ...process.env, LOG_LEVEL: 'warn' }, encoding: 'utf8' },
  );
  if (run.status !== 0) {
    fail(`bootstrap-owner exited with ${run.status}: ${(run.stderr || '').trim().slice(0, 500)}`);
  }
  try {
    const token = /#token=([A-Za-z0-9_-]+)/.exec(readFileSync(linkFile, 'utf8'))?.[1];
    if (!token) fail('the bootstrap link file holds no token.');
    return token;
  } finally {
    unlinkSync(linkFile);
  }
}

function tokenOf(url: string): string {
  const token = /#token=([A-Za-z0-9_-]+)/.exec(url)?.[1];
  if (!token) throw new Error('an activation link without a token');
  return token;
}

async function activate(token: string, password: string): Promise<void> {
  await post(null, '/activation/complete', { token, password });
}

async function seed(): Promise<void> {
  const existing = await userCount();
  const decision = seedDecision(existing);
  if (!decision.ok) fail(decision.problems.join(' '));
  if (existsSync(STATE_FILE) || existsSync(CREDENTIALS_FILE)) {
    fail(`old seed files exist under ${HOME}; \`uat.sh reseed\` removes them first.`);
  }

  const today = localDate();
  const tomorrow = addDays(today, 1);
  const accounts: StoredAccount[] = [];
  const people: StoredPerson[] = [];

  // 1. Owner: bootstrap CLI -> activation -> first sign-in enrols the authenticator.
  const owner: StoredAccount = {
    label: 'Owner',
    role: 'Owner (OWNER, organization)',
    email: 'uat.owner@example.test',
    displayName: 'UAT Owner',
    password: newPassword(),
    mfa: 'SEEDED',
  };
  accounts.push(owner);
  await activate(bootstrapOwnerToken(owner.email), owner.password);
  const os = await signIn(owner);
  log('Owner bootstrapped (operator CLI), activated and enrolled in MFA');

  const roles = (await get<{ roles: { id: string; key: string | null }[] }>(os, '/access/roles'))
    .roles;
  const roleId = (key: string): string => {
    const id = roles.find((r) => r.key === key)?.id;
    if (!id) throw new Error(`no built-in role ${key}`);
    return id;
  };

  // 2. Organization structure.
  const employer = (
    await get<{ legalEmployers: { id: string; status: string }[] }>(
      os,
      '/organization/legal-employers',
    )
  ).legalEmployers.find((e) => e.status === 'ACTIVE');
  if (!employer) throw new Error('no active legal employer');
  const locationIds = {} as Record<LocationKey, string>;
  for (const [key, name] of Object.entries(LOCATIONS) as [LocationKey, string][]) {
    locationIds[key] = (
      await post<{ id: string }>(os, '/organization/work-locations', { name }, { key: true })
    ).id;
  }
  const programIds = {} as Record<ProgramKey, string>;
  for (const [key, p] of Object.entries(PROGRAMS) as [ProgramKey, (typeof PROGRAMS)['SCHOOL']][]) {
    programIds[key] = (
      await post<{ id: string }>(
        os,
        '/organization/programs',
        { name: p.name, code: p.code, description: 'Synthetic UAT program record' },
        { key: true },
      )
    ).id;
    await post(
      os,
      `/organization/programs/${programIds[key]}/work-locations`,
      { workLocationId: locationIds[p.location], startDate: ENGAGEMENT_START },
      { key: true },
    );
  }
  const positionIds = {} as Record<PositionKey, string>;
  for (const [key, p] of Object.entries(POSITIONS) as [PositionKey, (typeof POSITIONS)['TA']][]) {
    positionIds[key] = (
      await post<{ id: string }>(
        os,
        '/organization/positions',
        { title: p.title, category: p.category },
        { key: true },
      )
    ).id;
  }
  log('3 Programs, 5 positions, 2 work locations (and Program-location links)');

  // 3. People, engagements and assignments.
  for (const spec of PEOPLE) {
    const person = await post<{ id: string }>(
      os,
      '/people',
      {
        legalGivenNames: spec.given,
        legalFamilyName: spec.family,
        ageCategory: 'KNOWN_ADULT',
        workEmail: `${spec.given}.${spec.family}@example.test`.toLowerCase(),
      },
      { key: true },
    );
    const engagement = await post<{ id: string }>(
      os,
      `/people/${person.id}/engagements`,
      {
        kind: 'EMPLOYMENT',
        legalEmployerId: employer.id,
        employmentCategory: spec.category,
        startDate: ENGAGEMENT_START,
      },
      { key: true },
    );
    const stored: StoredPerson = {
      key: spec.key,
      name: `${spec.given} ${spec.family}`,
      id: person.id,
      category: spec.category,
      attendanceNumber: '',
      pin: '',
      assignments: [],
      ...(spec.note ? { note: spec.note } : {}),
    };
    for (const w of spec.work) {
      const assignment = await post<{ id: string }>(
        os,
        `/engagements/${engagement.id}/assignments`,
        {
          kind: w.kind ?? 'REGULAR',
          positionId: positionIds[w.position],
          programId: programIds[w.program],
          workLocationId: locationIds[PROGRAMS[w.program].location],
          startDate: ENGAGEMENT_START,
        },
        { key: true },
      );
      stored.assignments.push({
        id: assignment.id,
        program: PROGRAMS[w.program].name,
        programId: programIds[w.program],
        position: POSITIONS[w.position].title,
        kind: w.kind ?? 'REGULAR',
        pattern: w.pattern,
      });
    }
    people.push(stored);
  }
  log(`${people.length} synthetic adult employees with engagements and assignments`);

  // 4. Attendance policies, effective tomorrow (P4-D34: the earliest date the API accepts).
  const staffPolicy = await post<{ id: string }>(
    os,
    '/attendance/policies',
    {
      name: 'IOK staff timed attendance (UAT synthetic values)',
      reason: 'UAT seed: synthetic grace and break values, not an IOK policy decision',
      revision: { mode: 'TIMED', rules: timedRules(5), effectiveFrom: tomorrow },
    },
    { key: true },
  );
  const weekendPolicy = await post<{ id: string }>(
    os,
    '/attendance/policies',
    {
      name: 'Weekend School timed attendance (UAT synthetic values)',
      reason: 'UAT seed: synthetic values (no grace), not an IOK policy decision',
      revision: { mode: 'TIMED', rules: timedRules(null), effectiveFrom: tomorrow },
    },
    { key: true },
  );
  await post(
    os,
    '/attendance/policy-bindings',
    {
      policyId: staffPolicy.id,
      level: 'ORGANIZATION',
      effectiveFrom: tomorrow,
      reason: 'UAT seed: organization default',
    },
    { key: true },
  );
  await post(
    os,
    '/attendance/policy-bindings',
    {
      policyId: weekendPolicy.id,
      level: 'PROGRAM',
      targetId: programIds.WEEKEND,
      effectiveFrom: tomorrow,
      reason: 'UAT seed: Weekend School override',
    },
    { key: true },
  );
  log(`2 TIMED policies and bindings, effective ${tomorrow} (tomorrow, as the API requires)`);

  // 5. Accounts: invitations through the API, activation through the one-time links.
  const managerRole = await post<{ id: string }>(os, '/access/roles', {
    name: 'Program Manager (UAT)',
    description: 'Synthetic UAT role: schedules and attendance for one Program',
    permissionKeys: MANAGER_PERMISSIONS,
    grantableScopes: ['PROGRAM'],
  });

  async function invite(
    account: StoredAccount,
    role: string,
    scopeType: 'ORGANIZATION' | 'SELF',
    activateNow: boolean,
  ): Promise<void> {
    const issued = await post<{ activationUrl: string; invitation: { userId: string } }>(
      os,
      '/invitations',
      {
        email: account.email,
        displayName: account.displayName,
        roles: [{ roleId: roleId(role), scopeType }],
      },
    );
    account.userId = issued.invitation.userId;
    if (activateNow) await activate(tokenOf(issued.activationUrl), account.password);
    else account.activationUrl = issued.activationUrl;
    accounts.push(account);
  }

  async function linkAccount(personId: string, userId: string): Promise<void> {
    const p = await get<{ version: number }>(os, `/people/${personId}`);
    const u = await get<{ version: number }>(os, `/users/${userId}`);
    await post(os, `/people/${personId}/account-link`, {
      userId,
      personVersion: p.version,
      userVersion: u.version,
      reason: 'UAT seed: synthetic identity confirmed',
    });
  }

  const admin: StoredAccount = {
    label: 'Administrator',
    role: 'Administrator (ADMIN, organization)',
    email: 'uat.admin@example.test',
    displayName: 'UAT Administrator',
    password: newPassword(),
    mfa: 'FIRST_SIGN_IN',
  };
  await invite(admin, 'ADMIN', 'ORGANIZATION', true);
  const payroll: StoredAccount = {
    label: 'Payroll Staff',
    role: 'Payroll Staff (PAYROLL_STAFF, organization)',
    email: 'uat.payroll@example.test',
    displayName: 'UAT Payroll',
    password: newPassword(),
    mfa: 'SEEDED',
  };
  await invite(payroll, 'PAYROLL_STAFF', 'ORGANIZATION', true);
  await signIn(payroll); // enrols the authenticator (Payroll Staff requires MFA)

  for (const spec of PEOPLE) {
    if (spec.account === 'NONE') continue;
    const person = people.find((p) => p.key === spec.key);
    if (!person) throw new Error(`no person ${spec.key}`);
    const account: StoredAccount = {
      label: person.name,
      role:
        spec.account === 'PROGRAM_MANAGER'
          ? `Employee (SELF) + Program Manager (UAT) for ${PROGRAMS[spec.manages ?? 'SCHOOL'].name}`
          : 'Employee (EMPLOYEE, self-service)',
      email: `${spec.given}.${spec.family}@example.test`.toLowerCase(),
      displayName: person.name,
      password: newPassword(),
      mfa:
        spec.account === 'PENDING'
          ? 'PENDING_ACTIVATION'
          : spec.account === 'PROGRAM_MANAGER'
            ? 'SEEDED'
            : 'OPTIONAL',
      personKey: spec.key,
    };
    if (spec.account === 'PENDING') {
      account.password = '';
      await invite(account, 'EMPLOYEE', 'SELF', false);
      continue;
    }
    await invite(account, 'EMPLOYEE', 'SELF', true);
    await linkAccount(person.id, account.userId ?? '');
    person.account = account.email;
    if (spec.account === 'PROGRAM_MANAGER') {
      await post(os, '/access/grants', {
        userId: account.userId,
        roleId: managerRole.id,
        scopeType: 'PROGRAM',
        scopeId: programIds[spec.manages ?? 'SCHOOL'],
        reason: 'UAT seed: synthetic program manager',
      });
      await signIn(account); // a non-SELF grant requires MFA: enrol now
    }
  }
  log('accounts: Owner, Administrator, Payroll Staff, 2 Program Managers, 4 employees, 1 pending');

  // 6. Attendance numbers and server-generated random kiosk PINs.
  for (const person of people) {
    person.attendanceNumber = (
      await post<{ attendanceNumber: string }>(os, `/attendance/identities/${person.id}/number`, {
        reason: 'UAT seed: synthetic onboarding',
      })
    ).attendanceNumber;
    person.pin = (
      await post<{ pin: string }>(
        os,
        `/attendance/identities/${person.id}/pin`,
        { reason: 'UAT seed: synthetic onboarding' },
        { key: true },
      )
    ).pin;
  }
  log('attendance numbers and kiosk PINs issued for every employee');

  // 7. Duties for this week and next week; published except next weekend's Weekend School.
  const monday = addDays(today, -((weekday(today) + 6) % 7));
  const from = monday;
  const to = addDays(monday, 13);
  const nowMinutes = minutesOf(localTime());
  let duties = 0;
  for (const person of people) {
    for (const a of person.assignments) {
      const pattern = PATTERNS[a.pattern];
      const past: { localDate: string; localStartTime: string; localEndTime: string }[] = [];
      const future: typeof past = [];
      for (let d = from; d <= to; d = addDays(d, 1)) {
        if (!(pattern.days as readonly number[]).includes(weekday(d))) continue;
        const item = { localDate: d, localStartTime: pattern.start, localEndTime: pattern.end };
        const started = d < today || (d === today && minutesOf(pattern.start) <= nowMinutes + 2);
        (started ? past : future).push(item);
      }
      for (const [items, backfill] of [
        [past, true],
        [future, false],
      ] as const) {
        if (items.length === 0) continue;
        const created = await post<{ created: number }>(
          os,
          '/schedules/occurrences/bulk',
          {
            assignmentId: a.id,
            items: items.map((i) => ({ ...i, label: pattern.label })),
            ...(backfill ? { backfill: true } : {}),
            reason: backfill
              ? 'UAT seed: synthetic duties earlier this week (audited backfill)'
              : 'UAT seed: synthetic schedule',
          },
          { key: true },
        );
        duties += created.created;
      }
    }
  }
  const draftFrom = addDays(monday, 7);
  for (const [program, range] of [
    ['SCHOOL', [from, to]],
    ['MASJID', [from, to]],
    ['WEEKEND', [from, addDays(draftFrom, -1)]],
  ] as const) {
    const q = new URLSearchParams({ programId: programIds[program], from: range[0], to: range[1] });
    const preview = await get<{
      blocking: unknown[];
      warnings: { code: string }[];
      undeliverable: { count?: number; people?: unknown[] } | null;
      previewToken: string;
    }>(os, `/schedules/publications/preview?${q.toString()}`);
    if (preview.blocking.length > 0) {
      throw new Error(`publication of ${program} is blocked (${preview.blocking.length})`);
    }
    const acknowledge = new Set(preview.warnings.map((w) => w.code));
    acknowledge.add('UNDELIVERABLE_RECIPIENTS');
    await post(
      os,
      '/schedules/publications',
      {
        programId: programIds[program],
        from: range[0],
        to: range[1],
        acknowledgeWarnings: [...acknowledge],
        previewToken: preview.previewToken,
      },
      { key: true },
    );
  }
  log(`${duties} duties ${from}..${to}; published except Weekend School from ${draftFrom}`);

  // 8. Two kiosk devices (pending enrollment; the tester enrols them in the browser).
  const kiosks: State['kiosks'] = [];
  for (const [name, location] of [
    ['School entrance tablet (UAT)', 'CAMPUS'],
    ['Masjid office tablet (UAT)', 'MASJID'],
  ] as const) {
    const created = await post<{
      device: { id: string };
      enrollmentCode: string;
      enrollmentExpiresAt: string;
    }>(
      os,
      '/attendance/kiosks',
      { name, workLocationId: locationIds[location], permittedActions: ['CLOCK', 'BREAK'] },
      { key: true },
    );
    kiosks.push({
      name,
      id: created.device.id,
      location: LOCATIONS[location],
      code: created.enrollmentCode,
      expiresAt: created.enrollmentExpiresAt,
    });
  }
  log('2 kiosk devices registered (pending enrollment)');

  await post(os, '/auth/logout', {}, { expect: [200, 204] });

  const state: State = {
    version: 1,
    seededAt: new Date().toISOString(),
    seededOn: today,
    apiOrigin: API,
    webOrigin: WEB,
    policyStart: tomorrow,
    scheduleFrom: from,
    scheduleTo: to,
    draftNote: `Weekend School duties from ${draftFrom} are left as an unpublished draft.`,
    accounts,
    people,
    programs: Object.fromEntries(
      (Object.keys(PROGRAMS) as ProgramKey[]).map((k) => [PROGRAMS[k].name, programIds[k]]),
    ),
    kiosks,
    activity: { recordedDates: [] },
  };
  saveState(state);
  writeCredentials(state);
  log(`credentials written to ${CREDENTIALS_FILE} (mode 600)`);
}

// ---------------------------------------------------------------------------------------------
// Credentials file
// ---------------------------------------------------------------------------------------------

function writeCredentials(state: State): void {
  const lines: string[] = [];
  const rule = '-'.repeat(78);
  lines.push(
    'IOK-HRMS LOCAL MANUAL UAT - SYNTHETIC TEST CREDENTIALS (this Mac only; never reuse)',
    rule,
    `Seeded:        ${state.seededAt} (organization date ${state.seededOn}, America/Toronto)`,
    `Web app:       ${state.webOrigin}/login`,
    `Kiosk:         ${state.webOrigin}/kiosk`,
    `Attendance policy in force from: ${state.policyStart} 00:00 Toronto time.`,
    '  The API only accepts policies from tomorrow (decision P4-D34). Until then the kiosk',
    '  answers "Number or PIN not recognised." for every PIN: that is the designed',
    '  fail-closed behaviour, not a bug.',
    `Schedules:     ${state.scheduleFrom} .. ${state.scheduleTo}. ${state.draftNote}`,
    '',
    'ACCOUNTS',
    rule,
  );
  for (const a of state.accounts) {
    lines.push(`${a.label}  [${a.role}]`, `  email:     ${a.email}`);
    if (a.mfa === 'PENDING_ACTIVATION') {
      lines.push(
        '  status:    invitation not yet activated. Open this one-time link to activate it and',
        '             choose a password yourself (valid 72 hours from the seed):',
        `  link:      ${a.activationUrl ?? ''}`,
      );
    } else {
      lines.push(`  password:  ${a.password}`);
    }
    if (a.mfa === 'SEEDED') {
      lines.push(
        '  MFA:       already set up by the seed. Add it to Google Authenticator: + > Enter a',
        `             setup key > account "IOK HRMS UAT ${a.label}", key below, Time based.`,
        `  setup key: ${a.totpSecret ?? ''}`,
        `  otpauth:   ${a.otpauthUri ?? ''}`,
        `  recovery:  ${(a.recoveryCodes ?? []).join('  ')}`,
        `  (or print the current code on this Mac: bash ${HOME}/iok-hrms/scripts/uat/uat.sh code ${a.email})`,
      );
    } else if (a.mfa === 'FIRST_SIGN_IN') {
      lines.push(
        '  MFA:       required, NOT set up: the first sign-in walks you through enrollment',
        '             with your authenticator app (tests the real enrollment screens).',
      );
    } else if (a.mfa === 'OPTIONAL') {
      lines.push('  MFA:       optional for employees (not set up)');
    }
    lines.push('');
  }
  lines.push('EMPLOYEES (kiosk: attendance number + PIN)', rule);
  for (const p of state.people) {
    lines.push(
      `${p.name.padEnd(18)} number ${p.attendanceNumber.padEnd(8)} PIN ${p.pin}   ${p.category}` +
        (p.account ? `   account ${p.account}` : ''),
    );
    for (const a of p.assignments) {
      const pat = PATTERNS[a.pattern];
      const days = [1, 2, 3, 4, 5, 6, 0]
        .filter((d) => (pat.days as readonly number[]).includes(d))
        .map((d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]);
      lines.push(
        `    ${a.position} - ${a.program}${a.kind === 'SUPPLY_POOL' ? ' (supply pool)' : ''}: ` +
          `${days.join('/')} ${pat.start}-${pat.end}`,
      );
    }
    if (p.note) lines.push(`    note: ${p.note}`);
  }
  lines.push(
    '',
    'KIOSK DEVICES',
    rule,
    'Enrollment codes expire 15 minutes after the seed. When expired: sign in as the Owner,',
    'Attendance > Kiosks > the device > "New enrollment code", then enter it at /kiosk.',
  );
  for (const k of state.kiosks) {
    lines.push(`${k.name} at ${k.location}`, `  code ${k.code} (expires ${k.expiresAt})`);
  }
  lines.push('');
  writePrivate(CREDENTIALS_FILE, `${lines.join('\n')}\n`);
}

// ---------------------------------------------------------------------------------------------
// Activity: realistic attendance through the API, once a policy is in force
// ---------------------------------------------------------------------------------------------

/**
 * Records synthetic attendance as authorized MANUAL entries by the Owner (the recording method
 * the API offers for back-dated time; kiosk time is always "now") for the past days on which the
 * seeded policy was in force (at most 3), plus open sessions this morning, and one employee
 * correction request. Each date is recorded once (tracked in the state file).
 */
async function activity(): Promise<void> {
  const state = readState();
  const today = localDate();
  const owner = state.accounts.find((a) => a.label === 'Owner');
  if (!owner) fail('the seed state has no Owner.');
  if (today < state.policyStart) {
    fail(
      `the attendance policy starts on ${state.policyStart} (today is ${today}); before that ` +
        'the API refuses attendance by design (POLICY_UNRESOLVED). Run this again from then on.',
    );
  }
  const os = await signIn(owner);
  saveState(state); // the authenticator's last used step
  const manual = (personId: string, type: string, date: string, time: string) =>
    post(
      os,
      '/attendance/events',
      {
        personId,
        type,
        occurredAt: instant(date, time),
        reason: 'UAT synthetic attendance (activity command)',
      },
      { key: true },
    );

  const dates: string[] = [];
  for (let d = addDays(today, -3); d < today; d = addDays(d, 1)) {
    if (d >= state.policyStart && !state.activity.recordedDates.includes(d)) dates.push(d);
  }
  const last = dates[dates.length - 1];
  const onDuty = (person: StoredPerson, date: string) =>
    person.assignments.some((a) =>
      (PATTERNS[a.pattern].days as readonly number[]).includes(weekday(date)),
    );
  // The missing clock-out belongs to an employee with an account (they file the correction).
  const forgetful = last
    ? ['khadija', 'bilal', 'yusuf', 'maryam']
        .map((key) => state.people.find((p) => p.key === key))
        .find((p) => p !== undefined && onDuty(p, last))
    : undefined;
  let events = 0;
  let missing: { person: StoredPerson; date: string; end: string } | null = null;
  for (const date of dates) {
    for (const person of state.people) {
      // A Person's duties that day; one physical session spans them (earliest start, latest end).
      const pats = person.assignments
        .map((a) => PATTERNS[a.pattern])
        .filter((p) => (p.days as readonly number[]).includes(weekday(date)));
      if (pats.length === 0) continue;
      const start = Math.min(...pats.map((p) => minutesOf(p.start)));
      const end = Math.max(...pats.map((p) => minutesOf(p.end)));
      // On the duty edges (time outside a duty is unscheduled and flagged), except for three
      // deliberate deviations that give the review queues something to show.
      let inAt = start;
      let outAt = end;
      if (person.key === 'maryam') inAt = start + 12; // late, beyond the 5-minute grace
      if (person.key === 'sulaiman') outAt = end - 25; // early departure
      if (person.key === 'hamza') inAt = start - 10; // early arrival: unscheduled time
      await manual(person.id, 'CLOCK_IN', date, hhmm(inAt));
      events += 1;
      if (date === last && person.key === forgetful?.key) {
        missing = { person, date, end: hhmm(end) }; // no clock-out: a missing clock-out
        continue;
      }
      if (end - start >= 360) {
        await manual(person.id, 'BREAK_START', date, '12:00');
        await manual(person.id, 'BREAK_END', date, '12:30');
        events += 2;
      }
      await manual(person.id, 'CLOCK_OUT', date, hhmm(outAt));
      events += 1;
    }
    state.activity.recordedDates.push(date);
    saveState(state);
  }

  // This morning: two open sessions (clocked in, not yet out), when their duty has started.
  const nowMinutes = minutesOf(localTime());
  if (!state.activity.recordedDates.includes(`${today}-open`)) {
    for (const key of ['yusuf', 'hamza']) {
      const person = state.people.find((p) => p.key === key);
      const pat = person?.assignments
        .map((a) => PATTERNS[a.pattern])
        .find((p) => (p.days as readonly number[]).includes(weekday(today)));
      if (!person || !pat || minutesOf(pat.start) > nowMinutes) continue;
      await manual(person.id, 'CLOCK_IN', today, pat.start);
      events += 1;
    }
    state.activity.recordedDates.push(`${today}-open`);
    saveState(state);
  }

  // The employee files a correction request for the missing clock-out (self-service).
  if (missing) {
    const employee = state.accounts.find((a) => a.personKey === missing.person.key);
    if (employee) {
      const es = await signIn(employee);
      await post(
        es,
        '/me/attendance/correction-requests',
        {
          localDate: missing.date,
          kind: 'MISSING_PUNCH',
          proposed: { type: 'CLOCK_OUT', occurredAt: instant(missing.date, missing.end) },
          reason: 'I forgot to clock out at the end of my shift (UAT synthetic request)',
        },
        { key: true },
      );
      await post(es, '/auth/logout', {}, { expect: [200, 204] });
    }
  }
  await post(os, '/auth/logout', {}, { expect: [200, 204] });
  log(
    dates.length === 0
      ? `no past day to record (policy from ${state.policyStart}); ${events} event(s) today`
      : `${events} attendance events for ${dates.join(', ')}` +
          (missing
            ? `; ${missing.person.name} has a missing clock-out and a correction request`
            : ''),
  );
  log('derivation runs in the API every minute: refresh the attendance pages after ~1 minute');
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const [mode, arg] = process.argv.slice(2);
  switch (mode) {
    case 'seed':
      await seed();
      return;
    case 'activity':
      await activity();
      return;
    case 'reset-database':
      if (arg !== '--confirm') fail('reset-database needs --confirm.');
      await resetDatabase();
      return;
    case 'code': {
      const state = readState();
      const account = state.accounts.find((a) => a.email === arg?.toLowerCase());
      if (!account?.totpSecret) fail(`no seeded authenticator for "${arg ?? ''}".`);
      // The current code only (no replay bookkeeping): what the authenticator app would show.
      const code = new TOTP({ secret: Secret.fromBase32(account.totpSecret) }).generate();
      const left = 30 - (Math.floor(Date.now() / 1000) % 30);
      process.stdout.write(`${code}  (valid for about ${left} more seconds)\n`);
      return;
    }
    default:
      fail('usage: seed.ts seed | activity | code <email> | reset-database --confirm');
  }
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});
