#!/usr/bin/env node
// Blocking production dependency-audit gate (Owner decision D12, Phase 1 batch P1-B3).
//
//   node scripts/ci/dependency-audit-gate.mjs                 run `pnpm audit --prod --json` and gate it
//   node scripts/ci/dependency-audit-gate.mjs --self-test     check the gate against synthetic fixtures
//
// Rules (docs/CI.md, "Dependency audit gate"):
// - A high or critical production advisory fails the build unless a valid exception in
//   security/dependency-audit-exceptions.json covers it exactly: same advisory, same package and
//   every installed vulnerable version listed, same severity, Owner-approved, with a named
//   accountable owner, exposure, mitigation and remediation plan, and not expired. An exception
//   lasts at most 30 days from its approval and is never renewed automatically: extending it
//   needs a new Owner approval (a new date) in a reviewed change.
// - Low and moderate advisories are reported, never discarded, and do not fail the build.
// - The gate fails closed: an audit that cannot run, output that cannot be parsed or is
//   inconsistent (including metadata counts that differ from the advisories listed, which is
//   how pnpm's own ignore settings would show), pnpm audit ignore settings, an advisory muted
//   outside this register, an unknown severity, or an invalid exception register all fail the
//   build.
// Node built-ins only.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EXCEPTIONS_PATH = 'security/dependency-audit-exceptions.json';
const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'];
const BLOCKING = new Set(['high', 'critical']);
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EXCEPTION_KEYS = [
  'advisory',
  'package',
  'versions',
  'severity',
  'exposure',
  'mitigation',
  'remediationPlan',
  'accountableOwner',
  'ownerApproval',
  'reviewDate',
  'expires',
];
const APPROVAL_KEYS = ['approvedBy', 'date', 'reference'];
export const MAX_EXCEPTION_DAYS = 30;
// Text fields are checked for presence, not quality: quality is the Owner's approval and the
// pull-request review. Obvious placeholders are refused so an empty form cannot pass: text is
// normalized (NFKC, invisible and space characters and surrounding punctuation removed) and
// must contain a letter.
const PLACEHOLDERS = new Set([
  'n/a',
  'na',
  'n.a',
  'none',
  'nil',
  'null',
  'tbd',
  'tbc',
  'tba',
  'todo',
  'pending',
  'unknown',
  'same',
  'see above',
  'as above',
  'x',
  'xx',
  'xxx',
]);
// The accountable owner must be named, not a bare role.
const ROLE_ONLY = new Set([
  'owner',
  'the owner',
  'admin',
  'administrator',
  'team',
  'it',
  'security',
]);
// npm package name (lowercase), optionally scoped. Names are compared exactly when matching.
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
// An exact semantic version (no ranges).
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const AUDIT_TIMEOUT_MS = 300_000;

class GateError extends Error {}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDate(value) {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function normalizeText(value) {
  return value
    .normalize('NFKC')
    .replace(/[\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\s]+/gu, ' ')
    .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '')
    .toLowerCase();
}

function nonEmptyText(value) {
  if (typeof value !== 'string') return false;
  const text = normalizeText(value);
  return /\p{L}/u.test(text) && !PLACEHOLDERS.has(text);
}

/**
 * JSON.parse keeps the last of duplicate keys silently, so a register could show a reviewer one
 * value and apply another. Refuse any object with a repeated key.
 */
function assertNoDuplicateKeys(text) {
  const stack = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const raw = text.slice(i, j + 1);
      let k = j + 1;
      while (k < text.length && /\s/.test(text[k])) k += 1;
      const top = stack[stack.length - 1];
      if (text[k] === ':' && top instanceof Set) {
        const key = JSON.parse(raw);
        if (top.has(key)) throw new GateError(`exception register repeats the key "${key}"`);
        top.add(key);
      }
      i = j + 1;
      continue;
    }
    if (c === '{') stack.push(new Set());
    else if (c === '[') stack.push(null);
    else if (c === '}' || c === ']') stack.pop();
    i += 1;
  }
}

