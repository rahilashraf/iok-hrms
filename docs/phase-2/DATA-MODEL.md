# Phase 2 Proposed Data Model

Status: **proposal for review. No migration has been written or applied.** The Prisma below is
illustrative and will be refined in each batch's PR. Hand-written SQL (CHECKs, partial indexes,
triggers) is listed separately, because Prisma cannot express it **[Existing convention]**.

Conventions **[Existing]**:

- `uuid(7)` primary keys;
- `timestamptz(3)` timestamps;
- snake_case table and column names via `@@map` and `@map`;
- `citext` for case-insensitive names;
- `version` for optimistic concurrency;
- actor ids without foreign keys, so history survives account changes;
- no hard deletes.

Effective dates use `@db.Date` (calendar days in the organization time zone)
[Proposal, ARCHITECTURE §4.3].

## 1. Entity-relationship overview

```
organizations (singleton)

legal_employers ◄────────────── engagements ───────────► persons ◄──── users.person_id (0..1, unique)
                                    │  (person_id, kind,          ▲  ▲
                                    │   legal_employer_id?)       │  │
departments ◄─┐                     ▼                             │  │
 (parent_id)  │                 assignments ─────────────────────-┘  │ (person_id denormalized,
programs ◄────┼──────────────── (position, department?, program?,   │  composite FK to engagement)
positions ◄───┘                  work_location?)                     │
work_locations ◄──────────────────┘   │                              │
                                      ▼                              │
department_programs              assignment_supervisors ── supervisor_person_id ┘
(department, program, dates)

persons ─┬─ person_contact_points         persons ─┬─ workforce_documents ── workforce_document_versions
         ├─ person_protected_details (1:1)          ├─ person_qualifications ── qualification_types
         ├─ person_emergency_contacts               │                               ▲
         ├─ person_duplicate_reviews                 └─ (eligibility derived from) eligibility_requirements
         └─ workforce_revisions (append-only; all workforce entities)

user_role_grants.scope_id ──(validated by trigger)──► departments | programs | persons
```

## 2. Proposed Prisma models

