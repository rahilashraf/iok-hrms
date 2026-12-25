import { randomBytes, randomUUID } from 'node:crypto';
import { API_ORIGIN, WEB_ORIGIN } from '../env';
import {
  createAccount,
  DESKTOP_AGENT,
  grantCustomPermissions,
  loginViaApi,
  signedInAccount,
  tag,
  nextEmployeeId,
} from './fixtures';
import { addDays, call, customRole, link, type Signed, scopedAccount, today } from './scoped-world';

/**
 * The synthetic world of the Batch 2.11 browser tests (documents, qualifications,
 * eligibility). Synthetic people and generated files only; the API under test stores bytes in
 * its in-memory test store (DOCUMENT_STORAGE=memory, never production).
 *
 * People: T works in School (teacher) and Weekend (helper); S (Weekend) supervises T's Weekend
 * assignment; M is a minor in School.
 *
 * Accounts (each through the real sign-in; unit-scope grants with MFA):
 * - owner (OWNER); admin (ADMIN: non-restricted read and manage, P12c);
 * - hr: ADMIN + documents.verify (an HR officer);
 * - safeguarding: ADMIN + read_minors + documents.read_restricted + documents.verify;
 * - payroll (PAYROLL_STAFF: no documents);
 * - schoolManager / weekendManager: PROGRAM documents.read, manage, verify;
 * - supervisor: ASSIGNED_PEOPLE documents.read, anchored at S;
 * - employee: EMPLOYEE linked to T (documents.read at SELF only).
 */
export interface DocumentsWorld {
  owner: Signed;
  admin: Signed;
  hr: Signed;
  safeguarding: Signed;
  payroll: Signed;
  schoolManager: Signed;
  weekendManager: Signed;
  supervisor: Signed;
  employee: Signed;
  programs: { school: string; weekend: string };
  people: Record<
    'T' | 'S' | 'M',
    { id: string; name: string; assignments: Record<string, string> }
  >;
  categories: Record<
    'restricted' | 'restrictedSelf' | 'certificates' | 'contracts',
    { id: string; name: string }
  >;
  docs: Record<
    | 'restricted'
    | 'restrictedSelf'
    | 'certificate'
    | 'contract'
    | 'schoolForm'
    | 'weekendForm'
    | 'minorCert',
    { id: string; versionId: string; title: string }
  >;
}

