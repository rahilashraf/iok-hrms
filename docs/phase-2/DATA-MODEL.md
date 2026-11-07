# Phase 2 Proposed Data Model (Revision 2)

Status: **proposal for review. No migration has been written or applied.**

- The Prisma below is illustrative and will be refined in each batch's PR.
- Hand-written SQL (CHECKs, partial indexes, triggers) is listed per entity, because Prisma
  cannot express it **[Existing convention]**.
- Rationale is in [`ARCHITECTURE.md`](ARCHITECTURE.md).

Conventions **[Existing]**:

- `uuid(7)` primary keys;
- `timestamptz(3)` timestamps;
- snake_case names via `@@map` and `@map`;
- `citext` for case-insensitive names;
- `version Int @default(1)` for optimistic concurrency;
- actor ids **without** foreign keys, so history survives account changes;
- every foreign key is `ON DELETE RESTRICT`;
- no hard deletes.

Effective periods are `@db.Date`, interpreted in America/Toronto (ARCHITECTURE §5.4).

## 1. Relationship overview

```
organizations (singleton: Institute of Knowledge Foundation)

legal_employers (1 seeded row) ◄── engagements (paid kinds only) ──► persons ◄── users.person_id (0..1, unique)
                                         │                              ▲ ▲ ▲
programs ◄──┬── program_work_locations   ▼                              │ │ │
            │        ▲             assignments (program REQUIRED, ──────┘ │ │
positions ◄─┼────────┼──────────── position, work_location?)            │ │
            │   work_locations ◄───────┘      │                         │ │
            │                                 ▼                         │ │
            ├── program_oversight ── person ──────────────────────────--┘ │
            │                     supervision_relationships ── supervisor_person_id
            │                        (assignment_id XOR supervisee_person_id)
            └── eligibility_requirements ── qualification_types ◄── person_qualifications
                                                                       └─ qualification_verifications (append-only)
persons ─┬─ person_contact_points
         ├─ person_protected_details (1:1)
         ├─ person_emergency_contacts
         ├─ person_duplicate_reviews
         ├─ workforce_documents ── workforce_document_versions ── document_verifications (append-only)
         └─ workforce_revisions (append-only; every workforce entity)

user_role_grants.scope_id ──(trigger-validated)──► programs (PROGRAM) | persons (ASSIGNED_PEOPLE)
```

**Deferred, not created in Phase 2:**

- `departments` and `assignments.department_id` [Decision P35];
- `program_associations` [Decision P37];
- `eligibility_assessments` [Decision P44].

## 2. Entity evaluation summary

| Entity                    | Key       | Foreign keys                                      | Unique                                  | Effective dates                 | Versioned     | Ends by                       | Privacy                         | Batch |
| ------------------------- | --------- | ------------------------------------------------- | --------------------------------------- | ------------------------------- | ------------- | ----------------------------- | ------------------------------- | ----- |
| Organization              | uuid      | —                                                 | singleton                               | —                               | ✓             | —                             | Public within IOK               | 2.1   |
| LegalEmployer             | uuid      | —                                                 | legal name (ci)                         | —                               | ✓             | INACTIVE (never the last one) | Standard                        | 2.1   |
| Program                   | uuid      | —                                                 | name (ci), code (ci)                    | Informational operational dates | ✓             | INACTIVE (guarded)            | Standard                        | 2.1   |
| ProgramWorkLocation       | uuid      | program, location                                 | (program, location) while open          | start/end                       | ✓             | end date                      | Standard                        | 2.1   |
| Position                  | uuid      | —                                                 | title (ci), code (ci)                   | —                               | ✓             | INACTIVE (guarded)            | Standard                        | 2.1   |
| WorkLocation              | uuid      | —                                                 | name (ci)                               | —                               | ✓             | INACTIVE (guarded)            | Standard (organization address) | 2.1   |
| Person                    | uuid      | merged into → person                              | —                                       | —                               | ✓             | INACTIVE / MERGED             | Tier 1 + age category           | 2.3   |
| PersonProtectedDetails    | person id | person                                            | 1:1                                     | —                               | ✓             | —                             | Tier 2                          | 2.3   |
| PersonContactPoint        | uuid      | person                                            | one primary per (person, kind, purpose) | —                               | ✓             | ARCHIVED                      | WORK tier 1; PERSONAL tier 2    | 2.3   |
| PersonEmergencyContact    | uuid      | person                                            | —                                       | —                               | ✓             | ARCHIVED                      | Tier 2 (third-party data)       | 2.3   |
| PersonDuplicateReview     | uuid      | — (ids kept)                                      | —                                       | —                               | append-only   | —                             | Org only                        | 2.3   |
| WorkforceRevision         | uuid      | — (ids kept)                                      | (entity, id, revision)                  | —                               | append-only   | —                             | Tiered columns                  | 2.3   |
| User.person_id            | —         | person                                            | unique (non-null)                       | —                               | users.version | unlink                        | —                               | 2.5   |
| Engagement                | uuid      | person, legal employer                            | (id, person)                            | start/end                       | ✓             | end date / CANCELLED          | Tier 1                          | 2.4   |
| Assignment                | uuid      | (engagement, person), position, program, location | —                                       | start/end                       | ✓             | end date / CANCELLED          | Tier 1 (program-filtered)       | 2.4   |
| SupervisionRelationship   | uuid      | supervisor, assignment XOR supervisee             | —                                       | start/end                       | ✓             | end date / CANCELLED          | Tier 1                          | 2.7   |
| ProgramOversight          | uuid      | person, program                                   | —                                       | start/end                       | ✓             | end date / CANCELLED          | Tier 1                          | 2.7   |
| DocumentCategory          | uuid      | —                                                 | name (ci)                               | —                               | ✓             | INACTIVE                      | Standard                        | 2.10  |
| WorkforceDocument         | uuid      | person, category, assignment?                     | current version                         | —                               | ✓             | ARCHIVED                      | Tier 4/5                        | 2.10  |
| WorkforceDocumentVersion  | uuid      | document                                          | (document, number), storage key         | —                               | immutable     | —                             | Tier 4/5                        | 2.10  |
| DocumentVerification      | uuid      | version                                           | —                                       | —                               | append-only   | —                             | Tier 4/5                        | 2.10  |
| QualificationType         | uuid      | —                                                 | name (ci)                               | —                               | ✓             | INACTIVE                      | Standard                        | 2.10  |
| PersonQualification       | uuid      | person, type, evidence version?                   | —                                       | issued/expires                  | ✓             | ARCHIVED                      | Tier 4                          | 2.10  |
| QualificationVerification | uuid      | qualification                                     | —                                       | —                               | append-only   | —                             | Tier 4                          | 2.10  |
| EligibilityRequirement    | uuid      | type, position?, program?                         | name (ci)                               | start/end                       | ✓             | end date                      | Standard                        | 2.10  |