```prisma
// ---------------------------------------------------------------------------
// Organization structure (Batch 2.1)
// ---------------------------------------------------------------------------

enum RecordStatus {
  ACTIVE
  INACTIVE

  @@map("record_status")
}

/// The single IOK organization. Exactly one row (singleton guard in SQL).
model Organization {
  id          String   @id @default(uuid(7)) @db.Uuid
  singleton   Boolean  @default(true) @unique(map: "organizations_singleton_key")
  displayName String   @map("display_name") @db.VarChar(200)
  timezone    String   @default("America/Toronto") @db.VarChar(64)
  createdAt   DateTime @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt   DateTime @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  updatedById String?  @map("updated_by_id") @db.Uuid
  version     Int      @default(1)

  @@map("organizations")
}

model LegalEmployer {
  id            String       @id @default(uuid(7)) @db.Uuid
  legalName     String       @unique(map: "legal_employers_legal_name_key") @map("legal_name") @db.Citext
  operatingName String?      @map("operating_name") @db.VarChar(200)
  status        RecordStatus @default(ACTIVE)
  createdById   String?      @map("created_by_id") @db.Uuid
  updatedById   String?      @map("updated_by_id") @db.Uuid
  createdAt     DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt     DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version       Int          @default(1)

  engagements Engagement[]

  @@map("legal_employers")
}

model Department {
  id                 String       @id @default(uuid(7)) @db.Uuid
  name               String       @unique(map: "departments_name_key") @db.Citext
  code               String?      @unique(map: "departments_code_key") @db.Citext   // optional short code
  description        String?      @db.VarChar(500)
  parentDepartmentId String?      @map("parent_department_id") @db.Uuid
  status             RecordStatus @default(ACTIVE)
  createdById        String?      @map("created_by_id") @db.Uuid
  updatedById        String?      @map("updated_by_id") @db.Uuid
  createdAt          DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt          DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version            Int          @default(1)

  parent      Department?         @relation("DepartmentTree", fields: [parentDepartmentId], references: [id], onDelete: Restrict, map: "departments_parent_fkey")
  children    Department[]        @relation("DepartmentTree")
  programs    DepartmentProgram[]
  assignments Assignment[]

  @@index([parentDepartmentId], map: "departments_parent_idx")
  @@map("departments")
}

model Program {
  id          String       @id @default(uuid(7)) @db.Uuid
  name        String       @unique(map: "programs_name_key") @db.Citext
  code        String?      @unique(map: "programs_code_key") @db.Citext
  description String?      @db.VarChar(500)
  status      RecordStatus @default(ACTIVE)
  createdById String?      @map("created_by_id") @db.Uuid
  updatedById String?      @map("updated_by_id") @db.Uuid
  createdAt   DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt   DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version     Int          @default(1)

  departments DepartmentProgram[]
  assignments Assignment[]

  @@map("programs")
}

/// Effective-dated association. Informational; never widens access.
model DepartmentProgram {
  id           String    @id @default(uuid(7)) @db.Uuid
  departmentId String    @map("department_id") @db.Uuid
  programId    String    @map("program_id") @db.Uuid
  startDate    DateTime  @map("start_date") @db.Date
  endDate      DateTime? @map("end_date") @db.Date
  createdById  String?   @map("created_by_id") @db.Uuid
  createdAt    DateTime  @default(now()) @map("created_at") @db.Timestamptz(3)
  endedById    String?   @map("ended_by_id") @db.Uuid
  version      Int       @default(1)

  department Department @relation(fields: [departmentId], references: [id], onDelete: Restrict, map: "department_programs_department_fkey")
  program    Program    @relation(fields: [programId], references: [id], onDelete: Restrict, map: "department_programs_program_fkey")

  @@index([programId], map: "department_programs_program_idx")
  @@map("department_programs")
}

model Position {
  id          String       @id @default(uuid(7)) @db.Uuid
  title       String       @unique(map: "positions_title_key") @db.Citext
  code        String?      @unique(map: "positions_code_key") @db.Citext
  category    String?      @db.VarChar(100)        // free-text label (Decision P3)
  description String?      @db.VarChar(500)
  status      RecordStatus @default(ACTIVE)
  createdById String?      @map("created_by_id") @db.Uuid
  updatedById String?      @map("updated_by_id") @db.Uuid
  createdAt   DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt   DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version     Int          @default(1)

  assignments Assignment[]

  @@map("positions")
}

/// Physical site (named WorkLocation to avoid clashing with validation `location`; Decision P5).
model WorkLocation {
  id           String       @id @default(uuid(7)) @db.Uuid
  name         String       @unique(map: "work_locations_name_key") @db.Citext
  addressLine1 String?      @map("address_line1") @db.VarChar(200)
  addressLine2 String?      @map("address_line2") @db.VarChar(200)
  city         String?      @db.VarChar(100)
  province     String?      @db.VarChar(50)
  postalCode   String?      @map("postal_code") @db.VarChar(20)
  timezone     String?      @db.VarChar(64)        // null = organization time zone
  status       RecordStatus @default(ACTIVE)
  createdById  String?      @map("created_by_id") @db.Uuid
  updatedById  String?      @map("updated_by_id") @db.Uuid
  createdAt    DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt    DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version      Int          @default(1)

  assignments Assignment[]

  @@map("work_locations")
}

// ---------------------------------------------------------------------------
// People (Batch 2.3) and account link (Batch 2.5)
// ---------------------------------------------------------------------------

enum PersonStatus {
  ACTIVE
  INACTIVE
  MERGED

  @@map("person_status")
}

model Person {
  id                 String       @id @default(uuid(7)) @db.Uuid
  legalGivenNames    String       @map("legal_given_names") @db.VarChar(200)
  legalFamilyName    String?      @map("legal_family_name") @db.VarChar(200)
  preferredName      String?      @map("preferred_name") @db.VarChar(200)
  status             PersonStatus @default(ACTIVE)
  mergedIntoPersonId String?      @map("merged_into_person_id") @db.Uuid
  mergedAt           DateTime?    @map("merged_at") @db.Timestamptz(3)
  createdById        String?      @map("created_by_id") @db.Uuid
  updatedById        String?      @map("updated_by_id") @db.Uuid
  createdAt          DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt          DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version            Int          @default(1)

  mergedInto        Person?                  @relation("PersonMerge", fields: [mergedIntoPersonId], references: [id], onDelete: Restrict, map: "persons_merged_into_fkey")
  mergedFrom        Person[]                 @relation("PersonMerge")
  user              User?                    // via users.person_id (Batch 2.5)
  protectedDetails  PersonProtectedDetails?
  contactPoints     PersonContactPoint[]
  emergencyContacts PersonEmergencyContact[]
  engagements       Engagement[]
  assignments       Assignment[]
  supervising       AssignmentSupervisor[]
  documents         WorkforceDocument[]
  qualifications    PersonQualification[]

  @@index([status], map: "persons_status_idx")
  @@map("persons")
}

/// Tier 2 (workforce.read_protected). 1:1, created on first write.
model PersonProtectedDetails {
  personId      String    @id @map("person_id") @db.Uuid
  dateOfBirth   DateTime? @map("date_of_birth") @db.Date        // Decision P7
  minorDeclared Boolean   @default(false) @map("minor_declared")
  updatedById   String?   @map("updated_by_id") @db.Uuid
  updatedAt     DateTime  @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version       Int       @default(1)

  person Person @relation(fields: [personId], references: [id], onDelete: Restrict, map: "person_protected_details_person_fkey")

  @@map("person_protected_details")
}

enum ContactKind {
  EMAIL
  PHONE

  @@map("contact_kind")
}

enum ContactPurpose {
  WORK      // tier 1
  PERSONAL  // tier 2

  @@map("contact_purpose")
}

model PersonContactPoint {
  id           String         @id @default(uuid(7)) @db.Uuid
  personId     String         @map("person_id") @db.Uuid
  kind         ContactKind
  purpose      ContactPurpose
  value        String         @db.VarChar(320)       // normalized (lower-case email, E.164 phone)
  isPrimary    Boolean        @default(false) @map("is_primary")
  status       RecordStatus   @default(ACTIVE)
  createdById  String?        @map("created_by_id") @db.Uuid
  createdAt    DateTime       @default(now()) @map("created_at") @db.Timestamptz(3)
  archivedById String?        @map("archived_by_id") @db.Uuid
  archivedAt   DateTime?      @map("archived_at") @db.Timestamptz(3)
  version      Int            @default(1)

  person Person @relation(fields: [personId], references: [id], onDelete: Restrict, map: "person_contact_points_person_fkey")

  @@index([personId], map: "person_contact_points_person_idx")
  @@index([kind, value], map: "person_contact_points_value_idx")   // duplicate detection
  @@map("person_contact_points")
}

/// Tier 2. Third parties' data: minimal fields only (Decision P8).
model PersonEmergencyContact {
  id           String       @id @default(uuid(7)) @db.Uuid
  personId     String       @map("person_id") @db.Uuid
  name         String       @db.VarChar(200)
  relationship String?      @db.VarChar(100)
  phone        String       @db.VarChar(32)
  priority     Int          @default(1) @db.SmallInt
  status       RecordStatus @default(ACTIVE)
  createdById  String?      @map("created_by_id") @db.Uuid
  updatedById  String?      @map("updated_by_id") @db.Uuid
  createdAt    DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt    DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version      Int          @default(1)

  person Person @relation(fields: [personId], references: [id], onDelete: Restrict, map: "person_emergency_contacts_person_fkey")

  @@index([personId], map: "person_emergency_contacts_person_idx")
  @@map("person_emergency_contacts")
}

enum DuplicateReviewStatus {
  CONFIRMED_DISTINCT
  MERGED

  @@map("duplicate_review_status")
}

model PersonDuplicateReview {
  id                String                @id @default(uuid(7)) @db.Uuid
  personId          String                @map("person_id") @db.Uuid
  candidatePersonId String                @map("candidate_person_id") @db.Uuid
  matchedRules      String[]              @map("matched_rules")   // e.g. {name,email}; no values
  status            DuplicateReviewStatus
  decidedById       String                @map("decided_by_id") @db.Uuid
  decidedAt         DateTime              @map("decided_at") @db.Timestamptz(3)
  reason            String?               @db.VarChar(1000)

  @@index([personId], map: "person_duplicate_reviews_person_idx")
  @@index([candidatePersonId], map: "person_duplicate_reviews_candidate_idx")
  @@map("person_duplicate_reviews")
}

/// Append-only record history for every workforce entity (triggers reject UPDATE/DELETE/TRUNCATE).
model WorkforceRevision {
  id                String   @id @default(uuid(7)) @db.Uuid
  entityType        String   @map("entity_type") @db.VarChar(40)  // person, engagement, assignment, …
  entityId          String   @map("entity_id") @db.Uuid
  personId          String?  @map("person_id") @db.Uuid           // for access filtering
  revision          Int                                            // = entity version after change
  changeKind        String   @map("change_kind") @db.VarChar(40)  // created, updated, ended, merged, linked…
  snapshot          Json     @db.JsonB                             // tier-1 fields
  protectedSnapshot Json?    @map("protected_snapshot") @db.JsonB  // tier-2 fields only
  reason            String?  @db.VarChar(1000)                     // redacted like audit reasons
  actorUserId       String?  @map("actor_user_id") @db.Uuid
  correlationId     String?  @map("correlation_id") @db.VarChar(128)
  recordedAt        DateTime @default(now()) @map("recorded_at") @db.Timestamptz(3)

  @@unique([entityType, entityId, revision], map: "workforce_revisions_entity_revision_key")
  @@index([personId, recordedAt(sort: Desc)], map: "workforce_revisions_person_idx")
  @@map("workforce_revisions")
}

// Batch 2.5: addition to the existing User model
// model User {
//   …existing fields…
//   personId String? @unique(map: "users_person_id_key") @map("person_id") @db.Uuid
//   person   Person? @relation(fields: [personId], references: [id], onDelete: Restrict, map: "users_person_id_fkey")
// }
// enum GrantRevocationReason { REVOKED ACCOUNT_DEACTIVATED ACCOUNT_UNLINKED }

// ---------------------------------------------------------------------------
// Engagements and assignments (Batch 2.4), supervision (Batch 2.7)
// ---------------------------------------------------------------------------

enum EngagementKind {
  EMPLOYMENT
  TEMPORARY_PAID
  VOLUNTEER

  @@map("engagement_kind")
}

enum EmploymentCategory {   // Decision P17
  FULL_TIME
  PART_TIME
  FIXED_TERM
  CASUAL

  @@map("employment_category")
}

enum EffectiveStatus {      // phase (UPCOMING/CURRENT/ENDED) is derived from dates
  ACTIVE
  CANCELLED

  @@map("effective_status")
}

enum EndReasonCategory {    // Decision P18
  COMPLETED
  RESIGNED
  ENDED_BY_ORGANIZATION
  OTHER

  @@map("end_reason_category")
}

model Engagement {
  id                 String              @id @default(uuid(7)) @db.Uuid
  personId           String              @map("person_id") @db.Uuid
  kind               EngagementKind
  legalEmployerId    String?             @map("legal_employer_id") @db.Uuid
  employmentCategory EmploymentCategory? @map("employment_category")
  startDate          DateTime            @map("start_date") @db.Date
  endDate            DateTime?           @map("end_date") @db.Date
  endReasonCategory  EndReasonCategory?  @map("end_reason_category")
  status             EffectiveStatus     @default(ACTIVE)
  cancelledAt        DateTime?           @map("cancelled_at") @db.Timestamptz(3)
  createdById        String?             @map("created_by_id") @db.Uuid
  updatedById        String?             @map("updated_by_id") @db.Uuid
  createdAt          DateTime            @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt          DateTime            @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version            Int                 @default(1)

  person        Person         @relation(fields: [personId], references: [id], onDelete: Restrict, map: "engagements_person_fkey")
  legalEmployer LegalEmployer? @relation(fields: [legalEmployerId], references: [id], onDelete: Restrict, map: "engagements_legal_employer_fkey")
  assignments   Assignment[]

  @@unique([id, personId], map: "engagements_id_person_key")   // target of the composite FK
  @@index([personId, status], map: "engagements_person_idx")
  @@index([legalEmployerId], map: "engagements_legal_employer_idx")
  @@map("engagements")
}

enum AssignmentKind {
  REGULAR
  SUPPLY_POOL

  @@map("assignment_kind")
}

model Assignment {
  id                String             @id @default(uuid(7)) @db.Uuid
  engagementId      String             @map("engagement_id") @db.Uuid
  personId          String             @map("person_id") @db.Uuid
  kind              AssignmentKind     @default(REGULAR)
  positionId        String             @map("position_id") @db.Uuid
  departmentId      String?            @map("department_id") @db.Uuid
  programId         String?            @map("program_id") @db.Uuid
  workLocationId    String?            @map("work_location_id") @db.Uuid
  startDate         DateTime           @map("start_date") @db.Date
  endDate           DateTime?          @map("end_date") @db.Date
  endReasonCategory EndReasonCategory? @map("end_reason_category")
  status            EffectiveStatus    @default(ACTIVE)
  cancelledAt       DateTime?          @map("cancelled_at") @db.Timestamptz(3)
  createdById       String?            @map("created_by_id") @db.Uuid
  updatedById       String?            @map("updated_by_id") @db.Uuid
  createdAt         DateTime           @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt         DateTime           @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version           Int                @default(1)

  engagement   Engagement             @relation(fields: [engagementId, personId], references: [id, personId], onDelete: Restrict, map: "assignments_engagement_person_fkey")
  person       Person                 @relation(fields: [personId], references: [id], onDelete: Restrict, map: "assignments_person_fkey")
  position     Position               @relation(fields: [positionId], references: [id], onDelete: Restrict, map: "assignments_position_fkey")
  department   Department?            @relation(fields: [departmentId], references: [id], onDelete: Restrict, map: "assignments_department_fkey")
  program      Program?               @relation(fields: [programId], references: [id], onDelete: Restrict, map: "assignments_program_fkey")
  workLocation WorkLocation?          @relation(fields: [workLocationId], references: [id], onDelete: Restrict, map: "assignments_work_location_fkey")
  supervisors  AssignmentSupervisor[]

  @@index([personId, status], map: "assignments_person_idx")
  @@index([engagementId], map: "assignments_engagement_idx")
  @@index([departmentId, status, endDate], map: "assignments_department_idx")
  @@index([programId, status, endDate], map: "assignments_program_idx")
  @@index([positionId], map: "assignments_position_idx")
  @@index([workLocationId], map: "assignments_work_location_idx")
  @@map("assignments")
}

enum SupervisorRole {
  PRIMARY
  ADDITIONAL

  @@map("supervisor_role")
}

model AssignmentSupervisor {
  id                 String          @id @default(uuid(7)) @db.Uuid
  assignmentId       String          @map("assignment_id") @db.Uuid
  supervisorPersonId String          @map("supervisor_person_id") @db.Uuid
  role               SupervisorRole  @default(PRIMARY)
  startDate          DateTime        @map("start_date") @db.Date
  endDate            DateTime?       @map("end_date") @db.Date
  status             EffectiveStatus @default(ACTIVE)
  createdById        String?         @map("created_by_id") @db.Uuid
  updatedById        String?         @map("updated_by_id") @db.Uuid
  createdAt          DateTime        @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt          DateTime        @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version            Int             @default(1)

  assignment Assignment @relation(fields: [assignmentId], references: [id], onDelete: Restrict, map: "assignment_supervisors_assignment_fkey")
  supervisor Person     @relation(fields: [supervisorPersonId], references: [id], onDelete: Restrict, map: "assignment_supervisors_supervisor_fkey")

  @@index([assignmentId, status], map: "assignment_supervisors_assignment_idx")
  @@index([supervisorPersonId, status, endDate], map: "assignment_supervisors_supervisor_idx")
  @@map("assignment_supervisors")
}

// ---------------------------------------------------------------------------
// Documents, qualifications, eligibility (Batch 2.9)
// ---------------------------------------------------------------------------

model DocumentCategory {
  id             String       @id @default(uuid(7)) @db.Uuid
  name           String       @unique(map: "document_categories_name_key") @db.Citext
  description    String?      @db.VarChar(500)
  restricted     Boolean      @default(false)           // needs documents.read_restricted
  requiresExpiry Boolean      @default(false) @map("requires_expiry")
  status         RecordStatus @default(ACTIVE)
  createdById    String?      @map("created_by_id") @db.Uuid
  updatedById    String?      @map("updated_by_id") @db.Uuid
  createdAt      DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt      DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version        Int          @default(1)

  documents WorkforceDocument[]

  @@map("document_categories")
}

enum DocumentStatus {
  ACTIVE
  ARCHIVED

  @@map("document_status")
}

model WorkforceDocument {
  id               String         @id @default(uuid(7)) @db.Uuid
  personId         String         @map("person_id") @db.Uuid
  categoryId       String         @map("category_id") @db.Uuid
  title            String         @db.VarChar(200)
  status           DocumentStatus @default(ACTIVE)
  currentVersionId String?        @unique(map: "workforce_documents_current_version_key") @map("current_version_id") @db.Uuid
  createdById      String         @map("created_by_id") @db.Uuid
  createdAt        DateTime       @default(now()) @map("created_at") @db.Timestamptz(3)
  archivedById     String?        @map("archived_by_id") @db.Uuid
  archivedAt       DateTime?      @map("archived_at") @db.Timestamptz(3)
  version          Int            @default(1)

  person   Person                     @relation(fields: [personId], references: [id], onDelete: Restrict, map: "workforce_documents_person_fkey")
  category DocumentCategory           @relation(fields: [categoryId], references: [id], onDelete: Restrict, map: "workforce_documents_category_fkey")
  versions WorkforceDocumentVersion[]

  @@index([personId, status], map: "workforce_documents_person_idx")
  @@map("workforce_documents")
}

enum VerificationStatus {
  UNVERIFIED
  VERIFIED
  REJECTED

  @@map("verification_status")
}

enum ScanStatus {
  NOT_SCANNED
  PENDING
  CLEAN
  REJECTED

  @@map("scan_status")
}

/// Immutable except verification columns (trigger-enforced).
model WorkforceDocumentVersion {
  id                 String             @id @default(uuid(7)) @db.Uuid
  documentId         String             @map("document_id") @db.Uuid
  versionNumber      Int                @map("version_number")
  storageKey         String             @unique(map: "workforce_document_versions_storage_key_key") @map("storage_key") @db.VarChar(200)
  sha256             Bytes              @db.ByteA
  byteSize           Int                @map("byte_size")
  mediaType          String             @map("media_type") @db.VarChar(100)
  originalFilename   String?            @map("original_filename") @db.VarChar(255)
  issuedOn           DateTime?          @map("issued_on") @db.Date
  expiresOn          DateTime?          @map("expires_on") @db.Date
  scanStatus         ScanStatus         @default(NOT_SCANNED) @map("scan_status")
  uploadedById       String             @map("uploaded_by_id") @db.Uuid
  uploadedAt         DateTime           @default(now()) @map("uploaded_at") @db.Timestamptz(3)
  verificationStatus VerificationStatus @default(UNVERIFIED) @map("verification_status")
  verifiedById       String?            @map("verified_by_id") @db.Uuid
  verifiedAt         DateTime?          @map("verified_at") @db.Timestamptz(3)
  verificationNote   String?            @map("verification_note") @db.VarChar(1000)

  document WorkforceDocument @relation(fields: [documentId], references: [id], onDelete: Restrict, map: "workforce_document_versions_document_fkey")

  @@unique([documentId, versionNumber], map: "workforce_document_versions_number_key")
  @@index([expiresOn], map: "workforce_document_versions_expires_idx")
  @@map("workforce_document_versions")
}

model QualificationType {
  id                    String       @id @default(uuid(7)) @db.Uuid
  name                  String       @unique(map: "qualification_types_name_key") @db.Citext
  description           String?      @db.VarChar(500)
  defaultValidityMonths Int?         @map("default_validity_months")
  requiresExpiry        Boolean      @default(false) @map("requires_expiry")
  status                RecordStatus @default(ACTIVE)
  createdById           String?      @map("created_by_id") @db.Uuid
  updatedById           String?      @map("updated_by_id") @db.Uuid
  createdAt             DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt             DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version               Int          @default(1)

  holders      PersonQualification[]
  requirements EligibilityRequirement[]

  @@map("qualification_types")
}

model PersonQualification {
  id                  String             @id @default(uuid(7)) @db.Uuid
  personId            String             @map("person_id") @db.Uuid
  qualificationTypeId String             @map("qualification_type_id") @db.Uuid
  issuedOn            DateTime?          @map("issued_on") @db.Date
  expiresOn           DateTime?          @map("expires_on") @db.Date
  evidenceVersionId   String?            @map("evidence_version_id") @db.Uuid   // a document version
  verificationStatus  VerificationStatus @default(UNVERIFIED) @map("verification_status")
  verifiedById        String?            @map("verified_by_id") @db.Uuid
  verifiedAt          DateTime?          @map("verified_at") @db.Timestamptz(3)
  verificationNote    String?            @map("verification_note") @db.VarChar(1000)
  status              RecordStatus       @default(ACTIVE)
  createdById         String             @map("created_by_id") @db.Uuid
  createdAt           DateTime           @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt           DateTime           @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version             Int                @default(1)

  person Person            @relation(fields: [personId], references: [id], onDelete: Restrict, map: "person_qualifications_person_fkey")
  type   QualificationType @relation(fields: [qualificationTypeId], references: [id], onDelete: Restrict, map: "person_qualifications_type_fkey")

  @@index([personId, status], map: "person_qualifications_person_idx")
  @@index([expiresOn], map: "person_qualifications_expires_idx")
  @@map("person_qualifications")
}

/// "Assignments matching these filters require qualification Y". Null filter = any.
model EligibilityRequirement {
  id                  String          @id @default(uuid(7)) @db.Uuid
  name                String          @unique(map: "eligibility_requirements_name_key") @db.Citext
  qualificationTypeId String          @map("qualification_type_id") @db.Uuid
  positionId          String?         @map("position_id") @db.Uuid
  departmentId        String?         @map("department_id") @db.Uuid
  programId           String?         @map("program_id") @db.Uuid
  engagementKind      EngagementKind? @map("engagement_kind")
  status              RecordStatus    @default(ACTIVE)
  createdById         String?         @map("created_by_id") @db.Uuid
  updatedById         String?         @map("updated_by_id") @db.Uuid
  createdAt           DateTime        @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt           DateTime        @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version             Int             @default(1)

  qualificationType QualificationType @relation(fields: [qualificationTypeId], references: [id], onDelete: Restrict, map: "eligibility_requirements_type_fkey")

  @@map("eligibility_requirements")
}
```