function daysBetween(from, to) {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
}

/** Validate the exception register strictly. Any problem is fatal: the gate never guesses. */
export function parseExceptions(text, today) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new GateError(`exception register is not valid JSON: ${error.message}`);
  }
  assertNoDuplicateKeys(text);
  if (!isPlainObject(data) || data.version !== 1 || !Array.isArray(data.exceptions)) {
    throw new GateError('exception register must be {"version": 1, "exceptions": [...]}');
  }
  const extraTop = Object.keys(data).filter((k) => k !== 'version' && k !== 'exceptions');
  if (extraTop.length > 0) throw new GateError(`exception register: unknown keys ${extraTop}`);

  const seen = new Set();
  return data.exceptions.map((entry, index) => {
    const where = `exception ${index + 1}`;
    if (!isPlainObject(entry)) throw new GateError(`${where}: must be an object`);
    const keys = Object.keys(entry);
    const missing = EXCEPTION_KEYS.filter((k) => !keys.includes(k));
    const unknown = keys.filter((k) => !EXCEPTION_KEYS.includes(k));
    if (missing.length > 0) throw new GateError(`${where}: missing ${missing.join(', ')}`);
    if (unknown.length > 0) throw new GateError(`${where}: unknown keys ${unknown.join(', ')}`);
    if (!GHSA.test(entry.advisory)) throw new GateError(`${where}: advisory must be a GHSA id`);
    if (typeof entry.package !== 'string' || !PACKAGE_NAME.test(entry.package)) {
      throw new GateError(`${where}: package must be a package name`);
    }
    if (
      !Array.isArray(entry.versions) ||
      entry.versions.length === 0 ||
      !entry.versions.every((v) => typeof v === 'string' && EXACT_VERSION.test(v)) ||
      new Set(entry.versions).size !== entry.versions.length
    ) {
      throw new GateError(`${where}: versions must list exact installed versions`);
    }
    if (!SEVERITIES.includes(entry.severity)) throw new GateError(`${where}: unknown severity`);
    for (const field of ['exposure', 'mitigation', 'remediationPlan', 'accountableOwner']) {
      if (!nonEmptyText(entry[field])) throw new GateError(`${where}: ${field} is required`);
    }
    if (ROLE_ONLY.has(normalizeText(entry.accountableOwner))) {
      throw new GateError(`${where}: accountableOwner must name a person, not only a role`);
    }
    const approval = entry.ownerApproval;
    if (
      !isPlainObject(approval) ||
      Object.keys(approval).length !== APPROVAL_KEYS.length ||
      !APPROVAL_KEYS.every((k) => k in approval) ||
      !nonEmptyText(approval.approvedBy) ||
      !nonEmptyText(approval.reference) ||
      !isDate(approval.date)
    ) {
      throw new GateError(`${where}: ownerApproval needs approvedBy, date and reference`);
    }
    for (const field of ['reviewDate', 'expires']) {
      if (!isDate(entry[field])) throw new GateError(`${where}: ${field} must be YYYY-MM-DD`);
    }
    if (approval.date > today) throw new GateError(`${where}: approval date is in the future`);
    if (entry.reviewDate < approval.date || entry.expires < approval.date) {
      throw new GateError(`${where}: review and expiry dates must not precede the approval`);
    }
    if (entry.reviewDate > entry.expires) {
      throw new GateError(`${where}: review date must not be after the expiry date`);
    }
    // Valid from the approval date through the expiry date inclusive: at most 30 calendar days.
    if (daysBetween(approval.date, entry.expires) + 1 > MAX_EXCEPTION_DAYS) {
      throw new GateError(
        `${where}: valid for more than ${MAX_EXCEPTION_DAYS} days from its approval; ` +
          'an extension needs a new Owner approval',
      );
    }
    if (today > entry.expires) {
      throw new GateError(`${where}: expired on ${entry.expires}; remove it or re-approve it`);
    }
    const key = `${entry.advisory}|${entry.package}`;
    if (seen.has(key)) throw new GateError(`${where}: duplicate exception for ${key}`);
    seen.add(key);
    return entry;
  });
}