## 3. Proposed Prisma models

Compact notation: one-line enums and elided relation fields are for readability only. The real schema writes one enum value per line and declares every relation explicitly, as in `apps/api/prisma/schema.prisma`.

```prisma
// ─── Shared enums ──────────────────────────────────────────────────────────
enum RecordStatus     { ACTIVE INACTIVE              @@map("record_status") }
enum EffectiveStatus  { ACTIVE CANCELLED             @@map("effective_status") }  // phase derived from dates
enum ArchiveStatus    { ACTIVE ARCHIVED              @@map("archive_status") }

// ─── Organization and programs (Batch 2.1) ────────────────────────────────
model Organization {
  id          String   @id @default(uuid(7)) @db.Uuid
  singleton   Boolean  @default(true) @unique(map: "organizations_singleton_key")
  legalName   String   @map("legal_name") @db.VarChar(200)     // PROTECTED: "Institute of Knowledge Foundation"
  displayName String   @map("display_name") @db.VarChar(200)   // ordinary
  shortName   String?  @map("short_name") @db.VarChar(50) // e.g. "IOK"
  timezone    String   @default("America/Toronto") @db.VarChar(64) // PROTECTED: migration only
  updatedById String?  @map("updated_by_id") @db.Uuid
  createdAt   DateTime @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt   DateTime @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version     Int      @default(1)
  @@map("organizations")
}

model LegalEmployer {
  id            String       @id @default(uuid(7)) @db.Uuid
  legalName     String       @unique(map: "legal_employers_legal_name_key") @map("legal_name") @db.Citext  // PROTECTED
  operatingName String?      @map("operating_name") @db.VarChar(200)                                    // ordinary
  status        RecordStatus @default(ACTIVE)                                                           // PROTECTED
  updatedById   String?      @map("updated_by_id") @db.Uuid
  createdAt     DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt     DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version       Int          @default(1)
  engagements   Engagement[]
  @@map("legal_employers")
}

model Program {
  id                   String       @id @default(uuid(7)) @db.Uuid
  name                 String       @unique(map: "programs_name_key") @db.Citext
  code                 String?      @unique(map: "programs_code_key") @db.Citext
  description          String?      @db.VarChar(1000)
  operationalStartDate DateTime?    @map("operational_start_date") @db.Date   // informational
  operationalEndDate   DateTime?    @map("operational_end_date") @db.Date     // informational
  status               RecordStatus @default(ACTIVE)
  createdById          String?      @map("created_by_id") @db.Uuid
  updatedById          String?      @map("updated_by_id") @db.Uuid
  createdAt            DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt            DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version              Int          @default(1)
  workLocations        ProgramWorkLocation[]
  assignments          Assignment[]
  oversight            ProgramOversight[]
  @@map("programs")
}

model ProgramWorkLocation {                    // Decision P38
  id             String    @id @default(uuid(7)) @db.Uuid
  programId      String    @map("program_id") @db.Uuid
  workLocationId String    @map("work_location_id") @db.Uuid
  startDate      DateTime  @map("start_date") @db.Date
  endDate        DateTime? @map("end_date") @db.Date
  createdById    String?   @map("created_by_id") @db.Uuid
  createdAt      DateTime  @default(now()) @map("created_at") @db.Timestamptz(3)
  version        Int       @default(1)
  program        Program      @relation(fields: [programId], references: [id], onDelete: Restrict, map: "program_work_locations_program_fkey")
  workLocation   WorkLocation @relation(fields: [workLocationId], references: [id], onDelete: Restrict, map: "program_work_locations_location_fkey")
  @@index([workLocationId], map: "program_work_locations_location_idx")
  @@map("program_work_locations")
}

model Position {
  id          String       @id @default(uuid(7)) @db.Uuid
  title       String       @unique(map: "positions_title_key") @db.Citext
  code        String?      @unique(map: "positions_code_key") @db.Citext
  category    String?      @db.VarChar(100)                    // Decision P3
  description String?      @db.VarChar(1000)
  status      RecordStatus @default(ACTIVE)
  createdById String?      @map("created_by_id") @db.Uuid
  updatedById String?      @map("updated_by_id") @db.Uuid
  createdAt   DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt   DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version     Int          @default(1)
  assignments Assignment[]
  @@map("positions")
}

model WorkLocation {                           // spec "Location" (deviation D1)
  id           String       @id @default(uuid(7)) @db.Uuid
  name         String       @unique(map: "work_locations_name_key") @db.Citext
  addressLine1 String?      @map("address_line1") @db.VarChar(200)
  addressLine2 String?      @map("address_line2") @db.VarChar(200)
  city         String?      @db.VarChar(100)
  province     String?      @db.VarChar(50)
  postalCode   String?      @map("postal_code") @db.VarChar(20)
  status       RecordStatus @default(ACTIVE)
  createdById  String?      @map("created_by_id") @db.Uuid
  updatedById  String?      @map("updated_by_id") @db.Uuid
  createdAt    DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt    DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version      Int          @default(1)
  programs     ProgramWorkLocation[]
  assignments  Assignment[]
  @@map("work_locations")
}

// ─── People (Batch 2.3); account link (Batch 2.5) ─────────────────────────
enum PersonStatus    { ACTIVE INACTIVE MERGED                   @@map("person_status") }
enum AgeCategory     { KNOWN_ADULT KNOWN_MINOR UNKNOWN          @@map("age_category") }
enum AgeVerification { UNVERIFIED VERIFIED                      @@map("age_verification_status") }
enum AgeVerificationMethod { DOCUMENT_SIGHTED DECLARATION OTHER @@map("age_verification_method") }
enum ContactKind     { EMAIL PHONE                              @@map("contact_kind") }
enum ContactPurpose  { WORK PERSONAL                            @@map("contact_purpose") }

model Person {
  id                 String       @id @default(uuid(7)) @db.Uuid
  legalGivenNames    String       @map("legal_given_names") @db.VarChar(200)
  legalFamilyName    String?      @map("legal_family_name") @db.VarChar(200)
  preferredName      String?      @map("preferred_name") @db.VarChar(200)
  nameKey            String       @map("name_key") @db.VarChar(400)   // normalized, app-computed, for duplicates
  ageCategory        AgeCategory  @map("age_category")                // required, no default
  status             PersonStatus @default(ACTIVE)
  mergedIntoPersonId String?      @map("merged_into_person_id") @db.Uuid
  mergedAt           DateTime?    @map("merged_at") @db.Timestamptz(3)
  createdById        String?      @map("created_by_id") @db.Uuid
  updatedById        String?      @map("updated_by_id") @db.Uuid
  createdAt          DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt          DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version            Int          @default(1)
  // relations: protectedDetails, contactPoints, emergencyContacts, engagements, assignments,
  // supervising/supervised relationships, oversight, documents, qualifications, user (0..1)
  @@index([nameKey], map: "persons_name_key_idx")
  @@index([status], map: "persons_status_idx")
  @@map("persons")
}

model PersonProtectedDetails {                 // tier 2, 1:1
  personId              String                 @id @map("person_id") @db.Uuid
  dateOfBirth           DateTime?              @map("date_of_birth") @db.Date        // Decision P7
  ageVerificationStatus AgeVerification        @default(UNVERIFIED) @map("age_verification_status")
  ageVerificationMethod AgeVerificationMethod? @map("age_verification_method")
  ageVerifiedById       String?                @map("age_verified_by_id") @db.Uuid
  ageVerifiedAt         DateTime?              @map("age_verified_at") @db.Timestamptz(3)
  updatedById           String?                @map("updated_by_id") @db.Uuid
  updatedAt             DateTime               @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version               Int                    @default(1)
  @@map("person_protected_details")
}

model PersonContactPoint {
  id           String         @id @default(uuid(7)) @db.Uuid
  personId     String         @map("person_id") @db.Uuid
  kind         ContactKind
  purpose      ContactPurpose                 // WORK = tier 1, PERSONAL = tier 2
  value        String         @db.VarChar(320) // normalized: lower-case email, E.164 phone
  isPrimary    Boolean        @default(false) @map("is_primary")
  status       ArchiveStatus  @default(ACTIVE)
  createdById  String?        @map("created_by_id") @db.Uuid
  createdAt    DateTime       @default(now()) @map("created_at") @db.Timestamptz(3)
  archivedById String?        @map("archived_by_id") @db.Uuid
  archivedAt   DateTime?      @map("archived_at") @db.Timestamptz(3)
  version      Int            @default(1)
  @@index([personId], map: "person_contact_points_person_idx")
  @@index([kind, value], map: "person_contact_points_value_idx")
  @@map("person_contact_points")
}

model PersonEmergencyContact {                 // tier 2, Decision P8
  id           String        @id @default(uuid(7)) @db.Uuid
  personId     String        @map("person_id") @db.Uuid
  name         String        @db.VarChar(200)
  relationship String?       @db.VarChar(100)
  phone        String        @db.VarChar(32)
  priority     Int           @default(1) @db.SmallInt
  status       ArchiveStatus @default(ACTIVE)
  updatedById  String?       @map("updated_by_id") @db.Uuid
  createdAt    DateTime      @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt    DateTime      @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version      Int           @default(1)
  @@index([personId], map: "person_emergency_contacts_person_idx")
  @@map("person_emergency_contacts")
}

model PersonDuplicateReview {                  // append-only
  id                String   @id @default(uuid(7)) @db.Uuid
  personId          String   @map("person_id") @db.Uuid
  candidatePersonId String   @map("candidate_person_id") @db.Uuid
  matchedRules      String[] @map("matched_rules")     // e.g. {name,work_email}; never values
  decision          String   @db.VarChar(30)            // CONFIRMED_DISTINCT | MERGED
  decidedById       String   @map("decided_by_id") @db.Uuid
  decidedAt         DateTime @map("decided_at") @db.Timestamptz(3)
  reason            String?  @db.VarChar(1000)
  @@index([personId], map: "person_duplicate_reviews_person_idx")
  @@index([candidatePersonId], map: "person_duplicate_reviews_candidate_idx")
  @@map("person_duplicate_reviews")
}

model WorkforceRevision {                      // append-only record history
  id                String   @id @default(uuid(7)) @db.Uuid
  entityType        String   @map("entity_type") @db.VarChar(40)
  entityId          String   @map("entity_id") @db.Uuid
  personId          String?  @map("person_id") @db.Uuid      // access filtering
  programId         String?  @map("program_id") @db.Uuid     // program filtering (assignment-level rows)
  revision          Int
  changeKind        String   @map("change_kind") @db.VarChar(40)
  snapshot          Json     @db.JsonB                        // tier-1 fields only
  protectedSnapshot Json?    @map("protected_snapshot") @db.JsonB  // tier-2 fields only
  reason            String?  @db.VarChar(1000)               // redacted
  actorUserId       String?  @map("actor_user_id") @db.Uuid
  correlationId     String?  @map("correlation_id") @db.VarChar(128)
  recordedAt        DateTime @default(now()) @map("recorded_at") @db.Timestamptz(3)
  @@unique([entityType, entityId, revision], map: "workforce_revisions_entity_revision_key")
  @@index([personId, recordedAt(sort: Desc)], map: "workforce_revisions_person_idx")
  @@map("workforce_revisions")
}

// Batch 2.5, additions to the existing models:
//   model User { … personId String? @unique(map: "users_person_id_key") @map("person_id") @db.Uuid
//                  person Person? @relation(fields: [personId], references: [id], onDelete: Restrict,
//                                           map: "users_person_id_fkey") }
//   enum GrantRevocationReason { REVOKED ACCOUNT_DEACTIVATED ACCOUNT_UNLINKED }

// ─── Engagements and assignments (Batch 2.4) ──────────────────────────────
enum EngagementKind     { EMPLOYMENT TEMPORARY_PAID VOLUNTEER           @@map("engagement_kind") }
enum EmploymentCategory { FULL_TIME PART_TIME FIXED_TERM CASUAL         @@map("employment_category") }  // P17
enum EndReasonCategory  { COMPLETED RESIGNED ENDED_BY_ORGANIZATION OTHER @@map("end_reason_category") }  // P18
enum AssignmentKind     { REGULAR SUPPLY_POOL                           @@map("assignment_kind") }

model Engagement {
  id                     String              @id @default(uuid(7)) @db.Uuid
  personId               String              @map("person_id") @db.Uuid
  kind                   EngagementKind
  legalEmployerId        String?             @map("legal_employer_id") @db.Uuid    // required iff paid
  employmentCategory     EmploymentCategory? @map("employment_category")
  startDate              DateTime            @map("start_date") @db.Date
  endDate                DateTime?           @map("end_date") @db.Date             // inclusive
  endReasonCategory      EndReasonCategory?  @map("end_reason_category")
  concurrentJustification String?            @map("concurrent_justification") @db.VarChar(1000)  // P15
  status                 EffectiveStatus     @default(ACTIVE)
  cancelledAt            DateTime?           @map("cancelled_at") @db.Timestamptz(3)
  createdById            String?             @map("created_by_id") @db.Uuid
  updatedById            String?             @map("updated_by_id") @db.Uuid
  createdAt              DateTime            @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt              DateTime            @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version                Int                 @default(1)
  @@unique([id, personId], map: "engagements_id_person_key")
  @@index([personId, status, endDate], map: "engagements_person_idx")
  @@index([legalEmployerId], map: "engagements_legal_employer_idx")
  @@map("engagements")
}

model Assignment {
  id                String             @id @default(uuid(7)) @db.Uuid
  engagementId      String             @map("engagement_id") @db.Uuid
  personId          String             @map("person_id") @db.Uuid
  kind              AssignmentKind     @default(REGULAR)
  positionId        String             @map("position_id") @db.Uuid
  programId         String             @map("program_id") @db.Uuid        // required (P20)
  workLocationId    String?            @map("work_location_id") @db.Uuid
  startDate         DateTime           @map("start_date") @db.Date
  endDate           DateTime?          @map("end_date") @db.Date
  endReasonCategory EndReasonCategory? @map("end_reason_category")
  duplicateJustification String?       @map("duplicate_justification") @db.VarChar(1000)
  status            EffectiveStatus    @default(ACTIVE)
  cancelledAt       DateTime?          @map("cancelled_at") @db.Timestamptz(3)
  createdById       String?            @map("created_by_id") @db.Uuid
  updatedById       String?            @map("updated_by_id") @db.Uuid
  createdAt         DateTime           @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt         DateTime           @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version           Int                @default(1)
  // engagement: (engagementId, personId) → engagements(id, person_id)
  @@index([personId, status, endDate], map: "assignments_person_idx")
  @@index([engagementId], map: "assignments_engagement_idx")
  @@index([programId, status, endDate], map: "assignments_program_idx")
  @@index([positionId], map: "assignments_position_idx")
  @@index([workLocationId], map: "assignments_work_location_idx")
  @@map("assignments")
}

// ─── Supervision and oversight (Batch 2.7) ────────────────────────────────
enum SupervisionKind { PRIMARY SECONDARY        @@map("supervision_kind") }
enum OversightRole   { COORDINATOR SUPERVISOR   @@map("oversight_role") }

model SupervisionRelationship {
  id                 String          @id @default(uuid(7)) @db.Uuid
  supervisorPersonId String          @map("supervisor_person_id") @db.Uuid
  assignmentId       String?         @map("assignment_id") @db.Uuid         // assignment-specific …
  superviseePersonId String?         @map("supervisee_person_id") @db.Uuid  // … XOR general (person-level)
  kind               SupervisionKind @default(PRIMARY)
  startDate          DateTime        @map("start_date") @db.Date
  endDate            DateTime?       @map("end_date") @db.Date
  status             EffectiveStatus @default(ACTIVE)
  reason             String?         @db.VarChar(1000)
  createdById        String?         @map("created_by_id") @db.Uuid
  updatedById        String?         @map("updated_by_id") @db.Uuid
  createdAt          DateTime        @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt          DateTime        @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version            Int             @default(1)
  @@index([supervisorPersonId, status, endDate], map: "supervision_supervisor_idx")
  @@index([assignmentId, status], map: "supervision_assignment_idx")
  @@index([superviseePersonId, status], map: "supervision_supervisee_idx")
  @@map("supervision_relationships")
}

model ProgramOversight {                       // business designation; never grants access
  id          String          @id @default(uuid(7)) @db.Uuid
  programId   String          @map("program_id") @db.Uuid
  personId    String          @map("person_id") @db.Uuid
  role        OversightRole
  startDate   DateTime        @map("start_date") @db.Date
  endDate     DateTime?       @map("end_date") @db.Date
  status      EffectiveStatus @default(ACTIVE)
  createdById String?         @map("created_by_id") @db.Uuid
  updatedById String?         @map("updated_by_id") @db.Uuid
  createdAt   DateTime        @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt   DateTime        @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version     Int             @default(1)
  @@index([programId, status], map: "program_oversight_program_idx")
  @@index([personId, status], map: "program_oversight_person_idx")
  @@map("program_oversight")
}

// ─── Documents and qualifications (Batch 2.10) ────────────────────────────
enum SelfServiceVisibility { HIDDEN VISIBLE                         @@map("self_service_visibility") }
enum ScanStatus            { NOT_SCANNED PENDING CLEAN REJECTED     @@map("scan_status") }
enum VerificationDecision  { VERIFIED REJECTED REVOKED              @@map("verification_decision") }
enum VerificationMethod    { DOCUMENT_REVIEWED ORIGINAL_SIGHTED ISSUER_CONFIRMED OTHER @@map("verification_method") }

model DocumentCategory {
  id                    String                @id @default(uuid(7)) @db.Uuid
  name                  String                @unique(map: "document_categories_name_key") @db.Citext
  description           String?               @db.VarChar(1000)
  restricted            Boolean               @default(false)
  selfServiceVisibility SelfServiceVisibility @default(HIDDEN) @map("self_service_visibility")
  programVisible        Boolean               @default(false) @map("program_visible")
  requiresExpiry        Boolean               @default(false) @map("requires_expiry")
  status                RecordStatus          @default(ACTIVE)
  createdById           String?               @map("created_by_id") @db.Uuid
  updatedById           String?               @map("updated_by_id") @db.Uuid
  createdAt             DateTime              @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt             DateTime              @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version               Int                   @default(1)
  @@map("document_categories")
}

model WorkforceDocument {
  id               String        @id @default(uuid(7)) @db.Uuid
  personId         String        @map("person_id") @db.Uuid
  categoryId       String        @map("category_id") @db.Uuid
  assignmentId     String?       @map("assignment_id") @db.Uuid     // optional program context
  title            String        @db.VarChar(200)
  status           ArchiveStatus @default(ACTIVE)
  currentVersionId String?       @unique(map: "workforce_documents_current_version_key") @map("current_version_id") @db.Uuid
  createdById      String        @map("created_by_id") @db.Uuid
  createdAt        DateTime      @default(now()) @map("created_at") @db.Timestamptz(3)
  archivedById     String?       @map("archived_by_id") @db.Uuid
  archivedAt       DateTime?     @map("archived_at") @db.Timestamptz(3)
  version          Int           @default(1)
  @@index([personId, status], map: "workforce_documents_person_idx")
  @@index([assignmentId], map: "workforce_documents_assignment_idx")
  @@map("workforce_documents")
}

model WorkforceDocumentVersion {               // fully immutable
  id               String     @id @default(uuid(7)) @db.Uuid
  documentId       String     @map("document_id") @db.Uuid
  versionNumber    Int        @map("version_number")
  storageProvider  String     @map("storage_provider") @db.VarChar(40)   // e.g. local, memory, s3:<name>
  storageKey       String     @map("storage_key") @db.VarChar(200)        // opaque, server-generated
  sha256           Bytes      @db.ByteA
  byteSize         Int        @map("byte_size")
  mediaType        String     @map("media_type") @db.VarChar(100)
  originalFilename String?    @map("original_filename") @db.VarChar(255)  // sanitized
  issuedOn         DateTime?  @map("issued_on") @db.Date
  expiresOn        DateTime?  @map("expires_on") @db.Date
  scanStatus       ScanStatus @default(NOT_SCANNED) @map("scan_status")   // only scan_status may change
  uploadedById     String     @map("uploaded_by_id") @db.Uuid
  uploadedAt       DateTime   @default(now()) @map("uploaded_at") @db.Timestamptz(3)
  @@unique([documentId, versionNumber], map: "workforce_document_versions_number_key")
  @@unique([storageProvider, storageKey], map: "workforce_document_versions_storage_key")
  @@index([expiresOn], map: "workforce_document_versions_expires_idx")
  @@map("workforce_document_versions")
}

model DocumentVerification {                   // append-only
  id          String               @id @default(uuid(7)) @db.Uuid
  versionId   String               @map("version_id") @db.Uuid
  decision    VerificationDecision
  method      VerificationMethod
  note        String?              @db.VarChar(1000)
  decidedById String               @map("decided_by_id") @db.Uuid
  decidedAt   DateTime             @default(now()) @map("decided_at") @db.Timestamptz(3)
  @@index([versionId, decidedAt(sort: Desc)], map: "document_verifications_version_idx")
  @@map("document_verifications")
}

model QualificationType {
  id                    String       @id @default(uuid(7)) @db.Uuid
  name                  String       @unique(map: "qualification_types_name_key") @db.Citext
  description           String?      @db.VarChar(1000)
  defaultValidityMonths Int?         @map("default_validity_months")
  requiresExpiry        Boolean      @default(false) @map("requires_expiry")
  status                RecordStatus @default(ACTIVE)
  createdById           String?      @map("created_by_id") @db.Uuid
  updatedById           String?      @map("updated_by_id") @db.Uuid
  createdAt             DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt             DateTime     @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version               Int          @default(1)
  @@map("qualification_types")
}

model PersonQualification {
  id                  String        @id @default(uuid(7)) @db.Uuid
  personId            String        @map("person_id") @db.Uuid
  qualificationTypeId String        @map("qualification_type_id") @db.Uuid
  issuer              String?       @db.VarChar(200)
  issuedOn            DateTime?     @map("issued_on") @db.Date
  expiresOn           DateTime?     @map("expires_on") @db.Date
  evidenceVersionId   String?       @map("evidence_version_id") @db.Uuid     // same person's document version
  status              ArchiveStatus @default(ACTIVE)
  createdById         String        @map("created_by_id") @db.Uuid
  updatedById         String?       @map("updated_by_id") @db.Uuid
  createdAt           DateTime      @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt           DateTime      @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version             Int           @default(1)       // a verification applies to one version
  @@index([personId, status], map: "person_qualifications_person_idx")
  @@index([expiresOn], map: "person_qualifications_expires_idx")
  @@map("person_qualifications")
}

model QualificationVerification {              // append-only decision history
  id                   String               @id @default(uuid(7)) @db.Uuid
  qualificationId      String               @map("qualification_id") @db.Uuid
  qualificationVersion Int                  @map("qualification_version")
  decision             VerificationDecision
  method               VerificationMethod
  evidenceVersionIds   String[]             @map("evidence_version_ids") @db.Uuid
  expiresOnAtDecision  DateTime?            @map("expires_on_at_decision") @db.Date
  note                 String?              @db.VarChar(1000)
  decidedById          String               @map("decided_by_id") @db.Uuid
  decidedAt            DateTime             @default(now()) @map("decided_at") @db.Timestamptz(3)
  @@index([qualificationId, decidedAt(sort: Desc)], map: "qualification_verifications_q_idx")
  @@map("qualification_verifications")
}

model EligibilityRequirement {
  id                  String          @id @default(uuid(7)) @db.Uuid
  name                String          @unique(map: "eligibility_requirements_name_key") @db.Citext
  qualificationTypeId String          @map("qualification_type_id") @db.Uuid
  positionId          String?         @map("position_id") @db.Uuid
  programId           String?         @map("program_id") @db.Uuid
  engagementKind      EngagementKind? @map("engagement_kind")
  startDate           DateTime        @map("start_date") @db.Date
  endDate             DateTime?       @map("end_date") @db.Date
  createdById         String?         @map("created_by_id") @db.Uuid
  updatedById         String?         @map("updated_by_id") @db.Uuid
  createdAt           DateTime        @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt           DateTime        @default(now()) @updatedAt @map("updated_at") @db.Timestamptz(3)
  version             Int             @default(1)
  @@map("eligibility_requirements")
}
```