## 3. Hand-written SQL (per migration)

### 3.1 Organization structure (Batch 2.1)

| Object                          | Rule                                                                                                                                                                             |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations_singleton_check` | `CHECK (singleton)`. With the unique index, at most one row                                                                                                                      |
| Seed                            | One `organizations` row. Display name per [Decision P2]; time zone `America/Toronto` **[Confirmed]**. **No departments, programs, positions, locations or employers are seeded** |
| `departments_no_cycle` trigger  | Refuses a `parent_department_id` that would create a cycle (recursive check, depth cap 32) or point to itself                                                                    |
| Name checks                     | `char_length(btrim(name)) >= 2` on every reference table                                                                                                                         |
| `department_programs`           | `CHECK (end_date IS NULL OR end_date >= start_date)`. Partial unique `(department_id, program_id) WHERE end_date IS NULL`                                                        |
| Time zone check                 | `timezone` must be a valid IANA zone (validated by the API against `Intl.supportedValuesOf('timeZone')`; database CHECK `timezone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)*$'`)          |

### 3.2 People (Batch 2.3)

| Object                     | Rule                                                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `persons_merge_check`      | `(status = 'MERGED') = (merged_into_person_id IS NOT NULL AND merged_at IS NOT NULL)`; `merged_into_person_id <> id`              |
| `persons_name_check`       | Given names non-blank; family and preferred names null or non-blank                                                               |
| Search index               | `CREATE INDEX persons_search_idx ON persons (lower(legal_given_names                                                              |     | ' ' |     | coalesce(legal_family_name,'') |     | ' ' |     | coalesce(preferred_name,'')) text_pattern_ops)`. Duplicate-detection index on `lower(unaccent-free normalized full name)`; the normalized form is computed by the application into a stored `name_key` column if the expression proves insufficient |
| `person_contact_points`    | `CHECK` on value format per kind. Partial unique `(person_id, kind, purpose) WHERE is_primary AND status = 'ACTIVE'`              |
| `person_protected_details` | `date_of_birth` between 1900-01-01 and `current_date` (CHECK on insert/update via trigger, since `current_date` is not immutable) |
| `workforce_revisions`      | Append-only triggers, the same pattern as `audit_events` (reject UPDATE, DELETE, TRUNCATE)                                        |
| `person_duplicate_reviews` | `person_id <> candidate_person_id`; append-only                                                                                   |