/** Parse `pnpm audit --prod --json` output, cross-checking it against the exit status. */
export function parseAudit(stdout, status) {
  if (status !== 0 && status !== 1) {
    throw new GateError(`pnpm audit did not complete (exit status ${status})`);
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new GateError('pnpm audit output is not JSON');
  }
  if (!isPlainObject(data) || 'error' in data) {
    throw new GateError(`pnpm audit reported an error: ${JSON.stringify(data?.error ?? data)}`);
  }
  if (!isPlainObject(data.advisories) || !isPlainObject(data.metadata?.vulnerabilities)) {
    throw new GateError('pnpm audit output lacks advisories or metadata');
  }
  if (!Array.isArray(data.muted) || data.muted.length > 0) {
    throw new GateError(
      'pnpm audit muted advisories: exceptions must go through the register, not pnpm config',
    );
  }
  const counts = data.metadata.vulnerabilities;
  for (const severity of SEVERITIES) {
    if (!Number.isInteger(counts[severity]) || counts[severity] < 0) {
      throw new GateError(`pnpm audit metadata has no valid ${severity} count`);
    }
  }
  for (const [key, value] of Object.entries(counts)) {
    if (!SEVERITIES.includes(key) && value !== 0) {
      throw new GateError(`pnpm audit metadata has an unknown severity ${key}`);
    }
  }

  const advisories = Object.values(data.advisories).map((a) => {
    if (
      !isPlainObject(a) ||
      typeof a.module_name !== 'string' ||
      typeof a.github_advisory_id !== 'string' ||
      !Array.isArray(a.findings) ||
      a.findings.length === 0
    ) {
      throw new GateError('pnpm audit advisory is malformed');
    }
    if (!SEVERITIES.includes(a.severity)) {
      throw new GateError(`advisory ${a.github_advisory_id}: unknown severity ${a.severity}`);
    }
    const versions = [];
    const paths = [];
    for (const finding of a.findings) {
      if (typeof finding?.version !== 'string' || !Array.isArray(finding.paths)) {
        throw new GateError(`advisory ${a.github_advisory_id}: malformed finding`);
      }
      versions.push(finding.version);
      paths.push(...finding.paths);
    }
    return {
      advisory: a.github_advisory_id,
      package: a.module_name,
      severity: a.severity,
      title: typeof a.title === 'string' ? a.title : '',
      vulnerable: typeof a.vulnerable_versions === 'string' ? a.vulnerable_versions : '',
      versions: [...new Set(versions)].sort(),
      paths,
    };
  });

  // The two views of the same audit must agree exactly. The metadata counts come from the
  // registry; pnpm's ignoreGhsas/ignoreCves settings and its audit level remove advisories from
  // the list without lowering the counts, so any difference means an advisory is hidden.
  // pnpm never lists info advisories (they are below every audit level), so the info count is
  // reported as a number only.
  for (const severity of SEVERITIES) {
    const listed = advisories.filter((a) => a.severity === severity).length;
    const disagree = severity === 'info' ? listed > counts.info : listed !== counts[severity];
    if (disagree) {
      throw new GateError(
        `pnpm audit lists ${listed} ${severity} advisory(ies) but counts ${counts[severity]}; ` +
          'an advisory may be hidden by pnpm configuration',
      );
    }
  }
  if ((status === 1) !== advisories.length > 0) {
    throw new GateError(`pnpm audit exit status ${status} does not match its advisories`);
  }
  return { advisories, infoCount: counts.info };
}

/**
 * pnpm's own audit ignore settings would bypass the register, so the gate refuses to run while
 * any is configured. `workspaceYaml` and `packageJson` are the root files' text.
 */