## 4. Hand-written SQL, by batch

### 4.1 Batch 2.1: organization and programs

| Object                                     | Rule                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organizations_singleton_check`            | `CHECK (singleton)`. With the unique index, exactly one row is possible                                                                                                                                                                                                                                       |
| Seed                                       | `organizations`: legal name and display name "Institute of Knowledge Foundation", short name "IOK", `America/Toronto` **[Confirmed]**. `legal_employers`: legal name "Institute of Knowledge Foundation" **[Confirmed]**. **No program, position or location seeds**                                          |
| `legal_employers_last_active` trigger      | Refuses any UPDATE that would leave no ACTIVE legal employer while active paid engagements exist (and, in Phase 2, any deactivation at all [Decision P36])                                                                                                                                                    |
| `organizations_protect_identity` trigger   | UPDATE of `legal_name` requires `current_setting('iok.allow_legal_identity_change', true) = 'on'` (set with `SET LOCAL` only by the Owner identity handler). UPDATE of `timezone`, `id` or `singleton`, and any INSERT or DELETE, require `iok.allow_organization_settings_change` (reviewed migrations only) |
| `legal_employers_protect_identity` trigger | UPDATE of `legal_name` requires `iok.allow_legal_identity_change`. UPDATE of `status`, and INSERT or DELETE, require `iok.allow_organization_settings_change` (Phase 2: migrations only, [Decision P36])                                                                                                      |
| Permission seed                            | `organization.manage_identity` inserted with `delegable = false`. The existing trigger then allows it only in the OWNER role **[Existing]**                                                                                                                                                                   |
| Name checks                                | `char_length(btrim(name)) >= 2` on reference tables; codes `^[A-Za-z0-9-]{1,20}$`                                                                                                                                                                                                                             |
| `programs_operational_dates_check`         | `operational_end_date IS NULL OR operational_start_date IS NULL OR end >= start`                                                                                                                                                                                                                              |
| `program_work_locations`                   | Date check; partial unique `(program_id, work_location_id) WHERE end_date IS NULL`                                                                                                                                                                                                                            |
| Deactivation guards                        | Triggers on `programs`, `positions` and `work_locations` refuse status → INACTIVE while current or upcoming assignments reference them (from 2.4), or, for programs, while unrevoked PROGRAM grants reference them (from 2.8). The API pre-checks the same conditions and returns counts                      |

### 4.2 Batch 2.3: people

| Object                            | Rule                                                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `persons_merge_check`             | `(status = 'MERGED') = (merged_into_person_id IS NOT NULL AND merged_at IS NOT NULL)`; `merged_into_person_id <> id`                          |
| `persons_name_check`              | Given names non-blank; optional names null or non-blank                                                                                       |
| Search index                      | `lower(legal_family_name                                                                                                                      |     | ' ' |     | legal_given_names |     | ' ' |     | coalesce(preferred_name, ''))`with`text_pattern_ops`, plus a sort expression index |
| Contact checks                    | Value format per kind (email or E.164). Partial unique `(person_id, kind, purpose) WHERE is_primary AND status = 'ACTIVE'`                    |
| `person_protected_details` checks | Verification pairing (VERIFIED ⇔ method, verifier and time set). A date-of-birth range trigger (1900-01-01 to today)                          |
| Age-status SQL function           | `person_age_protected(p persons, d person_protected_details, today date) RETURNS boolean`. A `STABLE` function shared by every predicate (§6) |
| Append-only triggers              | On `workforce_revisions` and `person_duplicate_reviews` (reject UPDATE, DELETE and TRUNCATE), the same as `audit_events`                      |

### 4.3 Batch 2.4: engagements and assignments

| Object                                                   | Rule                                                                                                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `engagements_kind_employer_check`                        | `(kind = 'VOLUNTEER') = (legal_employer_id IS NULL)`; `employment_category IS NULL OR kind <> 'VOLUNTEER'`                                                         |
| Date and status checks                                   | `end_date IS NULL OR end_date >= start_date`; `(status = 'CANCELLED') = (cancelled_at IS NOT NULL)`; `end_reason_category IS NULL OR end_date IS NOT NULL`         |
| `assignments_engagement_person_fkey`                     | `FOREIGN KEY (engagement_id, person_id) REFERENCES engagements (id, person_id)`                                                                                    |
| `assignments_within_engagement` trigger (on both tables) | Assignment dates lie within the engagement's dates. Changing the engagement's dates re-validates its assignments                                                   |
| Employer active check                                    | The application requires an active employer at creation. The database requires only existence (historical engagements may reference an employer deactivated later) |
| **No exclusion constraint**                              | Concurrent engagements are confirmed, not prohibited (revised P15; P19 withdrawn)                                                                                  |

### 4.4 Batch 2.5: account link

| Object                                                            | Rule                                                          |
| ----------------------------------------------------------------- | ------------------------------------------------------------- |
| `ALTER TABLE users ADD COLUMN person_id uuid`                     | Nullable, no default: metadata-only, instant. **No backfill** |
| `users_person_id_key`, `users_person_id_fkey`                     | Created on an all-null column: instant validation             |
| `ALTER TYPE grant_revocation_reason ADD VALUE 'ACCOUNT_UNLINKED'` | In its own migration, before any use                          |

### 4.5 Batch 2.7: supervision and oversight

| Object                                  | Rule                                                                                                                                                                                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supervision_target_check`              | `(assignment_id IS NULL) <> (supervisee_person_id IS NULL)`, so exactly one target                                                                                                                                                                         |
| `supervision_not_self` trigger          | The supervisor is not the supervisee, and not the person of the supervised assignment                                                                                                                                                                      |
| `supervision_within_assignment` trigger | Assignment supervision dates lie within the assignment's. Ending the assignment ends them, in the same transaction, from the API                                                                                                                           |
| `supervision_no_cycle` trigger          | Person-level: refuses a relationship that closes a cycle among ACTIVE person-level relationships with overlapping dates (recursive CTE, depth ≤ 32). Assignment-level: refuses the reverse relationship within the **same program** over overlapping dates |
| Supervisor eligibility                  | The application requires the supervisor to be ACTIVE with a current engagement [Decision P33]. The database requires only existence (history)                                                                                                              |
| `program_oversight`                     | Date and status checks; partial unique `(program_id, person_id, role) WHERE status = 'ACTIVE' AND end_date IS NULL`                                                                                                                                        |