### 3.3 Account link (Batch 2.5)

| Object                                                            | Rule                                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `ALTER TABLE users ADD COLUMN person_id uuid`                     | Nullable, no default: metadata-only, instant. **No backfill**                              |
| `users_person_id_key`                                             | `CREATE UNIQUE INDEX` (on an all-null column at release: instant)                          |
| `users_person_id_fkey`                                            | `REFERENCES persons(id) ON DELETE RESTRICT` (validates instantly on all-null)              |
| `ALTER TYPE grant_revocation_reason ADD VALUE 'ACCOUNT_UNLINKED'` | Its own migration, because a new enum value cannot be used in the transaction that adds it |

### 3.4 Engagements and assignments (Batch 2.4)

| Object                                              | Rule                                                                                                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `engagements_kind_employer_check`                   | `(kind = 'VOLUNTEER') = (legal_employer_id IS NULL)`; `employment_category IS NULL OR kind <> 'VOLUNTEER'`                                                                                             |
| `engagements_dates_check`                           | `end_date IS NULL OR end_date >= start_date`; `(status = 'CANCELLED') = (cancelled_at IS NOT NULL)`; `end_reason_category IS NULL OR end_date IS NOT NULL`                                             |
| `engagements_no_overlap` (optional, [Decision P19]) | `EXCLUDE USING gist (person_id WITH =, kind WITH =, coalesce(legal_employer_id, '0…0') WITH =, daterange(start_date, end_date, '[]') WITH &&) WHERE (status = 'ACTIVE')`; needs `btree_gist`           |
| `assignments_unit_check`                            | `department_id IS NOT NULL OR program_id IS NOT NULL` [Decision P20]                                                                                                                                   |
| `assignments_dates_check`                           | As for engagements                                                                                                                                                                                     |
| `assignments_within_engagement` trigger             | On insert or update of an assignment, and on update of an engagement's dates, verify containment (`assignment.start >= engagement.start`, end within). Fires on both tables, so neither side can drift |
| `assignment_supervisors_not_self` trigger           | `supervisor_person_id <> (SELECT person_id FROM assignments WHERE id = assignment_id)`                                                                                                                 |
| `assignment_supervisors_dates_check`                | As above. Supervision dates lie within the assignment (trigger)                                                                                                                                        |
| Duplicate assignment guard                          | Application check under the person lock: same engagement, position, department, program and kind with overlapping dates is refused                                                                     |