export function checkAuditConfig(workspaceYaml, packageJson) {
  // The raw text is scanned (comments included): quoting makes comment removal unreliable, and
  // a false match only fails closed.
  if (/auditConfig|ignoreGhsas|ignoreCves/i.test(workspaceYaml)) {
    throw new GateError(
      'pnpm-workspace.yaml configures audit ignores: exceptions must go through the register',
    );
  }
  let pkg;
  try {
    pkg = JSON.parse(packageJson);
  } catch {
    throw new GateError('package.json is not valid JSON');
  }
  if (isPlainObject(pkg) && isPlainObject(pkg.pnpm) && 'auditConfig' in pkg.pnpm) {
    throw new GateError(
      'package.json configures pnpm audit ignores: exceptions must go through the register',
    );
  }
}

/** Decide the outcome. Pure: no I/O, `today` is an explicit YYYY-MM-DD (UTC). */
export function evaluate(advisories, exceptions, today) {
  const lines = [];
  const warnings = [];
  let blocked = 0;
  const used = new Set();

  for (const a of advisories) {
    const describe = `${a.severity.toUpperCase()} ${a.advisory} ${a.package}@${a.versions.join(',')} (vulnerable ${a.vulnerable || 'unknown'})`;
    if (!BLOCKING.has(a.severity)) {
      lines.push(`REPORTED  ${describe}`);
      continue;
    }
    const candidate = exceptions.find((e) => e.advisory === a.advisory && e.package === a.package);
    let reason = 'no exception';
    if (candidate) {
      used.add(candidate);
      const uncovered = a.versions.filter((v) => !candidate.versions.includes(v));
      if (today > candidate.expires) {
        reason = `exception expired on ${candidate.expires}`;
      } else if (uncovered.length > 0) {
        reason = `exception does not list installed version(s) ${uncovered.join(', ')}`;
      } else if (candidate.severity !== a.severity) {
        reason = `exception was approved for ${candidate.severity}, advisory is ${a.severity}`;
      } else {
        lines.push(
          `EXCEPTED  ${describe}; until ${candidate.expires} (${candidate.ownerApproval.reference})`,
        );
        if (today > candidate.reviewDate) {
          warnings.push(
            `exception for ${a.advisory} ${a.package} is past its review date ${candidate.reviewDate}`,
          );
        }
        continue;
      }
    }
    blocked += 1;
    lines.push(`BLOCKING  ${describe}; ${reason}`);
    for (const path of a.paths.slice(0, 5)) lines.push(`          path ${path}`);
  }
  for (const e of exceptions) {
    if (!used.has(e))
      warnings.push(
        `exception for ${e.advisory} ${e.package} matches no current advisory; remove it`,
      );
  }
  return { blocked, lines, warnings };
}

function run() {
  const today = new Date().toISOString().slice(0, 10);
  const exceptions = parseExceptions(readFileSync(EXCEPTIONS_PATH, 'utf8'), today);
  checkAuditConfig(
    readFileSync('pnpm-workspace.yaml', 'utf8'),
    readFileSync('package.json', 'utf8'),
  );
  // An explicit audit level overrides any audit-level setting in .npmrc.
  // The public registry is named explicitly so a registry setting cannot redirect the audit.
  const result = spawnSync(
    'pnpm',
    [
      'audit',
      '--prod',
      '--json',
      '--audit-level',
      'low',
      '--registry',
      'https://registry.npmjs.org/',
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: AUDIT_TIMEOUT_MS },
  );
  if (result.error) throw new GateError(`could not run pnpm audit: ${result.error.message}`);
  const { advisories, infoCount } = parseAudit(result.stdout, result.status);
  const { blocked, lines, warnings } = evaluate(advisories, exceptions, today);

  const counts = SEVERITIES.map((s) =>
    s === 'info'
      ? `info ${infoCount}`
      : `${s} ${advisories.filter((a) => a.severity === s).length}`,
  );
  process.stdout.write(`dependency audit (production, ${today} UTC): ${counts.join(', ')}\n`);
  for (const line of lines) process.stdout.write(`  ${line}\n`);
  for (const warning of warnings) process.stdout.write(`  WARNING   ${warning}\n`);
  if (blocked > 0) {
    process.stderr.write(
      `dependency audit gate: ${blocked} high/critical advisory(ies) without a valid exception\n`,
    );
    process.exit(1);
  }
  process.stdout.write('dependency audit gate: passed\n');
}