### 4.6 Batch 2.8: scoped grants

| Object                               | Rule                                                                                                                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `user_role_grants_scope_ref` trigger | PROGRAM: `scope_id` refers to an ACTIVE program. ASSIGNED_PEOPLE: `scope_id = users.person_id` of the grantee (not null). DEPARTMENT: always rejected while departments are deferred |
| Partial index                        | `(scope_type, scope_id) WHERE revoked_at IS NULL`                                                                                                                                    |
| Pre-flight                           | The migration **fails** if any unrevoked PROGRAM, ASSIGNED_PEOPLE or DEPARTMENT grant already exists, so no inert Phase 1 row is silently activated                                  |

### 4.7 Batch 2.10: documents and qualifications

**As implemented** (migration `20261113120000_documents_qualifications`; `BATCH-2.10-NOTES.md`): the current version is the highest `version_number` (`workforce_documents.version_count`, deferred count check) rather than a `current_version_id`; bytes are tracked by `document_storage_objects` (PENDING → COMMITTED or ORPHANED → RESOLVED; a version needs a COMMITTED object with the same digest); qualification versions are snapshotted in the append-only `person_qualification_revisions`, and `qualification_verifications` reference them by composite key; evidence lives in `qualification_evidence` with same-Person composite keys; separation of duties (uploader, Person via account link, qualification creator and version author) and REVOKED-after-VERIFIED are enforced by triggers. The table below is the original design.