### 3.5 Scoped grants (Batch 2.7)

| Object                                                                               | Rule                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user_role_grants_scope_ref` trigger (insert, and update of `scope_type`/`scope_id`) | DEPARTMENT: `scope_id` exists in `departments` with status ACTIVE. PROGRAM: exists in `programs`, ACTIVE. ASSIGNED_PEOPLE: `scope_id = (SELECT person_id FROM users WHERE id = NEW.user_id)` and that is not null. Otherwise raise |
| Unit deactivation guard                                                              | Trigger on `departments`/`programs` status → INACTIVE: refuse while unrevoked grants reference the id                                                                                                                              |

### 3.6 Documents (Batch 2.9)

| Object                                          | Rule                                                                                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workforce_document_versions_immutable` trigger | UPDATE may change only `verification_status`, `verified_by_id`, `verified_at`, `verification_note` and `scan_status`. DELETE and TRUNCATE are rejected |
| `workforce_document_versions_verify_check`      | `(verification_status = 'UNVERIFIED') = (verified_by_id IS NULL AND verified_at IS NULL)`; `verified_by_id <> uploaded_by_id`                          |
| `workforce_document_versions_size_check`        | `byte_size BETWEEN 1 AND 10485760`; `octet_length(sha256) = 32`; `media_type IN ('application/pdf','image/jpeg','image/png')`                          |
| `workforce_documents_current_version`           | Composite check (trigger): the current version belongs to the same document                                                                            |
| Person qualifications                           | `expires_on IS NULL OR issued_on IS NULL OR expires_on >= issued_on`; the verification pairing check as above                                          |