// ---------------------------------------------------------------------------------------------
// Self-test: synthetic fixtures only (made-up advisory ids and packages).

function selfTest() {
  let checks = 0;
  const expect = (cond, message) => {
    checks += 1;
    if (!cond) throw new GateError(`self-test: ${message}`);
  };
  const throws = (fn, pattern, message) => {
    try {
      fn();
    } catch (error) {
      expect(
        error instanceof GateError && pattern.test(error.message),
        `${message}: ${error.message}`,
      );
      return;
    }
    expect(false, `${message}: did not fail`);
  };

  const ID_A = 'GHSA-2222-3333-4444';
  const ID_B = 'GHSA-5555-6666-7777';
  const advisory = (id, name, severity, version) => ({
    id: 1,
    github_advisory_id: id,
    module_name: name,
    severity,
    title: 'synthetic',
    vulnerable_versions: '<9.9.9',
    findings: [{ version, paths: [`apps__api>${name}`] }],
  });
  const audit = (list, muted = []) => {
    const vulnerabilities = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
    const advisories = {};
    list.forEach((a, i) => {
      vulnerabilities[a.severity] += 1;
      advisories[String(i + 1)] = a;
    });
    return JSON.stringify({ actions: [], advisories, muted, metadata: { vulnerabilities } });
  };
  const exception = (overrides = {}) => ({
    advisory: ID_A,
    package: 'synthetic-pkg',
    versions: ['1.0.0'],
    severity: 'high',
    exposure: 'Installed, never loaded (synthetic).',
    mitigation: 'Code path not reachable in production (synthetic).',
    remediationPlan: 'Upgrade when the patched release ships (synthetic).',
    accountableOwner: 'Synthetic Owner',
    ownerApproval: { approvedBy: 'Owner', date: '2027-01-01', reference: 'synthetic-ref' },
    reviewDate: '2027-01-20',
    expires: '2027-01-30',
    ...overrides,
  });
  const register = (...entries) => JSON.stringify({ version: 1, exceptions: entries });
  const TODAY = '2027-01-15';
  const gate = (auditText, status, registerText, today = TODAY) =>
    evaluate(parseAudit(auditText, status).advisories, parseExceptions(registerText, today), today);

  // Clean audit passes; low/moderate are reported but never block.
  expect(gate(audit([]), 0, register()).blocked === 0, 'clean audit passes');
  const soft = gate(
    audit([advisory(ID_A, 'a', 'low', '1.0.0'), advisory(ID_B, 'b', 'moderate', '2.0.0')]),
    1,
    register(),
  );
  expect(soft.blocked === 0, 'low and moderate do not block');
  expect(soft.lines.filter((l) => l.startsWith('REPORTED')).length === 2, 'low/moderate reported');

  // High and critical block without an exception.
  for (const severity of ['high', 'critical']) {
    const r = gate(audit([advisory(ID_A, 'synthetic-pkg', severity, '1.0.0')]), 1, register());
    expect(r.blocked === 1, `${severity} blocks without an exception`);
  }

  // A matching, approved, unexpired exception covers it (and only it).
  const one = audit([advisory(ID_A, 'synthetic-pkg', 'high', '1.0.0')]);
  expect(gate(one, 1, register(exception())).blocked === 0, 'valid exception covers the advisory');
  expect(
    gate(one, 1, register(exception()), '2027-01-30').blocked === 0,
    'exception is valid through its expiry date (the 30th day from approval)',
  );
  expect(
    gate(one, 1, register(exception()), '2027-01-25').warnings.some((w) => /review date/.test(w)),
    'past review date warns',
  );
  // Expired, or mismatched advisory, package, version or severity: no bypass.
  throws(
    () => gate(one, 1, register(exception()), '2027-01-31'),
    /expired on 2027-01-30/,
    'an expired exception fails the gate, matched or not',
  );
  throws(
    () => gate(audit([]), 0, register(exception()), '2027-02-01'),
    /expired/,
    'an expired unused exception also fails the gate',
  );
  expect(
    gate(one, 1, register(exception({ advisory: ID_B }))).blocked === 1,
    'other advisory does not cover',
  );
  expect(
    gate(one, 1, register(exception({ package: 'other-pkg' }))).blocked === 1,
    'other package does not cover',
  );
  expect(
    gate(one, 1, register(exception({ versions: ['1.0.1'] }))).blocked === 1,
    'other version does not cover',
  );
  const crit = audit([advisory(ID_A, 'synthetic-pkg', 'critical', '1.0.0')]);
  expect(
    gate(crit, 1, register(exception())).blocked === 1,
    'high exception does not cover critical',
  );
  expect(
    gate(one, 1, register(exception({ severity: 'critical' }))).blocked === 1,
    'critical exception does not cover high (severity must match exactly)',
  );
  const twoPackages = audit([
    advisory(ID_A, 'synthetic-pkg', 'high', '1.0.0'),
    advisory(ID_A, 'other-pkg', 'high', '1.0.0'),
  ]);
  expect(
    gate(twoPackages, 1, register(exception())).blocked === 1,
    'one exception covers only its own package for a shared advisory',
  );
  const two = JSON.parse(one);
  two.advisories['1'].findings.push({ version: '1.0.2', paths: ['apps__web>synthetic-pkg'] });
  expect(
    gate(JSON.stringify(two), 1, register(exception())).blocked === 1,
    'an unlisted second installed version blocks',
  );
  expect(
    gate(audit([]), 0, register(exception())).warnings.some((w) => /matches no current/.test(w)),
    'unused exception warns',
  );

  // Fail closed on bad audit output.
  throws(() => parseAudit('not json', 1), /not JSON/, 'non-JSON output');
  throws(() => parseAudit(audit([]), 2), /did not complete/, 'unexpected exit status');
  throws(() => parseAudit(audit([]), null), /did not complete/, 'killed audit');
  throws(
    () => parseAudit(JSON.stringify({ error: { code: 'ENOTFOUND' } }), 1),
    /reported an error/,
    'error object',
  );
  throws(
    () => parseAudit(audit([]), 1),
    /exit status 1 does not match/,
    'exit 1 without advisories',
  );
  throws(() => parseAudit(one, 0), /exit status 0 does not match/, 'exit 0 with advisories');
  throws(() => parseAudit(audit([], [{ id: 1 }]), 0), /muted/, 'muted advisories');
  const badCount = JSON.parse(one);
  badCount.metadata.vulnerabilities.high = 0;
  throws(() => parseAudit(JSON.stringify(badCount), 1), /hidden/, 'count lower than listed');
  // A high advisory removed by pnpm ignore settings: the count stays, the listing shrinks.
  const hidden = JSON.parse(one);
  hidden.metadata.vulnerabilities.high = 2;
  throws(() => parseAudit(JSON.stringify(hidden), 1), /hidden/, 'count higher than listed');
  expect(
    (() => {
      try {
        gate(JSON.stringify(hidden), 1, register(exception()));
        return false;
      } catch (error) {
        return error instanceof GateError;
      }
    })(),
    'a hidden high advisory is not bypassed by a valid exception for another',
  );
  const infoOnly = JSON.parse(audit([]));
  infoOnly.metadata.vulnerabilities.info = 2;
  expect(
    parseAudit(JSON.stringify(infoOnly), 0).infoCount === 2,
    'info advisories are counted though pnpm never lists them',
  );
  const extraKey = JSON.parse(audit([]));
  extraKey.metadata.vulnerabilities.severe = 1;
  throws(() => parseAudit(JSON.stringify(extraKey), 0), /unknown severity/, 'unknown count key');
  const noMuted = JSON.parse(audit([]));
  delete noMuted.muted;
  throws(() => parseAudit(JSON.stringify(noMuted), 0), /muted/, 'muted missing');
  const badSeverity = JSON.parse(one);
  badSeverity.advisories['1'].severity = 'severe';
  throws(() => parseAudit(JSON.stringify(badSeverity), 1), /unknown severity/, 'unknown severity');
  const noFindings = JSON.parse(one);
  noFindings.advisories['1'].findings = [];
  throws(() => parseAudit(JSON.stringify(noFindings), 1), /malformed/, 'advisory without findings');
  throws(() => parseAudit(JSON.stringify({ advisories: {} }), 0), /lacks/, 'missing metadata');

  // Fail closed on an invalid register.
  const bad = (entry, pattern, message) =>
    throws(() => parseExceptions(register(entry), TODAY), pattern, message);
  throws(() => parseExceptions('{', TODAY), /not valid JSON/, 'register not JSON');
  throws(() => parseExceptions('{"version":2,"exceptions":[]}', TODAY), /version/, 'wrong version');
  throws(
    () => parseExceptions('{"version":1,"exceptions":[],"x":1}', TODAY),
    /unknown keys/,
    'extra key',
  );
  for (const field of ['accountableOwner', 'mitigation', 'remediationPlan', 'exposure']) {
    const { [field]: _omitted, ...without } = exception();
    bad(without, new RegExp(`missing ${field}`), `missing ${field}`);
  }
  bad(exception({ justification: 'old field' }), /unknown keys/, 'retired justification field');
  bad(exception({ mitigation: 'N/A' }), /mitigation/, 'placeholder mitigation');
  bad(exception({ remediationPlan: 'tbd' }), /remediationPlan/, 'placeholder remediation plan');
  bad(exception({ accountableOwner: '  ' }), /accountableOwner/, 'blank accountable owner');
  bad(exception({ expires: '2027-01-31', reviewDate: '2027-01-20' }), /30 days/, '31-day lifetime');
  for (const text of ['\u200B', '\u3164', '…', '—', 'TBD!', 'pending', 'n.a.', '.', '12345']) {
    bad(
      exception({ mitigation: text }),
      /mitigation/,
      `placeholder mitigation ${JSON.stringify(text)}`,
    );
  }
  bad(exception({ accountableOwner: 'Owner' }), /accountableOwner/, 'role-only accountable owner');
  bad(exception({ package: 'Synthetic-Pkg' }), /package/, 'uppercase package name');
  bad(exception({ versions: ['1.0.0', '1.0.0'] }), /versions/, 'duplicate versions');
  bad(exception({ versions: ['1.0.0||>=0'] }), /versions/, 'version with a range suffix');
  throws(
    () =>
      parseExceptions(
        register(exception()).replace(
          '"expires":"2027-01-30"',
          '"expires":"2026-01-01","expires":"2027-01-30"',
        ),
        TODAY,
      ),
    /repeats the key "expires"/,
    'duplicate JSON key',
  );
  for (const yaml of [
    "'auditConfig': {ignoreCves: [CVE-1]}",
    '? auditConfig\n: {ignoreGhsas: []}',
    'overrides: {}\nauditConfig:\n  ignoreGhsas: []',
  ]) {
    throws(
      () => checkAuditConfig(yaml, '{}'),
      /audit ignores/,
      `workspace yaml ${JSON.stringify(yaml)}`,
    );
  }
  throws(
    () => checkAuditConfig('{packages: [a], x: "y #", auditConfig: {ignoreGhsas: [GHSA-1]}}', '{}'),
    /audit ignores/,
    'flow mapping with # in a quoted value',
  );
  for (const owner of ['Owner.', '\u200BOwner']) {
    bad(
      exception({ accountableOwner: owner }),
      /accountableOwner/,
      `role-only owner ${JSON.stringify(owner)}`,
    );
  }
  bad(
    exception({
      ownerApproval: { approvedBy: 'Owner', date: '2026-12-01', reference: 'synthetic-ref' },
    }),
    /30 days/,
    'no renewal without a new approval date',
  );
  bad(exception({ extra: 1 }), /unknown keys/, 'unknown exception key');
  bad(exception({ advisory: 'CVE-2026-0001' }), /GHSA/, 'non-GHSA advisory');
  bad(exception({ versions: [] }), /versions/, 'empty versions');
  bad(exception({ versions: ['^1.0.0'] }), /versions/, 'version range instead of version');
  bad(exception({ severity: 'urgent' }), /severity/, 'unknown severity');
  bad(exception({ exposure: '' }), /exposure/, 'empty exposure');
  bad(
    exception({ ownerApproval: { approvedBy: 'Owner', date: '2027-01-01' } }),
    /ownerApproval/,
    'approval without reference',
  );
  bad(exception({ expires: '2027-02-30' }), /expires/, 'impossible date');
  bad(
    exception({
      ownerApproval: { approvedBy: 'Owner', date: '2027-02-01', reference: 'synthetic-ref' },
    }),
    /future/,
    'future approval',
  );
  bad(
    exception({ reviewDate: '2027-01-31', expires: '2027-01-30' }),
    /review date must not be after/,
    'review after expiry',
  );
  bad(exception({ expires: '2026-12-01' }), /precede/, 'expiry before approval');
  bad(exception({ reviewDate: '2026-12-15' }), /precede/, 'review before approval');
  bad(
    exception({
      ownerApproval: { approvedBy: 'Owner', date: '2027-01-01', reference: 'r', extra: 'x' },
    }),
    /ownerApproval/,
    'approval with an unknown key',
  );
  bad(
    exception({ ownerApproval: { approvedBy: ' ', date: '2027-01-01', reference: 'ref-1' } }),
    /ownerApproval/,
    'approval with an empty approver',
  );
  bad(exception({ package: 'two words' }), /package/, 'invalid package name');
  expect(
    parseExceptions(register(exception({ package: 'qs' })), TODAY).length === 1 &&
      parseExceptions(register(exception({ package: '@scope/pkg' })), TODAY).length === 1,
    'short and scoped package names are accepted',
  );

  // pnpm's own audit ignore settings are refused.
  checkAuditConfig('packages:\n  - apps/*\n', '{"name":"x"}');
  checks += 1;
  throws(
    () => checkAuditConfig('auditConfig:\n  ignoreGhsas:\n    - GHSA-2222-3333-4444\n', '{}'),
    /register/,
    'workspace auditConfig',
  );
  throws(
    () => checkAuditConfig('', '{"pnpm":{"auditConfig":{"ignoreCves":["CVE-1"]}}}'),
    /register/,
    'package.json auditConfig',
  );
  throws(
    () => parseExceptions(register(exception(), exception()), TODAY),
    /duplicate/,
    'duplicate exception',
  );

  // The committed register must itself be valid today.
  parseExceptions(readFileSync(EXCEPTIONS_PATH, 'utf8'), new Date().toISOString().slice(0, 10));
  checks += 1;

  process.stdout.write(`dependency-audit-gate self-test: all ${checks} checks passed\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === '--self-test') selfTest();
    else if (process.argv.length === 2) run();
    else throw new GateError('usage: dependency-audit-gate.mjs [--self-test]');
  } catch (error) {
    process.stderr.write(
      `dependency audit gate: FAILED CLOSED: ${error instanceof GateError ? error.message : error.stack}\n`,
    );
    process.exit(1);
  }
}