| Object                                          | Rule                                                                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `workforce_document_versions_immutable` trigger | UPDATE may change only `scan_status`. DELETE and TRUNCATE are rejected                                                           |
| Size and type checks                            | `byte_size BETWEEN 1 AND 10485760`; `octet_length(sha256) = 32`; `media_type IN ('application/pdf','image/jpeg','image/png')`    |
| Current version trigger                         | `current_version_id` belongs to the same document                                                                                |
| Append-only                                     | `document_verifications`, `qualification_verifications`                                                                          |
| `document_verifications_separation` trigger     | `decided_by_id` is not the version's `uploaded_by_id`. The API additionally refuses the Person themselves, via `users.person_id` |
| `qualification_verifications_version` trigger   | `qualification_version` equals the qualification's current `version` at insert                                                   |
| Evidence ownership                              | Evidence versions belong to documents of the same person (trigger)                                                               |
| Requirement checks                              | At least one applicability filter, or explicitly "all"; date checks                                                              |

## 5. Effective-dating rules

`:today` is the API-computed local date in America/Toronto, passed as a parameter. It is
**never** `current_date`.

| Record                  | "Current or upcoming" (used by scopes)                                                                                  | "Current"                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Engagement, Assignment  | `status='ACTIVE' AND (end_date IS NULL OR end_date >= :today)`                                                          | ... `AND start_date <= :today` |
| Supervision, Oversight  | Gives access only once started: `status='ACTIVE' AND start_date <= :today AND (end_date IS NULL OR end_date >= :today)` | Same                           |
| Eligibility requirement | `start_date <= :today AND (end_date IS NULL OR end_date >= :today)`                                                     | Same                           |
| Role grant              | Unchanged, `timestamptz` **[Existing]**                                                                                 | —                              |