## 4. Effective-dated relationships

| Relationship           | Columns                                                                | "Current or upcoming" predicate (used by every scope resolver)                    |
| ---------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Engagement             | `start_date`, `end_date`, `status`                                     | `status = 'ACTIVE' AND (end_date IS NULL OR end_date >= :today)`                  |
| Assignment             | Same                                                                   | Same                                                                              |
| Assignment supervision | Same                                                                   | Same, **and** `start_date <= :today` (supervision gives access only once started) |
| Department–program     | `start_date`, `end_date`                                               | `end_date IS NULL OR end_date >= :today`                                          |
| Role grant             | `valid_from`, `valid_until`, `revoked_at` (timestamptz) **[Existing]** | Unchanged                                                                         |

- `:today` is computed **once per request** in the organization's time zone (from
  `organizations.timezone`) and passed as a parameter. It is never `current_date`, which would
  use the database session's time zone.
- Tests use the injected `Clock` **[Existing]**.

## 5. Indexing strategy

The query patterns and the indexes that serve them:

| Query                                                                          | Index                                                                                                               |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Directory search by name (prefix or contains); sort by family then given names | `persons_search_idx`, plus sorting by `(lower(legal_family_name), lower(legal_given_names), id)` (expression index) |
| Scope predicate "person has a current assignment in department X"              | `assignments_department_idx (department_id, status, end_date)` + `assignments_person_idx`                           |
| Same for a program                                                             | `assignments_program_idx`                                                                                           |
| ASSIGNED_PEOPLE predicate                                                      | `assignment_supervisors_supervisor_idx (supervisor_person_id, status, end_date)` → `assignment_id` → person         |
| Person detail (engagements, assignments, supervisors)                          | `engagements_person_idx`, `assignments_person_idx`, `assignment_supervisors_assignment_idx`                         |
| Duplicate detection                                                            | Name key index; `person_contact_points_value_idx (kind, value)`                                                     |
| Expiring documents and qualifications (next N days)                            | `*_expires_idx`                                                                                                     |
| History                                                                        | `workforce_revisions_person_idx (person_id, recorded_at desc)`                                                      |
| Grant scope validity and unit deactivation guard                               | Existing `user_role_grants` indexes, plus a new `(scope_type, scope_id) WHERE revoked_at IS NULL` partial index     |