/** A small valid PDF with random content (never a real document). */
export function syntheticPdf(label = 'synthetic'): Buffer {
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n% ${label} test document - not a real record\n`),
    Buffer.from(randomBytes(256).toString('hex')),
    Buffer.from('\ntrailer\n<< >>\n%%EOF\n'),
  ]);
}

export function syntheticPng(): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
    Buffer.from('IHDR'),
    Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
    randomBytes(4),
    Buffer.from([0, 0, 0, 8]),
    Buffer.from('IDAT'),
    randomBytes(12),
    Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
  ]);
}

export function syntheticJpeg(): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0'),
    randomBytes(64),
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** Upload through the API (fixture setup), as `who`. */
export async function uploadVia(
  who: Signed,
  personId: string,
  metadata: Record<string, unknown>,
  file: Buffer = syntheticPdf(),
): Promise<{ id: string; versionId: string; title: string }> {
  const form = new FormData();
  form.append('metadata', JSON.stringify(metadata));
  form.append(
    'file',
    new Blob([new Uint8Array(file)], { type: 'application/pdf' }),
    'synthetic.pdf',
  );
  const res = await fetch(`${API_ORIGIN}/api/v1/people/${personId}/documents`, {
    method: 'POST',
    headers: {
      origin: WEB_ORIGIN,
      'user-agent': DESKTOP_AGENT,
      cookie: who.session.cookie,
      'x-csrf-token': who.session.csrf,
      'idempotency-key': randomUUID(),
    },
    body: form,
  });
  const text = await res.text();
  if (res.status !== 201) throw new Error(`upload: ${res.status} ${text.slice(0, 300)}`);
  const body = JSON.parse(text) as { id: string; title: string; currentVersion: { id: string } };
  return { id: body.id, versionId: body.currentVersion.id, title: body.title };
}

/** Add a version through the API (fixture: "someone else meanwhile"). */
export async function addVersionVia(
  who: Signed,
  documentId: string,
  version: number,
  extra: Record<string, unknown> = {},
): Promise<number> {
  const form = new FormData();
  form.append('metadata', JSON.stringify({ version, ...extra }));
  form.append(
    'file',
    new Blob([new Uint8Array(syntheticPdf('meanwhile'))], { type: 'application/pdf' }),
    'meanwhile.pdf',
  );
  const res = await fetch(`${API_ORIGIN}/api/v1/documents/${documentId}/versions`, {
    method: 'POST',
    headers: {
      origin: WEB_ORIGIN,
      'user-agent': DESKTOP_AGENT,
      cookie: who.session.cookie,
      'x-csrf-token': who.session.csrf,
      'idempotency-key': randomUUID(),
    },
    body: form,
  });
  return res.status;
}

export async function buildDocumentsWorld(): Promise<DocumentsWorld> {
  const owner = await signedInAccount(['OWNER'], { displayName: `Docs Owner ${tag()}` });
  const admin = await signedInAccount(['ADMIN'], { displayName: `Docs Admin ${tag()}` });
  const hr = await signedInAccount(['ADMIN'], { displayName: `HR Officer ${tag()}` });
  await grantCustomPermissions(hr.account.id, ['documents.verify', 'workforce.read_protected']);
  const safeguarding = await signedInAccount(['ADMIN'], { displayName: `Safeguarding ${tag()}` });
  await grantCustomPermissions(safeguarding.account.id, [
    'workforce.read_minors',
    'documents.read_restricted',
    'documents.verify',
  ]);
  const payroll = await signedInAccount(['PAYROLL_STAFF'], { displayName: `Payroll ${tag()}` });

  const school = (
    await call<{ id: string }>(owner, 'POST', '/organization/programs', {
      name: `Docs School ${tag()}`,
    })
  ).id;
  const weekend = (
    await call<{ id: string }>(owner, 'POST', '/organization/programs', {
      name: `Docs Weekend ${tag()}`,
    })
  ).id;
  const teacher = (
    await call<{ id: string }>(owner, 'POST', '/organization/positions', {
      title: `Docs Teacher ${tag()}`,
    })
  ).id;
  const helper = (
    await call<{ id: string }>(owner, 'POST', '/organization/positions', {
      title: `Docs Helper ${tag()}`,
    })
  ).id;

  async function person(
    given: string,
    work: { key: string; program: string; position: string }[],
    ageCategory: 'KNOWN_ADULT' | 'KNOWN_MINOR' = 'KNOWN_ADULT',
  ) {
    // Letters only (names reject digits); each hex digit maps to its own letter, so names stay
    // unique across reruns and never trip duplicate detection.
    const family = `Docs${tag().replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)] ?? 'x')}`;
    const created = await call<{ id: string }>(owner, 'POST', '/people', {
      employeeId: await nextEmployeeId(),
      legalGivenNames: given,
      legalFamilyName: family,
      ageCategory,
    });
    const engagement = await call<{ id: string }>(
      safeguarding,
      'POST',
      `/people/${created.id}/engagements`,
      {
        kind: 'EMPLOYMENT',
        startDate: addDays(today, -120),
      },
    );
    const assignments: Record<string, string> = {};
    for (const w of work) {
      assignments[w.key] = (
        await call<{ id: string }>(
          safeguarding,
          'POST',
          `/engagements/${engagement.id}/assignments`,
          {
            positionId: w.position,
            programId: w.program,
            startDate: addDays(today, -90),
          },
        )
      ).id;
    }
    return { id: created.id, name: `${given} ${family}`, assignments };
  }
  const T = await person('Tasnim', [
    { key: 'school', program: school, position: teacher },
    { key: 'weekend', program: weekend, position: helper },
  ]);
  const S = await person('Saad', [{ key: 'weekend', program: weekend, position: helper }]);
  const M = await person(
    'Mariam',
    [{ key: 'school', program: school, position: helper }],
    'KNOWN_MINOR',
  );
  await call(
    admin,
    'POST',
    `/assignments/${T.assignments.weekend}/supervision`,
    { supervisorPersonId: S.id, kind: 'PRIMARY', startDate: addDays(today, -30) },
    { key: true },
  );

  const category = async (name: string, body: Record<string, unknown>) => {
    const c = await call<{ id: string; name: string }>(
      owner,
      'POST',
      '/organization/document-categories',
      {
        name: `${name} ${tag()}`,
        ...body,
      },
    );
    return { id: c.id, name: c.name };
  };
  const categories = {
    restricted: await category('Police check', { restricted: true }),
    restrictedSelf: await category('Medical note', {
      restricted: true,
      selfServiceVisibility: 'VISIBLE',
    }),
    certificates: await category('Certificate', {
      programVisible: true,
      selfServiceVisibility: 'VISIBLE',
      requiresExpiry: true,
    }),
    contracts: await category('Contract', {}),
  };

  // One tag per run: titles stay unique in a reused test database.
  const run = tag();
  const docs = {
    restricted: await uploadVia(owner, T.id, {
      categoryId: categories.restricted.id,
      title: `Restricted vulnerable-sector check ${run}`,
    }),
    restrictedSelf: await uploadVia(owner, T.id, {
      categoryId: categories.restrictedSelf.id,
      title: `Restricted but self-visible note ${run}`,
    }),
    certificate: await uploadVia(owner, T.id, {
      categoryId: categories.certificates.id,
      title: `First aid certificate ${run}`,
      expiresOn: addDays(today, 20),
    }),
    contract: await uploadVia(owner, T.id, {
      categoryId: categories.contracts.id,
      title: `Employment contract ${run}`,
    }),
    schoolForm: await uploadVia(owner, T.id, {
      categoryId: categories.contracts.id,
      title: `School placement form ${run}`,
      assignmentId: T.assignments.school,
    }),
    weekendForm: await uploadVia(owner, T.id, {
      categoryId: categories.contracts.id,
      title: `Weekend placement form ${run}`,
      assignmentId: T.assignments.weekend,
    }),
    minorCert: await uploadVia(owner, M.id, {
      categoryId: categories.certificates.id,
      title: `Minor certificate ${run}`,
      expiresOn: addDays(today, 10),
    }),
  };

  const programDocs = await customRole(
    'Program documents manager',
    [
      'workforce.read',
      'assignments.manage',
      'documents.read',
      'documents.manage',
      'documents.verify',
    ],
    ['PROGRAM'],
  );
  const supervisorDocs = await customRole(
    'Supervisor documents',
    ['workforce.read', 'documents.read'],
    ['ASSIGNED_PEOPLE'],
  );
  const schoolManager = await scopedAccount('School Docs Manager', [
    { roleId: programDocs, scopeType: 'PROGRAM', scopeId: school },
  ]);
  const weekendManager = await scopedAccount('Weekend Docs Manager', [
    { roleId: programDocs, scopeType: 'PROGRAM', scopeId: weekend },
  ]);
  const supervisor = await scopedAccount(
    'Supervisor Saad',
    [{ roleId: supervisorDocs, scopeType: 'ASSIGNED_PEOPLE', scopeId: S.id }],
    S.id,
  );
  const employeeAccount = await createAccount(['EMPLOYEE'], {
    displayName: `Employee Tasnim ${tag()}`,
  });
  await link(employeeAccount.id, T.id);
  const employeeSession = await loginViaApi(employeeAccount);
  const employee: Signed = {
    account: employeeAccount,
    session: employeeSession,
    cookieValue: employeeSession.cookie.replace(/^iok_session=/, ''),
  };
  return {
    owner,
    admin,
    hr,
    safeguarding,
    payroll,
    schoolManager,
    weekendManager,
    supervisor,
    employee,
    programs: { school, weekend },
    people: { T, S, M },
    categories,
    docs,
  };
}