## 6. Indexing for scoped queries

| Predicate                                                         | Supporting index                                                                                                    |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| PROGRAM: person has a current or upcoming assignment in program P | `assignments_program_idx (program_id, status, end_date)` → `person_id`                                              |
| ASSIGNED_PEOPLE: assignment supervision by S                      | `supervision_supervisor_idx (supervisor_person_id, status, end_date)` → `assignment_id` → person                    |
| ASSIGNED_PEOPLE: person supervision by S                          | Same index → `supervisee_person_id`                                                                                 |
| Age protection                                                    | `person_protected_details` primary key join + `persons.age_category` (low cardinality; evaluated per candidate row) |
| Directory search and sort                                         | Search and sort expression indexes on `persons`                                                                     |
| Duplicates                                                        | `persons_name_key_idx`, `person_contact_points_value_idx`                                                           |
| Expiry lists                                                      | `*_expires_idx`                                                                                                     |
| History                                                           | `workforce_revisions_person_idx`                                                                                    |

**Performance gate (Batch 2.13):**

- about 5,000 Persons, about 15,000 assignments across about 10 programs, and about 3,000
  supervision rows;
- every scoped list must be index-driven (checked with `EXPLAIN`);
- page p50 within 2× the Phase 1 directory figures.

## 7. Concurrency and locking