**Performance gate:**

- Batch 2.12 repeats the Batch 10 performance smoke test with about 5,000 synthetic people and
  about 15,000 assignments.
- Every scoped list must stay index-driven (checked with `EXPLAIN`).

## 6. Historical preservation, deactivation and deletion

| Entity                              | Ends by                                                | Deletion                               |
| ----------------------------------- | ------------------------------------------------------ | -------------------------------------- |
| Reference data                      | `status = INACTIVE` (guarded by reference checks)      | Never                                  |
| Person                              | `INACTIVE` or `MERGED`                                 | Never (retention: [Decision P16])      |
| Contact points, emergency contacts  | `ARCHIVED`/`INACTIVE`                                  | Never                                  |
| Engagement, assignment, supervision | `end_date` (+ reason); `CANCELLED` if entered in error | Never                                  |
| Documents                           | `ARCHIVED`; versions immutable                         | Never in Phase 2; storage objects kept |
| Revisions, duplicate reviews        | Append-only                                            | Never (database triggers)              |

All foreign keys are `ON DELETE RESTRICT`, so an accidental `DELETE` fails. That makes the
**[Existing]** rule "no destructive operations" structural.

## 7. Concurrency and lock order

| Technique                                   | Applies to                                                                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version` (optimistic, `409 CONFLICT`)      | Every `PATCH` or state change; the client sends the version it read                                                                                                |
| `persons` row lock (`SELECT … FOR UPDATE`)  | Every mutation of a Person's engagements, assignments, supervision, contacts, documents or qualifications. This serializes overlap and duplicate checks per Person |
| Access-control advisory lock **[Existing]** | Taken **first** by linking, unlinking, merging, scoped-grant creation and unit deactivation (they interact with grants or users)                                   |

**Global lock order** (extends the Phase 1 order):

```
access-control advisory lock
  → users
  → persons (ascending id when two persons are involved, e.g. merge)
  → engagements → assignments → assignment_supervisors
  → person_contact_points / person_emergency_contacts / person_protected_details
  → workforce_documents → workforce_document_versions / person_qualifications
  → user_role_grants
```

- **Reference-data mutations** lock only their own row.
- **Unit deactivation** takes the access-control lock first, because it checks grants.
- **Concurrency tests**, one per race in [`TEST-AND-ACCEPTANCE-PLAN.md`](TEST-AND-ACCEPTANCE-PLAN.md#4-concurrency-tests),
  pin the outcomes.

## 8. Audit events (proposed actions)

Every row commits atomically with the change **[Existing]**. `details` holds ids and
changed-field names only, never names, dates of birth or contact values.

| Area                         | Actions                                                                                                                                                                                                                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization                 | `organization.updated`; `organization.legal_employer.{created,updated,deactivated,reactivated}`; the same for `department`, `program`, `position`, `work_location`, `document_category`, `qualification_type` and `eligibility_requirement`; `organization.department_program.{linked,ended}` |
| People                       | `workforce.person.{created,updated,deactivated,reactivated,merged}`; `workforce.person.duplicate_confirmed`; `workforce.person.protected_updated`; `workforce.person.protected_viewed`; `workforce.contact.{added,updated,archived}`; `workforce.emergency_contact.{added,updated,archived}`  |
| Account link                 | `workforce.account.{linked,unlinked}`; also `access.grant.revoked` with `viaAccountUnlink`                                                                                                                                                                                                    |
| Engagements and assignments  | `workforce.engagement.{created,corrected,ended,cancelled}`; `workforce.assignment.{created,corrected,ended,cancelled}`; `workforce.supervisor.{added,ended,cancelled}`                                                                                                                        |
| Documents and qualifications | `workforce.document.{uploaded,version_added,archived,downloaded}`; `workforce.document.{verified,rejected}`; `workforce.qualification.{added,updated,verified,rejected,archived}`                                                                                                             |
| Refusals                     | `access.denied` (throttled) **[Existing]**; `access.escalation_blocked` with reasons `own_account_link`, `self_supervision`, `self_verification` and `merge_linked_accounts`                                                                                                                  |

Sensitive **reads** that are audited [Decision P31]:

- protected details;
- document downloads;
- record history of protected fields.

Ordinary directory reads are not audited, consistent with Phase 1 residual risk R-5.

## 9. Migration strategy

1. **Additive only.**
   - New tables, enums and indexes.
   - Phase 1 tables gain only `users.person_id` (nullable), one enum value, one partial index
     on `user_role_grants`, and triggers.
   - No Phase 1 column is altered or dropped.
2. **One migration per batch,** applied with `prisma migrate deploy` **[Existing]**. Drift is
   checked in CI. Permission catalogue changes (inserts, `RESERVED → ACTIVE`) live in the
   migration of the batch whose endpoints enforce them, with the catalogue test in the same PR.
3. **Built-in role changes** run only in a separately reviewed migration that sets
   `iok.allow_system_role_change` **[Existing]**:
   - OWNER gains each new organization-level permission;
   - ADMIN changes are [Decision P12].
4. **Enum additions** (`ALTER TYPE … ADD VALUE`) go in their own migration, before any
   migration that uses the value.
5. **Rehearsals:** each batch with a migration runs `scripts/backup-restore-rehearsal.sh`
   (extended to fingerprint the new tables) and the fresh-database `first-run.int-spec.ts`.
6. **Rollback:** forward-only **[Existing]**. Each migration's PR documents its
   fix-forward plan. Before deployment, take a backup per `BACKUP-RECOVERY.md`.
7. **Existing data:**
   - existing users, roles and grants are unchanged;
   - no grant gains coverage when the resolvers are registered, because no Phase 1 grant can
     have a unit scope (the API refused them, and the CHECK plus "no resolver" made any such
     row inert);
   - Batch 2.7 asserts this with a pre-flight query in the migration, which **fails** the
     migration if any unrevoked unit-scoped grant exists, instead of silently activating it.

## 10. Effect on existing User, Role and Permission records

| Record                            | Effect                                                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `users`                           | New nullable `person_id`. Existing rows stay null. `GET /users/:id` adds an optional `person` summary                                                                          |
| `roles`                           | Built-in role rows unchanged except approved permission additions. Custom roles may now include unit scopes in `grantableScopes` (from Batch 2.7)                              |
| `role_permissions`                | OWNER gains new organization-level keys automatically (catalogue rule). Other built-in roles change only by [Decision P12]                                                     |
| `permissions`                     | 3 reserved keys activated (one with narrowed scopes, [Decision P32]); 9 new keys (see [`PERMISSIONS-AND-SCOPES.md`](PERMISSIONS-AND-SCOPES.md#2-permission-catalogue-changes)) |
| `user_role_grants`                | Unit-scoped grants become possible (Batch 2.7), validated by trigger. `ACCOUNT_UNLINKED` revocation reason                                                                     |
| `invitations`, `invitation_roles` | Unchanged [Decision P11]                                                                                                                                                       |
| `audit_events`                    | New action names only; no schema change                                                                                                                                        |