| Mechanism                                                                                            | Applies to                                                                                                                              |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `version` (optimistic, `409 CONFLICT`)                                                               | Every update and state change                                                                                                           |
| Access-control advisory lock, **shared**                                                             | Every workforce mutation that can change scope membership or authorization facts: assignments, supervision, Person age category, status |
| Access-control advisory lock, **exclusive** **[Existing]**                                           | Grants, roles, linking and unlinking, merge, program deactivation                                                                       |
| `persons` row lock                                                                                   | Every mutation of a Person's sub-records. Serializes duplicate checks, containment checks and supervision cycle checks for that Person  |
| Advisory lock on `hashtext(name_key)`                                                                | Person creation (two simultaneous identical creations resolve to one plus `POSSIBLE_DUPLICATE`)                                         |
| `Idempotency-Key` table (`idempotency_keys`: key, actor, route, request hash, response, expiry 24 h) | Create endpoints (Person, engagement, assignment, supervision, document upload)                                                         |

**Lock order:** access-control lock → `users` → `persons` (ascending id) → `engagements` →
`assignments` → `supervision_relationships` / `program_oversight` → contacts and protected
details → documents → versions and verifications → qualifications → `user_role_grants`.

## 8. Audit events

Each audit event is written in the same transaction as its change. `details` holds ids and
field names only.

| Area         | Actions                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Organization | `organization.updated`; `organization.identity_changed` (old and new legal name, reason); `organization.legal_employer.updated`; `organization.legal_employer.identity_changed`; `organization.program.{created,updated,deactivated,reactivated}`; `organization.program_location.{linked,ended}`; `organization.position.*`; `organization.work_location.*`; `organization.document_category.*`; `organization.qualification_type.*`; `organization.eligibility_requirement.*` |
| People       | `workforce.person.{created,updated,deactivated,reactivated,merged,age_reclassified}`; `workforce.person.duplicate_confirmed`; `workforce.person.protected_{viewed,updated}`; `workforce.contact.*`; `workforce.emergency_contact.*`                                                                                                                                                                                                                                             |
| Link         | `workforce.account.{linked,unlinked}` (+ `access.grant.revoked` `viaAccountUnlink`)                                                                                                                                                                                                                                                                                                                                                                                             |
| Work         | `workforce.engagement.{created,corrected,ended,cancelled,concurrent_confirmed}`; `workforce.assignment.{created,corrected,transferred,ended,cancelled,duplicate_confirmed}`                                                                                                                                                                                                                                                                                                     |
| Supervision  | `workforce.supervision.{created,ended,cancelled}`; `workforce.oversight.{created,ended,cancelled}`                                                                                                                                                                                                                                                                                                                                                                              |
| Documents    | `workforce.document.{uploaded,version_added,archived,downloaded}`; `workforce.document.{verified,rejected,revoked}`; `workforce.qualification.{added,updated,archived,verified,rejected,revoked}`                                                                                                                                                                                                                                                                               |
| Refusals     | `access.denied` (throttled); `access.escalation_blocked` (`own_account_link`, `self_supervision`, `self_verification`, `cross_program_transfer`, `merge_linked_accounts`)                                                                                                                                                                                                                                                                                                       |

Audited sensitive reads [Decision P31]:

- protected details;
- document downloads;
- history including protected snapshots.

## 9. Migration strategy

1. **Additive only.**
   - Phase 1 tables gain only `users.person_id`, one enum value, one partial index and
     triggers on `user_role_grants`.
   - No Phase 1 column is altered or dropped.
2. **One migration set per batch.**
   - Applied with `prisma migrate deploy`; drift is checked in CI.
   - Catalogue inserts and status changes for permissions live in the batch that enforces
     them.
3. **Built-in roles** change only in a separately reviewed migration with
   `iok.allow_system_role_change` **[Existing]** [Decision P12].
4. **Enum value additions** go in their own migration.
5. **Seeds.** Only the two confirmed rows (the organization and the legal employer), inserted
   idempotently.
6. **Rehearsal per batch.**
   - The backup and restore rehearsal, with the fingerprint extended to the new tables and
     append-only triggers.
   - The fresh-database first-run test.
   - A migration test proving that existing users, grants and roles are unchanged.
7. **Forward-only**, with a documented fix-forward plan per PR. Take a backup before any
   deployment.

## 10. Effect on existing User, Role and Permission records

| Record                            | Effect                                                                                                                                                               |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`                           | `person_id` added (null for all existing rows). Phase 1 account behaviour unchanged                                                                                  |
| `roles`                           | Built-in roles change only per [Decision P12]. Custom roles may list PROGRAM and ASSIGNED_PEOPLE in `grantableScopes` from 2.8                                       |
| `permissions`                     | 3 reserved keys activated (`workforce.manage` narrowed to organization scope [Decision P32]); 10 new keys (`organization.manage_identity` non-delegable, OWNER only) |
| `user_role_grants`                | PROGRAM and ASSIGNED_PEOPLE grants possible from 2.8 (trigger-validated); revocation reason `ACCOUNT_UNLINKED`                                                       |
| `invitations`, `invitation_roles` | Unchanged [Decision P11]                                                                                                                                             |
| `audit_events`                    | New action names only                                                                                                                                                |
