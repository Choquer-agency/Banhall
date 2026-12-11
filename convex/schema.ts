import { defineSchema, defineTable } from "convex/server";
import { briefOutcomeValidator } from "./lib/briefRender";
import { complianceNoteDraftValidator } from "./lib/complianceNote";
import {
  orderedPayloadValidator,
  sectionNumberValidator,
  selfCheckRuleValidator,
  styleCategoryValidator,
  writerSettingsValidator,
} from "./lib/orderedChain";
import { v } from "convex/values";
import {
  claimCitationValidator,
  projectTypeValidator,
  workflowStageValidator,
  workItemKindValidator,
  workItemStatusValidator,
} from "./lib/contracts";
import { admissionValidator, attemptOutcomeValidator } from "./lib/learningAdmission";
import { chatFeedbackReasonValidator } from "./lib/chatFeedbackReasons";
import {
  chatAutoContinueSkipValidator,
  chatTurnContinuationValidator,
  chatTurnOriginValidator,
  chatTurnProgressValidator,
} from "./lib/chatTurnState";
import { styleOverridesValidator } from "./lib/styleOverrides";
import { writerCoverageValidator } from "./lib/writerCoverage";
import { brainProvenanceEntryValidator } from "./lib/generationOutputs";
import { draftingInputsFailureCodeValidator } from "./lib/draftingInputsFailure";
import {
  draftWebBackgroundRecordValidator,
  draftWebResultValidator,
} from "./lib/draftWebBackgroundValidators";
import { seedAnswerCountsValidator } from "./lib/seedAnswerCounts";
import {
  approveRefusalValidator,
  checkReasonValidator,
  documentClientNameValidator,
  editableLabelValidator,
  importCountFields,
  ingestionCategoryValidator,
  pdVersionCodeValidator,
  scienceCodeSourceValidator,
  sheetTabValidator,
  writerNameSourceValidator,
  writerStaffRoleValidator,
} from "./lib/ingestionSheetValidators";
import {
  sectionMetricsValidator,
  sectionQaFindingsValidator,
  selfCheckSummaryValidator,
  slotCountsValidator,
  transcriptDigestStructuredValidator,
} from "./lib/sectionRunData";
import { PD_SUBSECTIONS } from "../shared/pdSubsections";
import {
  transcriptFactTypeValidator,
  transcriptSourceFormatValidator,
  transcriptSpeakerRoleValidator,
} from "./lib/transcriptValidators";
import {
  catalogFieldsValidator,
  catalogStatusValidator,
  costComparisonValidator,
  endpointSupportValidator,
  evalSummaryValidator,
  gateResultValidator,
  modelFreezeValidator,
  modelMoveValidator,
  modelRedirectValidator,
  modelRoleValidator,
  modelTrackValidator,
} from "./lib/modelCatalogValidators";
import { placeholderMapValidator, storedSpeakerNamesValidator } from "./lib/placeholderValidators";

const seedRoleIdValidator = v.union(
  ...PD_SUBSECTIONS.map((subsection) => v.literal(subsection.roleId))
);
const seedSubsectionKindValidator = v.union(
  v.literal("standard"),
  v.literal("optional"),
  v.literal("multiple")
);
const seedSupportValidator = v.union(
  v.literal("source_supported"),
  v.literal("writer_asserted")
);
const seedGenerationEventKindValidator = v.union(
  v.literal("initialized"),
  v.literal("signOff"),
  v.literal("cancel"),
  // Stop after sign-off (PRD FR-43, CAP-17): drafted Sections are kept.
  v.literal("stop")
);
const seedRoleEventKindValidator = v.union(
  v.literal("batchDispatched"),
  v.literal("batchCompleted"),
  v.literal("batchFailed"),
  v.literal("batchLate"),
  v.literal("batchViewed"),
  v.literal("select"),
  v.literal("deselect"),
  v.literal("edit"),
  v.literal("restoreWording"),
  v.literal("feedbackRequested"),
  v.literal("feedbackWithdrawn"),
  v.literal("regenerate"),
  v.literal("retry"),
  v.literal("restoreBatch"),
  v.literal("skip"),
  v.literal("unskip"),
  v.literal("approve"),
  v.literal("staleOpened"),
  v.literal("staleDisposed"),
  // 2026-09-27 (third) widen: the writer kept a Seed's quotes the quote
  // check marked ("Use it anyway").
  v.literal("quotesConfirmed")
);
const seedDecisionEventOptionalFields = {
  batchId: v.optional(v.id("seedBatches")),
  attemptId: v.optional(v.string()),
  feedbackRequestId: v.optional(v.id("seedFeedbackRequests")),
  seedId: v.optional(v.id("seeds")),
  contextRevision: v.optional(v.string()),
  selectionRevision: v.optional(v.string()),
  contributionHashes: v.optional(
    v.array(
      v.object({
        roleId: seedRoleIdValidator,
        contributionHash: v.string(),
      })
    )
  ),
  outcome: v.optional(v.string()),
  staleEpisodeId: v.optional(v.id("seedStaleEpisodes")),
  editRatio: v.optional(v.number()),
  confirmed: v.optional(v.boolean()),
  // 2026-09-28 (seventh): how an approve came about: the writer's reviewed
  // Approve or Confirm, "Keep as is" on one step, or "Keep all". Absent on
  // approvals recorded before it existed.
  approvalSource: v.optional(
    v.union(v.literal("reviewed"), v.literal("keepStep"), v.literal("keepAll"))
  ),
  snapshot: v.optional(
    v.object({
      items: v.array(
        v.object({
          seedId: v.id("seeds"),
          wordingHash: v.string(),
          selectionVersion: v.number(),
        })
      ),
    })
  ),
};

export default defineSchema({
  // Auth lives in the Better Auth component (see convex/auth.ts). This app
  // users table stays authoritative for role/profile; synced via triggers.
  users: defineTable({
    // Better Auth component user._id; optional while legacy docs relink.
    authId: v.optional(v.string()),
    // Proper name fields (from the invite or /settings). Legacy single-field
    // `name` kept as display fallback — no migration.
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    role: v.optional(
      v.union(v.literal("writer"), v.literal("manager"), v.literal("admin"))
    ),
    image: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    isAnonymous: v.optional(v.boolean()),
    // Presentation exposure only. This does not grant a role or capability;
    // route and mutation authorization remain server-side and authoritative.
    isDeveloper: v.optional(v.boolean()),
    // 2026-08-19: workspace Owner exposure (product owner, e.g. Michael).
    // Same contract as isDeveloper — presentation only, not a role or
    // capability; distinct from a project's Owner. Reveals the admin
    // navigation and the Developer/Owner columns on /admin/users.
    isOwner: v.optional(v.boolean()),
    createdAt: v.optional(v.number()),
    // Round 2 (decision 54): the profile photo the person uploaded
    // (account.setMyPhoto). Listed in STORAGE_REFERENCE_FIELDS so the storage
    // sweep never deletes it.
    imageStorageId: v.optional(v.id("_storage")),
    // 2026-11-16 widen (writers from initials): the initials Import matches
    // a file name's writer initials against ("T1.DW.PN"). Upper case, 1 to 4
    // letters. Absent: not set yet, so it is prefilled from the first and
    // last name (users.backfillUserInitials, invite acceptance, a name
    // save; team members with a role only). "": an Admin said this person
    // has none, so they never match. Admins change it on Team
    // (users.setUserInitials). A change only gives a writer to files that
    // have none yet: a file's writer, once set, never moves with it.
    initials: v.optional(v.string()),
  })
    .index("by_email", ["email"])
    .index("by_authId", ["authId"])
    .index("by_imageStorageId", ["imageStorageId"])
    .index("by_initials", ["initials"]),

  // ─── Invite-only membership: admin-issued signup tokens ────────────────────
  invites: defineTable({
    // Canonical trim+lowercase form at write; legacy rows are backfilled by
    // emailMigration while collision reports remain available for review.
    email: v.string(),
    // Decision 51: optional when inviting, confirmed by the invitee at
    // acceptance (invites.confirmInviteNames) before the account is created.
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    role: v.union(v.literal("writer"), v.literal("manager"), v.literal("admin")),
    token: v.string(), // unguessable base64url; the /signup/<token> link
    invitedBy: v.id("users"),
    createdAt: v.number(),
    expiresAt: v.number(), // (sentAt ?? createdAt) + 7 days
    status: v.union(
      v.literal("pending"),
      v.literal("accepted"),
      v.literal("revoked")
    ),
    acceptedAt: v.optional(v.number()),
    acceptedUserId: v.optional(v.id("users")),
    // Round 2 Team page. Resend replaces the token and restarts the 7 days;
    // an absent sentAt reads as createdAt.
    sentAt: v.optional(v.number()),
    resendCount: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    revokedBy: v.optional(v.id("users")),
    // 2026-11-17 widen: the past writer (pdWriters, no login) an Admin sent
    // this invite for from Team. Accepting it links that writer to the new
    // account (auth.ts onCreate, lib/teamRoster.ts linkWriterFromInvite).
    pdWriterId: v.optional(v.id("pdWriters")),
  })
    .index("by_token", ["token"])
    .index("by_email", ["email"])
    .index("by_email_and_status", ["email", "status"])
    .index("by_status", ["status"])
    // Expiry last, so the live invites for one past writer are read by
    // range, not by creation order: a resend moves an old invite's expiry.
    .index("by_pdWriterId_and_status_and_expiresAt", ["pdWriterId", "status", "expiresAt"]),

  // ─── Round 2 (decision 54): Team's "Last active" ──────────────────────────
  // One row per user, written by team.markActive at most once per 5 minutes.
  // Kept off the users row so the heartbeat never re-runs every query that
  // reads the current user.
  userActivity: defineTable({
    userId: v.id("users"),
    lastActiveAt: v.number(),
  }).index("by_userId", ["userId"]),

  projects: defineTable({
    usedInDevelopment: v.optional(v.boolean()),
    // Plain-language internal title (set at the start; shown in lists).
    title: v.string(),
    // BNH-23: formal SR&ED / science title for the report (finalized at the end).
    sredTitle: v.optional(v.string()),
    clientName: v.string(),
    writer: v.optional(v.string()),
    interviewer: v.optional(v.string()),
    interviewerUserId: v.optional(v.id("users")),
    // BNH-22: client-side interview participants (names, free text).
    interviewees: v.optional(v.array(v.string())),
    // BNH-35: applied tags (admin-curated taxonomy in `tags`).
    tagIds: v.optional(v.array(v.id("tags"))),
    // BNH-36: client's fiscal year-end (timestamp) — drives company → fiscal-year
    // grouping on the dashboard. "Fiscal 2025" = the year of this date.
    fiscalYearEnd: v.optional(v.number()),
    // BNH-10: industry routes Brain retrieval to the matching namespace
    // ("use the software brain for software reports"). Optional until backfilled.
    industry: v.optional(v.string()),
    // BNH-54: CRA T4088 line 206 field of science or technology code.
    scienceCode: v.optional(v.string()),
    // 2026-08-11 amendment — per-company project numbering. Final projects
    // carry "1".."20" (sequential, no gaps per company); uncertain/draft
    // projects carry a letter "A".."Z" until converted. Conversion is a
    // label-only change; validation lives in projects.setProjectNumber.
    projectNumber: v.optional(v.string()),
    // 2026-10-14 amendment (D7 widen): the saved client with the same key as
    // clientName, written alongside it by every clientName writer (cleared
    // when no active client has that key). clientName stays the field every
    // reader groups by; nothing reads clientId for grouping yet.
    clientId: v.optional(v.id("clients")),
    // PSOS-11 widen phase. These additive fields power bounded dashboard
    // projections without changing canonical project/workflow semantics.
    dashboardCompanyKey: v.optional(v.string()),
    dashboardFiscalYearRank: v.optional(v.number()),
    dashboardSearchText: v.optional(v.string()),
    dashboardCompanyCounted: v.optional(v.boolean()),
    generationActivity: v.optional(
      v.union(
        v.literal("generating"),
        v.literal("awaiting_selection"),
        v.literal("awaiting_input")
      )
    ),
    lastViewedAt: v.optional(v.number()),
    // BNH-39: how the project started — generate a PD from a transcript
    // (default, absent on older projects) or review an existing written PD.
    mode: v.optional(v.union(v.literal("generate"), v.literal("review"))),
    // 2026-08-14 widen: work-product identity. Legacy rows dual-read from
    // mode (review => review; otherwise writing) until the dashboard
    // backfill materializes this optional field.
    projectType: v.optional(projectTypeValidator),
    // 2026-08-11 (second) amendment — review projects created from an
    // existing project: on a review project, the source project whose report
    // snapshot is under review (review → source). Navigational association
    // only — no workflow, ownership, or outcome coupling crosses it. Set once
    // at creation by reviewFromProject.createReviewFromProject.
    sourceProjectId: v.optional(v.id("projects")),
    // Story 0 (AD-19) deletion barrier. Set once by projects.deleteProject in
    // the transaction that decrements the dashboard bucket and terminalizes
    // live generation work; the paginated purge then owns the row until it
    // deletes it last. Async writers (candidate/section claims, post-QA)
    // return early when it is set. Never cleared, never backfilled.
    deletionStartedAt: v.optional(v.number()),
    // PSOS-07 widen phase. Owner is durable accountability and never replaces
    // immutable createdBy. Human workflow remains separate from legacy status
    // and technical generation state. PSOS-08 owns backfill.
    ownerId: v.optional(v.id("users")),
    // PSOS-08: writer matching fell back to the immutable creator but an
    // administrator still needs to confirm or correct the accountable owner.
    ownerBackfillStatus: v.optional(v.literal("needs_review")),
    workflowStage: v.optional(workflowStageValidator),
    workflowStageRank: v.optional(v.number()),
    workflowUpdatedAt: v.optional(v.number()),
    // PSOS-09: monotonic OCC token shared by ownership and workflow-stage
    // mutations. Existing/backfilled rows omit it and therefore begin at 0.
    workflowVersion: v.optional(v.number()),
    // PSOS-12: denormalized pointer to the one open blocking work item.
    // Canonical details remain on workItems and are validated at read time.
    currentHandoffId: v.optional(v.id("workItems")),
    status: v.union(
      v.literal("draft"),
      v.literal("generating"),
      v.literal("review"),
      v.literal("client_review"),
      v.literal("final")
    ),
    // Active generation fencing and an explicitly published review revision.
    activeGenerationId: v.optional(v.id("generations")),
    sharedReportId: v.optional(v.id("reports")),
    sharedReportSnapshotId: v.optional(v.id("reportSnapshots")),
    sharedReportRevisionNumber: v.optional(v.number()),
    sharedReportPublishedAt: v.optional(v.number()),
    // Filing approval is deliberately human-authored and becomes stale when
    // evidence or the approved report revision changes.
    filingAttestation: v.optional(
      v.object({
        status: v.union(v.literal("approved"), v.literal("blocked")),
        reviewedBy: v.id("users"),
        reviewedAt: v.number(),
        evidenceCutoffAt: v.number(),
        reportId: v.optional(v.id("reports")),
        revisionNumber: v.optional(v.number()),
        note: v.optional(v.string()),
      })
    ),
    createdBy: v.id("users"),
    shareToken: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
    // 2026-09-24 widen (transcript method): transcript rows archived by
    // Replace and Remove, kept for the generations that froze them. Counted
    // here so the transcript history cap never reads archived text; absent
    // means none.
    archivedTranscriptCount: v.optional(v.number()),
    // 2026-10-27 (Phase E, E3), widen only: a release suite project, left out
    // of learning, writer memory, edit size and Brain nomination
    // (convex/lib/evaluationProjects.ts). Set only by the suite through
    // seedPlanEval.markEvaluationProject, never on production.
    evaluation: v.optional(
      v.object({
        markedAt: v.number(),
        // The release suite's --compare arm (seedPlanEval.setEvaluationCompare):
        // the lesson set of one kind its drafts use (null: none), and the
        // saved preferences they use ([]: none), in place of the published
        // set and the writer's own. Absent: as usual.
        lessons: v.optional(
          v.object({
            kind: v.union(v.literal("qa_calibration"), v.literal("draft_style")),
            learningDigestId: v.union(v.id("learningDigests"), v.null()),
          })
        ),
        preferences: v.optional(v.array(v.string())),
      })
    ),
  })
    .index("by_createdBy", ["createdBy"])
    .index("by_status", ["status"])
    .index("by_shareToken", ["shareToken"])
    .index("by_industry", ["industry"])
    .index("by_ownerId", ["ownerId"])
    .index("by_ownerBackfillStatus", ["ownerBackfillStatus"])
    .index("by_ownerId_and_workflowStage", ["ownerId", "workflowStage"])
    .index("by_ownerId_and_workflowStageRank_and_updatedAt", [
      "ownerId",
      "workflowStageRank",
      "updatedAt",
    ])
    .index("by_workflowStage", ["workflowStage"])
    .index("by_dashboardCompanyKey", ["dashboardCompanyKey"])
    .index("by_dashboardCompanyKey_and_dashboardFiscalYearRank", [
      "dashboardCompanyKey",
      "dashboardFiscalYearRank",
    ])
    // 2026-08-06 second amendment (Client → Status widen phase): per-client
    // stage-ordered pagination. Rank is the FROZEN persisted rank
    // (on_hold=7 before delivered=8); presentation re-maps complete runs
    // into WORKFLOW_STAGE_PIPELINE_ORDER. Rows with a missing rank sort
    // before all ranked rows — the rank-presence verification pass
    // (dashboardBackfill.verifyStageCounts Pass 0) must report zero before
    // consumers treat this index as complete.
    .index("by_dashboardCompanyKey_and_workflowStageRank_and_updatedAt", [
      "dashboardCompanyKey",
      "workflowStageRank",
      "updatedAt",
    ])
    .index("by_client_owner_stage_rank_updated", [
      "dashboardCompanyKey",
      "ownerId",
      "workflowStageRank",
      "updatedAt",
    ])
    .index("by_createdAt", ["createdAt"])
    .index("by_updatedAt", ["updatedAt"])
    .index("by_lastViewedAt", ["lastViewedAt"])
    // Story 0 (AD-19): review projects pointing at a deleted source are
    // detached by the purge's final page through this range.
    .index("by_sourceProjectId", ["sourceProjectId"])
    // 2026-10-14: the projects linked to one saved client (merge, backfill).
    .index("by_clientId", ["clientId"])
    .searchIndex("search_dashboardSearchText", {
      searchField: "dashboardSearchText",
      // dashboardCompanyKey (2026-10-14): scopes search to one client.
      filterFields: [
        "workflowStage",
        "ownerId",
        "industry",
        "scienceCode",
        "dashboardCompanyKey",
      ],
    }),

  // 2026-10-14 amendment "Saved clients, client merge, and the Projects page
  // redesign" (D7 widen). One row per client. nameKey is
  // dashboardCompanyKey(name), the key that groups projects today. A merge
  // turns the merged rows into `merged` tombstones that point at the kept
  // client; at most one `active` row exists per nameKey. dashboardCompanies
  // stays a projection and is not replaced by this table.
  clients: defineTable({
    name: v.string(),
    nameKey: v.string(),
    // Usual fiscal year end (month 1 to 12 and a day valid for that month);
    // both set or both absent.
    fiscalYearEndMonth: v.optional(v.number()),
    fiscalYearEndDay: v.optional(v.number()),
    industry: v.optional(v.string()),
    // 2026-10-29 (owner: "We can include the company website field"): the
    // company's website, a normalized absolute http(s) address
    // (shared/companyWebsite.ts). Saving one reads it into a company file.
    website: v.optional(v.string()),
    // The latest read of `website`: requested, read or failed with a plain
    // reason. Written by the server only; never part of Edit company's
    // stale check (`updatedAt` does not move).
    websiteRead: v.optional(
      v.object({
        url: v.string(),
        status: v.union(v.literal("reading"), v.literal("read"), v.literal("failed")),
        requestedAt: v.number(),
        finishedAt: v.optional(v.number()),
        reason: v.optional(v.string()),
        // 2026-11-04 (the company profile, Read again): a read of the same
        // saved address asked for again. A failed one keeps the file the
        // address was already read into, since that text is still right.
        again: v.optional(v.literal(true)),
      })
    ),
    // The company file the website was last read into; archived when a new
    // website replaces it or the website is removed.
    websiteFileId: v.optional(v.id("companyFiles")),
    // ── 2026-11-04: the company summary (docs/product-domain.md, "The company
    // profile"). Two or three plain sentences on what the company does,
    // shown on the company page only (drafts and the Assistant never read
    // it). Drafted by the Haiku tier from the website file after a website
    // read saves, while no person has written one; written or changed by
    // Managers and Admins (`companySummary.updateCompanySummary`), whose
    // text a later read never replaces. Absent: no summary (a failed draft
    // leaves it absent). Widen only, no backfill.
    summary: v.optional(
      v.object({
        text: v.string(),
        // The website address the AI drafted from, kept after a person edits
        // it, so the card still says "Drafted by AI from <host>".
        aiDraftedFrom: v.optional(v.string()),
        aiDraftedAt: v.optional(v.number()),
        // The person who last wrote or changed it, and when. Set: a person's
        // text, never overwritten by the AI.
        editedBy: v.optional(v.id("users")),
        editedAt: v.optional(v.number()),
      })
    ),
    // ── end of the company summary block.
    status: v.union(v.literal("active"), v.literal("merged")),
    mergedIntoClientId: v.optional(v.id("clients")),
    mergedAt: v.optional(v.number()),
    mergedBy: v.optional(v.id("users")),
    // 2026-10-28 (the company page): on a merge tombstone, how many live
    // projects moved from it, for the note an old link shows ("Its 2
    // projects are here now."). Absent on tombstones made before.
    mergedProjectCount: v.optional(v.number()),
    // 2026-10-26 (Phase C): every name this company had before a rename,
    // and every name of the companies merged into it (theirs included),
    // so company file labels hide them all. Written by mergeClients.
    formerNames: v.optional(v.array(v.string())),
    // True when formerNames holds the whole history (set by mergeClients and
    // on rows made since); older rows also walk their merge tombstones.
    nameHistoryComplete: v.optional(v.boolean()),
    // 2026-11-18 widen (a company holds all its files): on a merge tombstone
    // whose files are still moving, the active company they move to. A
    // merge moves the first 100 files at once and the rest in scheduled
    // steps (`clients.moveMergedCompanyFiles`); a draft of a project of that
    // company waits until none is left. Cleared once every file has moved.
    // A later merge of that company points it at the new kept company.
    companyFilesMovingTo: v.optional(v.id("clients")),
    // 2026-11-18 (review P3-3): when that move last moved files (set with
    // the mark and by every step). A move with no progress for 10 minutes
    // is started again, or its mark cleared, by the stalled-move sweep.
    companyFilesMoveAt: v.optional(v.number()),
    createdBy: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status_and_nameKey", ["status", "nameKey"])
    .index("by_nameKey", ["nameKey"])
    // 2026-10-26 (Phase C): the companies merged into one, whose names its
    // files may still carry (company file labels hide them).
    .index("by_mergedIntoClientId", ["mergedIntoClientId"])
    // 2026-11-18: the merged companies whose files still move into one.
    .index("by_companyFilesMovingTo", ["companyFilesMovingTo"])
    // 2026-11-18: moves by when they last made progress (the stalled-move sweep).
    .index("by_companyFilesMoveAt", ["companyFilesMoveAt"]),

  dashboardBackfillRuns: defineTable({
    runKey: v.string(),
    // "failed" (2026-08-06 correction): a live stageCounts run aborts —
    // rather than writing counts on an unverified base — when Pass 0 finds
    // projects with a missing workflowStageRank; the remediation is recorded
    // in `note`. Failed and completed runs can both be re-run.
    status: v.union(v.literal("running"), v.literal("completed"), v.literal("failed")),
    dryRun: v.boolean(),
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
    // 2026-08-06 second amendment: verification counters recorded by the
    // stageCounts backfill passes (rank-presence, patched companies,
    // verification mismatches, over-bound companies, projectCount-divergent
    // companies). Server-written only.
    stats: v.optional(v.record(v.string(), v.number())),
    // Human-readable failure/remediation note (server-written only).
    note: v.optional(v.string()),
  }).index("by_runKey", ["runKey"]),

  dashboardCompanies: defineTable({
    companyKey: v.string(),
    clientName: v.string(),
    projectCount: v.number(),
    // 2026-08-06 second amendment (widen phase): exact per-client stage
    // counts. Keys are canonical stage literals plus "legacy"; invariant
    // sum(stageCounts) === projectCount. Optional during widen — absent
    // means "not yet backfilled" and consumers MUST fail honest (loaded-only
    // counts, hide-empty disabled), never treat absence as zero. Maintained
    // in the same transaction as stage transitions, project create/delete,
    // and client-name reassignment; the verified backfill establishes it on
    // pre-widen rows. Written only by server mutations (never client input).
    stageCounts: v.optional(v.record(v.string(), v.number())),
    // Derived fallback fiscal year end from the company's newest project with
    // one set (populated by dashboardProjection writers so AllCompaniesTable
    // does not need chunked CompanyYearEndsLoader fallback queries).
    derivedFiscalYearEndMonth: v.optional(v.number()),
    derivedFiscalYearEndDay: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_companyKey", ["companyKey"])
    .index("by_companyKey_and_updatedAt", ["companyKey", "updatedAt"]),

  // PSOS-07: append-only project audit history. No update/delete API is
  // exported; later tickets widen this discriminated union for new event kinds.
  ownerBackfillRuns: defineTable({
    runKey: v.string(),
    actorId: v.id("users"),
    totals: v.object({
      scanned: v.number(),
      ownerFromWriter: v.number(),
      ownerFromCreator: v.number(),
      flaggedForReview: v.number(),
      stageDrafting: v.number(),
      stageIntake: v.number(),
      skippedOwner: v.number(),
      skippedStage: v.number(),
    }),
    completedAt: v.number(),
  }).index("by_runKey", ["runKey"]),

  projectEvents: defineTable(
    v.union(
      v.object({
        projectId: v.id("projects"),
        type: v.literal("ownership_transferred"),
        actorId: v.id("users"),
        at: v.number(),
        from: v.optional(v.id("users")),
        to: v.id("users"),
        note: v.optional(v.string()),
      }),
      v.object({
        projectId: v.id("projects"),
        type: v.literal("stage_changed"),
        actorId: v.id("users"),
        at: v.number(),
        from: v.optional(workflowStageValidator),
        to: workflowStageValidator,
        note: v.optional(v.string()),
      })
    )
  )
    .index("by_projectId", ["projectId"])
    .index("by_projectId_and_type", ["projectId", "type"])
    // Additive (2026-08-07): bounded newest-first activity reads for the
    // read-only project activity timeline. Widen-only — no data migration.
    .index("by_projectId_and_at", ["projectId", "at"]),

  workItems: defineTable({
    projectId: v.id("projects"),
    kind: workItemKindValidator,
    assigneeId: v.id("users"),
    assignerId: v.id("users"),
    dueAt: v.optional(v.number()),
    dueSortAt: v.optional(v.number()),
    instructions: v.string(),
    blocking: v.boolean(),
    status: workItemStatusValidator,
    completedAt: v.optional(v.number()),
    completedBy: v.optional(v.id("users")),
    resolutionNote: v.optional(v.string()),
    version: v.number(),
    createRequestId: v.string(),
    createRequestFingerprint: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_assigneeId_and_status", ["assigneeId", "status"])
    .index("by_assigneeId_and_status_and_dueAt", ["assigneeId", "status", "dueAt"])
    .index("by_assigneeId_and_status_and_kind_and_dueAt", [
      "assigneeId",
      "status",
      "kind",
      "dueAt",
    ])
    .index("by_assigneeId_and_status_and_dueSortAt", [
      "assigneeId",
      "status",
      "dueSortAt",
    ])
    .index("by_assigneeId_and_status_and_kind_and_dueSortAt", [
      "assigneeId",
      "status",
      "kind",
      "dueSortAt",
    ])
    .index("by_assignerId_and_status", ["assignerId", "status"])
    .index("by_assignerId_and_status_and_dueAt", ["assignerId", "status", "dueAt"])
    .index("by_projectId_and_status", ["projectId", "status"])
    .index("by_projectId_and_status_and_blocking", ["projectId", "status", "blocking"])
    .index("by_projectId_and_status_and_dueAt", ["projectId", "status", "dueAt"])
    .index("by_status_and_dueAt", ["status", "dueAt"])
    .index("by_assignerId_and_createRequestId", ["assignerId", "createRequestId"]),

  workItemOversight: defineTable({
    viewerId: v.id("users"),
    workItemId: v.id("workItems"),
    projectId: v.id("projects"),
    assigneeId: v.id("users"),
    dueSortAt: v.number(),
    sourceAssigner: v.boolean(),
    sourceOwner: v.boolean(),
    updatedAt: v.number(),
  })
    .index("by_viewerId_and_dueSortAt", ["viewerId", "dueSortAt"])
    .index("by_viewerId_and_workItemId", ["viewerId", "workItemId"])
    .index("by_workItemId", ["workItemId"])
    .index("by_projectId_and_viewerId", ["projectId", "viewerId"]),

  oversightRebuilds: defineTable({
    projectId: v.id("projects"),
    reason: v.union(
      v.literal("ownership_transfer"),
      v.literal("owner_review_assign"),
      v.literal("repair")
    ),
    fromOwnerId: v.optional(v.id("users")),
    toOwnerId: v.id("users"),
    affectedViewerIds: v.optional(v.array(v.id("users"))),
    status: v.union(
      v.literal("pending"),
      v.literal("running"),
      v.literal("completed"),
      v.literal("superseded"),
      v.literal("failed")
    ),
    cursor: v.optional(v.string()),
    attempts: v.number(),
    lastError: v.optional(v.string()),
    startedAt: v.number(),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_projectId_and_status", ["projectId", "status"])
    .index("by_fromOwnerId_and_status", ["fromOwnerId", "status"])
    .index("by_toOwnerId_and_status", ["toOwnerId", "status"])
    .index("by_status_and_updatedAt", ["status", "updatedAt"]),

  oversightSyncing: defineTable({
    viewerId: v.id("users"),
    projectId: v.id("projects"),
    rebuildId: v.id("oversightRebuilds"),
    startedAt: v.number(),
  })
    .index("by_viewerId", ["viewerId"])
    .index("by_rebuildId", ["rebuildId"])
    .index("by_projectId", ["projectId"]),

  myWorkBackfillRuns: defineTable({
    runKey: v.string(),
    status: v.union(v.literal("running"), v.literal("completed"), v.literal("failed")),
    phase: v.optional(v.union(v.literal("projects"), v.literal("workItems"), v.literal("verifyProjects"), v.literal("verifyWorkItems"))),
    dryRun: v.boolean(),
    cursor: v.optional(v.string()),
    scanned: v.number(),
    patched: v.number(),
    verificationMismatches: v.optional(v.number()),
    startedAt: v.number(),
    updatedAt: v.number(),
    verifiedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  })
    .index("by_runKey", ["runKey"])
    .index("by_status_and_updatedAt", ["status", "updatedAt"])
    .index("by_status_and_dryRun_and_updatedAt", ["status", "dryRun", "updatedAt"]),

  workItemEvents: defineTable(
    v.union(
      v.object({
        workItemId: v.id("workItems"), projectId: v.id("projects"),
        type: v.literal("created"), actorId: v.id("users"), at: v.number(), itemVersion: v.number(),
        detail: v.object({ kind: workItemKindValidator, assigneeId: v.id("users"), blocking: v.boolean(), dueAt: v.optional(v.number()) }),
      }),
      v.object({
        workItemId: v.id("workItems"), projectId: v.id("projects"),
        type: v.literal("reassigned"), actorId: v.id("users"), at: v.number(), itemVersion: v.number(),
        detail: v.object({ fromAssigneeId: v.id("users"), toAssigneeId: v.id("users"), note: v.optional(v.string()) }),
      }),
      v.object({
        workItemId: v.id("workItems"), projectId: v.id("projects"),
        type: v.literal("blocking_changed"), actorId: v.id("users"), at: v.number(), itemVersion: v.number(),
        detail: v.object({ fromBlocking: v.boolean(), toBlocking: v.boolean(), note: v.optional(v.string()) }),
      }),
      v.object({
        workItemId: v.id("workItems"), projectId: v.id("projects"),
        type: v.literal("due_changed"), actorId: v.id("users"), at: v.number(), itemVersion: v.number(),
        detail: v.object({ fromDueAt: v.optional(v.number()), toDueAt: v.optional(v.number()), note: v.optional(v.string()) }),
      }),
      v.object({
        workItemId: v.id("workItems"), projectId: v.id("projects"),
        type: v.literal("completed"), actorId: v.id("users"), at: v.number(), itemVersion: v.number(),
        detail: v.object({ resolutionNote: v.optional(v.string()), onBehalfOfAssignee: v.boolean() }),
      }),
      v.object({
        workItemId: v.id("workItems"), projectId: v.id("projects"),
        type: v.literal("declined"), actorId: v.id("users"), at: v.number(), itemVersion: v.number(),
        detail: v.object({ reason: v.string() }),
      }),
      v.object({
        workItemId: v.id("workItems"), projectId: v.id("projects"),
        type: v.literal("canceled"), actorId: v.id("users"), at: v.number(), itemVersion: v.number(),
        detail: v.object({ reason: v.optional(v.string()) }),
      })
    )
  )
    .index("by_workItemId", ["workItemId"])
    .index("by_workItemId_and_itemVersion", ["workItemId", "itemVersion"])
    .index("by_projectId", ["projectId"])
    .index("by_projectId_and_at", ["projectId", "at"]),

  // ─── BNH-35: admin-curated project tags (nested via parentId) ──────────────
  tags: defineTable({
    name: v.string(),
    parentId: v.optional(v.id("tags")),
    // "industry" (seeded taxonomy), "writer" (assignment), or "custom".
    kind: v.optional(
      v.union(v.literal("industry"), v.literal("writer"), v.literal("custom"))
    ),
    createdAt: v.number(),
  }).index("by_parentId", ["parentId"]),

  // ─── BNH-16: per-call AI token usage + estimated cost ───────────────────────
  aiUsage: defineTable({
    projectId: v.optional(v.id("projects")),
    generationId: v.optional(v.id("generations")),
    candidateRunId: v.optional(v.id("generationCandidateRuns")),
    durationMs: v.optional(v.number()),
    userId: v.optional(v.string()),
    writerName: v.optional(v.string()),
    agentThreadId: v.optional(v.string()),
    callSite: v.string(), // e.g. "generation:242", "chat", "financial"
    model: v.string(),
    inputTokens: v.number(),
    outputTokens: v.number(),
    cacheCreationInputTokens: v.optional(v.number()),
    // 2026-09-24 widen: the part of cacheCreationInputTokens written with the
    // 1-hour TTL (2x input rather than 1.25x). Absent on older rows.
    cacheCreation1hInputTokens: v.optional(v.number()),
    cacheReadInputTokens: v.optional(v.number()),
    costUsd: v.number(),
    // 2026-09-24 widen: "native" when the provider reported the charge
    // (OpenRouter usage.cost), "estimated" when it came from
    // shared/modelPricing.ts. Absent on rows written before the field.
    costSource: v.optional(v.union(v.literal("native"), v.literal("estimated"))),
    // 2026-09-25 widen: why the provider stopped, as it reported it
    // (Anthropic `stop_reason`, OpenRouter `finish_reason`), so an answer
    // cut off at the output limit ("max_tokens", "length") is visible.
    // Absent on older rows and when the provider sent none.
    stopReason: v.optional(v.string()),
    // 2026-09-25 widen (owner decision 30): "openrouter" when an
    // Anthropic-gateway call went through OpenRouter's Messages endpoint;
    // absent means the call went direct (or used another gateway).
    transport: v.optional(v.literal("openrouter")),
    // The provider OpenRouter reports serving that call (expected
    // "Anthropic": the request pins it). Absent on direct calls.
    servedProvider: v.optional(v.string()),
    // 2026-09-26 widen (decision 65): a Brief preparation's call (call site
    // "preparation:brief") names the preparation and attempt it was made
    // for. The row outlives the preparation's content (usage totals stay).
    briefPreparationId: v.optional(v.id("briefPreparations")),
    preparationAttemptId: v.optional(v.string()),
    // 2026-09-27 (second) widen: a call stopped part way (stop reason
    // "aborted"). Its input is as the stream reported it; its output is
    // estimated from the characters already received, so the cost is not
    // understated.
    partial: v.optional(v.boolean()),
    // 2026-10-19 widen (chat parity Phase A): report chat steps record the
    // effort the step was sent with ("default" when none was set) and the
    // time from the request to the first output block. Absent elsewhere.
    effort: v.optional(v.string()),
    firstTokenMs: v.optional(v.number()),
    // 2026-10-27 widen (F1, step 1): an Anthropic request's characters as
    // sent, as text (system, messages, tools), and the part in user turns.
    // Absent on older rows and on other providers' calls.
    requestChars: v.optional(v.number()),
    evidenceChars: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_createdAt", ["createdAt"])
    .index("by_briefPreparationId", ["briefPreparationId"])
    .index("by_projectId", ["projectId"])
    .index("by_projectId_and_createdAt", ["projectId", "createdAt"])
    .index("by_generationId", ["generationId"])
    // Round 2 (F2): the recent Brief durations that pace "Reading the
    // interview" (seeds.getReadingFacts).
    .index("by_callSite_and_createdAt", ["callSite", "createdAt"]),

  // Hourly AI usage rollups updated incrementally in logUsage so admin
  // reporting stays fast even after raw aiUsage retention pruning.
  aiUsageRollups: defineTable({
    bucketStart: v.number(),
    model: v.string(),
    callSite: v.string(),
    calls: v.number(),
    inputTokens: v.number(),
    outputTokens: v.number(),
    cacheCreationInputTokens: v.number(),
    cacheReadInputTokens: v.number(),
    costUsd: v.number(),
    updatedAt: v.number(),
  })
    .index("by_bucketStart", ["bucketStart"])
    .index("by_bucketStart_and_model_and_callSite", ["bucketStart", "model", "callSite"]),

  transcripts: defineTable({
    projectId: v.id("projects"),
    content: v.string(),
    wordCount: v.optional(v.number()),
    createdAt: v.number(),
    // 2026-09-03 widen: multiple transcripts per project. Legacy rows have
    // none of the three; readers go through convex/lib/transcripts.ts, which
    // labels them "Interview transcript" and orders them by createdAt.
    label: v.optional(v.string()),
    position: v.optional(v.number()),
    contentHash: v.optional(v.string()),
    // 2026-09-24 widen (transcript method, docs/product-domain.md): the
    // uploaded original, what the parser detected and read, archive state
    // for Replace and Remove, and the speaker and facts pipeline states.
    // `content` stays verbatim and immutable; every turn and fact offset
    // indexes into it.
    originalStorageId: v.optional(v.id("_storage")),
    sourceFormat: v.optional(transcriptSourceFormatValidator),
    parserVersion: v.optional(v.string()),
    // The turn build chain that owns this row's rebuild. A chain that finds
    // another id here stops, so two chains never interleave their writes.
    // The id carries its start time (`structureBuildStartedAt`).
    structureBuildId: v.optional(v.string()),
    // An upload asked for the model's look at speakers the rules could not
    // place. Kept on the row, so a chain that takes the build over still
    // asks; cleared when the build finishes.
    structureModelRoles: v.optional(v.boolean()),
    // 2026-09-25 widen (review): the names the speaker labels hold besides
    // the labels themselves, written by the build with `parserVersion`, so a
    // placeholder map built at generation start reads them instead of
    // parsing the text again. Absent when too many to keep; then the text
    // is parsed.
    speakerNames: v.optional(storedSpeakerNamesValidator),
    archivedAt: v.optional(v.number()),
    supersededById: v.optional(v.id("transcripts")),
    // 2026-09-25 widen (duplicate copy scope): the row a duplicate copied
    // this one from, so only that row's original file comes along with it.
    copiedFromTranscriptId: v.optional(v.id("transcripts")),
    speakerStatus: v.optional(
      v.union(v.literal("unchecked"), v.literal("needs_check"), v.literal("confirmed"))
    ),
    factsStatus: v.optional(
      v.union(v.literal("none"), v.literal("queued"), v.literal("ready"), v.literal("failed"))
    ),
    factsCopyFromTranscriptId: v.optional(v.id("transcripts")),
    factsVersion: v.optional(v.string()),
  })
    .index("by_projectId", ["projectId"])
    // A project's active rows (archivedAt absent) without reading archived
    // text: every project transcript read goes through this index.
    .index("by_projectId_and_archivedAt", ["projectId", "archivedAt"])
    .index("by_originalStorageId", ["originalStorageId"])
    // Same text in another project: its roles and facts carry over.
    .index("by_contentHash", ["contentHash"]),

  // 2026-09-24 widen: one row per speaker turn of a transcript, parsed on
  // the server from the stored text (shared/transcriptParse.ts). Offsets
  // index the transcript's verbatim `content`.
  transcriptTurns: defineTable({
    transcriptId: v.id("transcripts"),
    projectId: v.id("projects"),
    parserVersion: v.string(),
    index: v.number(),
    speakerLabel: v.optional(v.string()),
    startMs: v.optional(v.number()),
    endMs: v.optional(v.number()),
    charStart: v.number(),
    charEnd: v.number(),
    cleanText: v.string(),
  })
    .index("by_transcriptId_and_index", ["transcriptId", "index"])
    // 2026-09-25: the turns a cited span touches, without reading the rest
    // (owner decision 25 outside facts mode, convex/lib/citationSpeakers.ts).
    .index("by_transcriptId_and_charStart", ["transcriptId", "charStart"])
    .index("by_projectId", ["projectId"]),

  // 2026-09-24 widen: one role per speaker label of a transcript. Roles are
  // joined to turns at render time, so a correction never rewrites turns.
  transcriptSpeakers: defineTable({
    transcriptId: v.id("transcripts"),
    projectId: v.id("projects"),
    label: v.string(),
    role: transcriptSpeakerRoleValidator,
    roleSource: v.union(v.literal("heuristic"), v.literal("model"), v.literal("consultant")),
    confidence: v.number(),
    turnCount: v.number(),
    sampleTurnIndex: v.optional(v.number()),
    confirmedBy: v.optional(v.id("users")),
    confirmedAt: v.optional(v.number()),
  })
    .index("by_transcriptId_and_label", ["transcriptId", "label"])
    .index("by_projectId", ["projectId"]),

  // 2026-09-24 widen: verified SR&ED facts of one transcript text. Generation
  // input only, never report prose; each quote was located in the verbatim
  // transcript and byte-checked before the row was written.
  transcriptFacts: defineTable({
    transcriptId: v.id("transcripts"),
    projectId: v.id("projects"),
    sourceContentHash: v.string(),
    factsVersion: v.string(),
    key: v.string(),
    type: transcriptFactTypeValidator,
    claim: v.string(),
    turnIndexes: v.array(v.number()),
    quotes: v.array(
      v.object({
        charStart: v.number(),
        charEnd: v.number(),
        exactExcerpt: v.string(),
        match: v.union(v.literal("exact"), v.literal("normalized")),
      })
    ),
    speakerLabel: v.optional(v.string()),
    confidence: v.number(),
  })
    .index("by_transcriptId_and_factsVersion", ["transcriptId", "factsVersion"])
    .index("by_projectId", ["projectId"]),

  // 2026-09-24 widen: one row per extraction of a transcript text under a
  // FACTS_VERSION, so extraction runs once and a failure is visible.
  transcriptFactRuns: defineTable({
    transcriptId: v.id("transcripts"),
    projectId: v.id("projects"),
    sourceContentHash: v.string(),
    factsVersion: v.string(),
    model: v.string(),
    adapter: v.optional(v.union(v.literal("citations"), v.literal("structured"), v.literal("copy"))),
    status: v.union(v.literal("queued"), v.literal("running"), v.literal("ready"), v.literal("failed")),
    counts: v.object({ proposed: v.number(), verified: v.number(), dropped: v.number() }),
    usage: v.optional(
      v.object({ inputTokens: v.number(), outputTokens: v.number(), costUsd: v.optional(v.number()) })
    ),
    error: v.optional(v.string()),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    // 2026-09-25 widen: the speaker labels whose words were not evidence
    // when the facts were extracted (interviewer or other). A ready run goes
    // stale when one of them becomes client or unknown, so the next request
    // extracts again (review of step 5).
    excludedLabels: v.optional(v.array(v.string())),
    // 2026-09-25 widen: the parser version of the turns the facts index. A
    // ready run is stale once the transcript is rebuilt with another one.
    parserVersion: v.optional(v.string()),
    // 2026-10-26 widen (failure 6): background extraction failed on a
    // stretch too dense for one answer even after splitting it. While the
    // text, FACTS_VERSION and parser version stay the same, no extraction
    // is tried again; drafts read the transcript the usual way.
    tooDense: v.optional(v.boolean()),
  })
    .index("by_transcriptId_and_sourceContentHash_and_factsVersion", [
      "transcriptId",
      "sourceContentHash",
      "factsVersion",
    ])
    .index("by_projectId", ["projectId"])
    .index("by_status_and_startedAt", ["status", "startedAt"]),

  // 2026-09-03 widen: multiple transcripts per project. Condensed stand-in for
  // one transcript, reused across generations. Keyed by the transcript, the
  // hash of the text it was built from and CONDENSE_VERSION, so a re-condense
  // happens only when the text or the condense contract changes.
  transcriptDigests: defineTable({
    transcriptId: v.id("transcripts"),
    projectId: v.id("projects"),
    sourceContentHash: v.string(),
    condenseVersion: v.string(),
    // Rendered text fed to the prompt.
    content: v.string(),
    // JSON string of the validated digest object.
    structured: v.string(),
    // 2026-09-25 widen: the same windows typed (dual write; filled on older
    // rows by transcriptDigests.backfillStructuredData). Readers take this
    // first. `structured` stays written for code that predates it.
    structuredData: v.optional(transcriptDigestStructuredValidator),
    model: v.string(),
    promptVersion: v.string(),
    charCount: v.number(),
    originalLength: v.number(),
    createdAt: v.number(),
  })
    .index("by_transcriptId_and_sourceContentHash_and_condenseVersion", [
      "transcriptId",
      "sourceContentHash",
      "condenseVersion",
    ])
    .index("by_projectId", ["projectId"]),

  qaFindings: defineTable({
    section: v.optional(v.string()),
    findingKey: v.optional(v.string()),
    reportId: v.id("reports"),
    revisionNumber: v.number(),
    contentHash: v.string(),
    check: v.string(),
    message: v.string(),
    blocking: v.boolean(),
  })
    .index("by_reportId_and_revisionNumber_and_contentHash_and_findingKey", ["reportId", "revisionNumber", "contentHash", "findingKey"])
    // 2026-09-25: replaces the index that carried the finding message text;
    // the message is matched on the (few) rows of one check instead.
    .index("by_reportId_and_contentHash_and_check_and_blocking", ["reportId", "contentHash", "check", "blocking"])
    .index("by_reportId_and_revisionNumber_and_contentHash_and_blocking", ["reportId", "revisionNumber", "contentHash", "blocking"]),

  reports: defineTable({
    projectId: v.id("projects"),
    // Legacy text is cleared after reportBodies has been backfilled.
    content: v.optional(v.string()),
    version: v.number(),
    generatedAt: v.number(),
    updatedAt: v.number(),
    generationId: v.optional(v.id("generations")),
    sourceTranscriptId: v.optional(v.id("transcripts")),
    // 2026-09-03 widen: the full ordered set; sourceTranscriptId stays the first.
    sourceTranscriptIds: v.optional(v.array(v.id("transcripts"))),
    provenanceId: v.optional(v.id("reportProvenance")),
    revisionNumber: v.optional(v.number()),
    contentHash: v.optional(v.string()),
  })
    .index("by_projectId", ["projectId"])
    .index("by_generationId", ["generationId"])
    .index("by_provenanceId", ["provenanceId"]),

  reportBodies: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    content: v.string(),
    revisionNumber: v.number(),
    contentHash: v.string(),
    updatedAt: v.number(),
    provenanceId: v.optional(v.id("reportProvenance")),
    postSaveJobId: v.optional(v.id("_scheduled_functions")),
  })
    .index("by_projectId", ["projectId"])
    .index("by_reportId", ["reportId"])
    .index("by_provenanceId", ["provenanceId"]),

  reportPendingProvenance: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    sourceProvenanceId: v.id("reportProvenance"),
    revisionNumber: v.number(),
    contentHash: v.string(),
    status: v.union(v.literal("needs_review"), v.literal("approved"), v.literal("rejected")),
    claims: v.array(claimCitationValidator),
    generationId: v.optional(v.id("generations")),
    sourceTranscriptId: v.optional(v.id("transcripts")),
    sourceTranscriptIds: v.optional(v.array(v.id("transcripts"))),
    digestIds: v.optional(v.array(v.id("transcriptDigests"))),
    createdAt: v.number(),
    createdBy: v.optional(v.id("users")),
    reviewedAt: v.optional(v.number()),
    reviewedBy: v.optional(v.id("users")),
  })
    .index("by_reportId", ["reportId"])
    .index("by_projectId", ["projectId"])
    .index("by_sourceProvenanceId", ["sourceProvenanceId"]),

  comments: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    commenterId: v.string(),
    commenterType: v.union(v.literal("client"), v.literal("writer")),
    highlightFrom: v.number(),
    highlightTo: v.number(),
    highlightText: v.string(),
    body: v.string(),
    suggestedEdit: v.optional(v.string()),
    resolved: v.boolean(),
    createdAt: v.number(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_reportId", ["reportId"]),

  commenters: defineTable({
    projectId: v.id("projects"),
    name: v.string(),
    color: v.string(),
    createdAt: v.number(),
  }).index("by_projectId", ["projectId"]),

  financialUploads: defineTable({
    projectId: v.id("projects"),
    fileName: v.string(),
    fileType: v.union(
      v.literal("slack_export"),
      v.literal("whatsapp_chat"),
      v.literal("git_log"),
      v.literal("timesheet"),
      v.literal("trial_balance"),
      v.literal("general_ledger"),
      v.literal("other")
    ),
    content: v.string(),
    createdAt: v.number(),
    processingStatus: v.optional(
      v.union(
        v.literal("queued"),
        v.literal("running"),
        v.literal("completed"),
        v.literal("failed")
      )
    ),
    processingError: v.optional(v.string()),
    startedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
  })
    .index("by_projectId", ["projectId"])
    .index("by_processingStatus_and_createdAt", ["processingStatus", "createdAt"]),

  timesheetEntries: defineTable({
    projectId: v.id("projects"),
    uploadId: v.id("financialUploads"),
    personName: v.string(),
    date: v.string(),
    hours: v.number(),
    hoursBasis: v.optional(v.union(v.literal("explicit"), v.literal("estimated"))),
    description: v.string(),
    sredEligible: v.boolean(),
    sredReason: v.optional(v.string()),
    confidence: v.union(v.literal("high"), v.literal("medium"), v.literal("low")),
    source: v.string(),
    reviewStatus: v.optional(
      v.union(v.literal("pending"), v.literal("approved"), v.literal("rejected"))
    ),
    reviewedBy: v.optional(v.id("users")),
    reviewedAt: v.optional(v.number()),
  })
    .index("by_projectId", ["projectId"])
    .index("by_uploadId", ["uploadId"]),

  financialSummaries: defineTable({
    projectId: v.id("projects"),
    totalHours: v.number(),
    sredHours: v.number(),
    nonSredHours: v.number(),
    personnelBreakdown: v.string(),
    generatedAt: v.number(),
  }).index("by_projectId", ["projectId"]),

  // 2026-11-02: a writer's private star on a project (the Projects page's
  // Starred view and the star on cards and the project top bar). One row per
  // person and project; it goes with the project (PROJECT_SCOPED_TABLES).
  projectStars: defineTable({
    userId: v.id("users"),
    projectId: v.id("projects"),
    createdAt: v.number(),
  })
    .index("by_projectId_and_userId", ["projectId", "userId"])
    .index("by_userId_and_createdAt", ["userId", "createdAt"]),

  reportViews: defineTable({
    projectId: v.id("projects"),
    viewerName: v.string(),
    viewerType: v.union(v.literal("client"), v.literal("writer")),
    viewedAt: v.number(),
    reportId: v.optional(v.id("reports")),
    reportVersion: v.optional(v.number()),
    revisionNumber: v.optional(v.number()),
    snapshotId: v.optional(v.id("reportSnapshots")),
    contentHash: v.optional(v.string()),
  })
    .index("by_projectId", ["projectId"])
    .index("by_viewedAt", ["viewedAt"]),

  generations: defineTable({
    projectId: v.id("projects"),
    // 2026-09-03 widen: absent when the project has no transcript (docs-only
    // generation).
    transcriptId: v.optional(v.id("transcripts")),
    // 2026-09-03 widen: multiple transcripts per project. The frozen set in
    // position order, how it was fed to the model, and the digests used when
    // inputMode is "digest".
    transcriptIds: v.optional(v.array(v.id("transcripts"))),
    inputMode: v.optional(v.union(v.literal("full"), v.literal("digest"))),
    digestIds: v.optional(v.array(v.id("transcriptDigests"))),
    // 2026-09-24 widen (transcript method): whether this generation reads
    // fact packs in place of digests or full text (the transcripts.factsMode
    // setting applied at reservation), and the frozen, reversible name
    // placeholder map every generation-owned provider call uses.
    transcriptFacts: v.optional(v.boolean()),
    // 2026-09-25 widen: `bare` marks an entry whose id also restores when a
    // model writes it without brackets. Maps frozen before then lack it and
    // restore bracketed tokens only (Summary recovery copies them as is).
    // 2026-09-26 widen: `at: "label"` marks a parser v8 weak label hidden
    // only where it stands as a label.
    placeholders: v.optional(
      placeholderMapValidator
    ),
    // 2026-10-30 widen (owner, "please fix all properly", item 2): the
    // project record's company name, frozen with the placeholder map, for
    // the claimant line the analysis, every Line draft and repair, the Seeds
    // and QA carry (claimantNameFor in lib/transcriptPlaceholders.ts).
    // Summary recovery copies it. Absent on generations reserved before,
    // which send no claimant line.
    claimantName: v.optional(v.string()),
    // 2026-10-30 widen, review round 1 (P1-a): true when an admin had
    // switched placeholders off at reservation, so names are sent as written.
    // Frozen beside the map, since an empty map does not say the switch was
    // off. Summary recovery copies it.
    placeholdersOff: v.optional(v.boolean()),
    status: v.union(
      v.literal("reserved"),
      v.literal("running"),
      v.literal("awaiting_selection"),
      // Iterative mode: a section draft is waiting on the writer's
      // review/approval. Writer thinking time is unbounded — never reaped.
      v.literal("awaiting_input"),
      v.literal("completed"),
      v.literal("failed"),
      // Sprint 1 story 8 (CAP-7): a partial generation whose failed
      // candidates were retried into a linked recovery generation. Terminal;
      // excluded from history and stats; never "completed" without a report.
      v.literal("superseded")
    ),
    requestedAt: v.optional(v.number()),
    requestedBy: v.optional(v.id("users")),
    // Stable deployment-level prompt program and the exact learned guidance
    // disclosed through generation-owned provider calls. Optional for legacy
    // rows; learningDigestIds presence marks a reservation created after this
    // provenance contract shipped.
    promptVersion: v.optional(v.string()),
    learningDigestIds: v.optional(v.array(v.id("learningDigests"))),
    lengthTarget: v.optional(
      v.union(v.literal("concise"), v.literal("standard"), v.literal("full"))
    ),
    candidateMode: v.optional(
      v.union(
        v.literal("compare"),
        v.literal("single"),
        // Section-by-section drafting with writer approval between sections;
        // a background one-shot "ghost" draft runs for comparison only.
        v.literal("iterative")
      )
    ),
    // Step-by-step seeds story 1 (AD-31/33/40). Optional on this existing
    // table so pre-feature generations remain valid without a backfill.
    gatedWorkflow: v.optional(v.union(v.literal("sections"), v.literal("seeds"))),
    seedStageError: v.optional(v.string()),
    // undefined = not pinned; null = derive only from frozen startup sources.
    seedBriefPin: v.optional(v.union(v.id("generationBriefs"), v.null())),
    seedBriefInputsHash: v.optional(v.string()),
    seedStageVersion: v.optional(v.number()),
    briefVersionId: v.optional(v.id("generationBriefs")),
    summaryVersionId: v.optional(v.id("summaryVersions")),
    originGenerationId: v.optional(v.id("generations")),
    sourceIdMap: v.optional(
      v.array(
        v.object({
          originSourceId: v.id("generationSources"),
          recoverySourceId: v.id("generationSources"),
        })
      )
    ),
    seedRequestsReserved: v.optional(v.number()),
    singleModelId: v.optional(v.string()),
    // 2026-09-24 widen (model catalog): every model this generation uses,
    // frozen at reservation. Absent on older rows, which resolve from the
    // seed registry exactly as before. Rewritten only to leave a model its
    // tier was moved back from (modelMoves, 2026-10-23 second).
    modelFreeze: v.optional(modelFreezeValidator),
    // 2026-10-22 widen (model tracks): frozen models whose provider stopped
    // listing them, and the track model their calls went to instead. At
    // most one per frozen model. A redirect never rewrites modelFreeze.
    modelRedirects: v.optional(v.array(modelRedirectValidator)),
    // 2026-10-23 widen (owner, second): each model this generation left,
    // before a step the writer started, because its tier was moved back
    // from it, and the model it continues on. Absent: never rewritten.
    modelMoves: v.optional(v.array(modelMoveValidator)),
    // Compare mode's persisted model pair (exactly 2 ids). Absent on legacy
    // rows, which fall back to the full candidate roster.
    compareModelIds: v.optional(v.array(v.string())),
    retryOfGenerationId: v.optional(v.id("generations")),
    // A recovery generation can rerun only the failed models while carrying
    // successful candidates forward. The full compare pair remains in
    // compareModelIds for provenance; this bounded subset drives scheduling.
    retryModelIds: v.optional(v.array(v.string())),
    // Round 2 (decision 56): files the writer unticked in the start dialog.
    // The frozen sources skip them; retries freeze the same selection.
    excludedSources: v.optional(
      v.object({
        documentIds: v.array(v.id("projectDocuments")),
        transcriptIds: v.array(v.id("transcripts")),
        // 2026-10-26 (Phase C): company files left out.
        companyFileIds: v.optional(v.array(v.id("companyFiles"))),
      })
    ),
    // 2026-10-26 (Phase C, review round 3): the company whose files this
    // draft froze, when it froze any. Lets a reader that cannot afford to
    // read every frozen row tell whether the project has left that company.
    companyFilesFrom: v.optional(v.id("clients")),
    // 2026-10-28 (third, owner): the company files this draft could read but
    // did not fit in the frozen total (at most FROZEN_COMPANY_FILES, and
    // since 2026-11-17 the PINNED_FINAL_PDS on top), so the Inputs band
    // lists them as not captured.
    companyFilesLeftOut: v.optional(v.array(v.id("companyFiles"))),
    // 2026-10-27 (twelfth, owner): whether the draft froze anything from a
    // previous year (a file in the previous-year category, or a transcript a
    // duplicate copied from an earlier fiscal year). False: the Seed stage
    // opens with Previous-year status skipped. Absent (older drafts): no
    // automatic skip.
    previousYearMaterial: v.optional(v.boolean()),
    // 2026-10-26 (Phase D, step 2, re-check): a Summary recovery could not
    // copy every record of what the draft it recovers read, so the Inputs
    // band says its records were cut short. Carried to later recoveries.
    sourceUseTruncated: v.optional(v.literal(true)),
    seededCandidates: v.optional(v.number()),
    scheduledJobId: v.optional(v.id("_scheduled_functions")),
    previousProjectStatus: v.optional(
      v.union(
        v.literal("draft"),
        v.literal("generating"),
        v.literal("review"),
        v.literal("client_review"),
        v.literal("final")
      )
    ),
    // Legacy home of the agent outputs JSON. Since 2026-09-25 it, and
    // `brainProvenance` and `brainRetrievalBrief` below, live in
    // `generationArtifacts` rows once `outputsInArtifactsAt` is set (every new
    // generation, older ones after generations.backfillGenerationOutputs or
    // their first output write); the row fields are then never written again
    // and never read (convex/lib/generationOutputs.ts).
    agentOutputs: v.optional(v.string()),
    outputsInArtifactsAt: v.optional(v.number()),
    currentStep: v.optional(v.string()),
    // Legacy progress narration. Since 2026-09-25 new lines are rows of
    // `generationProgress`; this array is only read (dual read) and never
    // written again. `progressLogCopiedAt` marks a row whose array
    // generations.backfillGenerationProgress has copied into child rows, so
    // readers stop reading the array.
    progressLog: v.optional(v.array(v.string())),
    progressLogCopiedAt: v.optional(v.number()),
    // BNH-21: time-estimate + milestone progress for the loading screen.
    estimatedMs: v.optional(v.number()),
    totalCandidates: v.optional(v.number()),
    candidatesDone: v.optional(v.number()),
    candidatesFailed: v.optional(v.number()),
    // Post-assembly QA pass (iterative mode): survives panel close/reopen so
    // the UI can't re-trigger a pass that is already running.
    postQaStatus: v.optional(
      v.union(v.literal("running"), v.literal("done"), v.literal("failed"))
    ),
    // When the current post-QA pass flipped to "running" — the stale-pass
    // reaper's clock. Absent on rows from before the reaper existed (treated
    // as already stale, since nothing can still be running them).
    postQaStartedAt: v.optional(v.number()),
    // Stamped only when a new complete Single or Compare report lands before
    // QA. Legacy reports can acquire postQaStartedAt from a manual re-run.
    qaScoreRequired: v.optional(v.boolean()),
    // When the latest post-QA pass settled (done or failed). The report page
    // keys its browser-local "QA result seen" state on it (CAP-18).
    postQaCompletedAt: v.optional(v.number()),
    // Overall score from the post-assembly QA pass (one-shot modes carry the
    // score inside agentOutputs.qa instead).
    qaScore: v.optional(v.number()),
    // BNH-10 flywheel: which Brain exemplars fed this generation (provenance
    // for usefulness analytics; entryId FKs into the RAG component, sourceId
    // into brainSources). `section` says which consumer used it (analyzer/
    // 242/244/246); searchScore/rerankScore keep the raw signals separate
    // from the final blended score.
    brainProvenance: v.optional(v.array(brainProvenanceEntryValidator)),
    // The Haiku-extracted retrieval brief (JSON) behind the section queries —
    // kept for retrieval-quality evals.
    brainRetrievalBrief: v.optional(v.string()),
    // 2026-11-02 (proposed): public background from the web. The writer's
    // choice at start ("Look up public background", absent = on), and what
    // the step did: the queries sent (no names), the sources given to the
    // drafter, or why nothing was used. The block text itself is carried to
    // the drafter with the Brain blocks (`saveIterativeArtifacts`).
    webBackgroundRequested: v.optional(v.boolean()),
    webBackground: v.optional(draftWebBackgroundRecordValidator),
    // Story 1 (CAP-1/2/4): the generation's Brief (Storyline, Claim Exclusions,
    // Confidence Map, Glossary Terms). Optional; keyed to inputs via inputsHash
    // so identical inputs reuse the same Brief.
    briefId: v.optional(v.id("generationBriefs")),
    // DW-109/DW-120: what this generation's Brief stage attempt did (derived,
    // reused, no_evidence, or failed with a provider code and bounded raw
    // detail for ops). Written only by generations.recordBriefOutcome; never
    // backfilled. Absent means no outcome was recorded (a legacy row, or the
    // stage was never reached). Independent of briefId.
    briefOutcome: v.optional(briefOutcomeValidator),
    // 2026-09-26 widen (decision 65): the Brief preparation this Step-by-step
    // start attached to (`attached`: waiting on its running attempt through
    // a `briefPreparationWaiters` row), adopted (`adopted`: its entries were
    // published as this generation's Brief) or let go (`released`: it
    // failed, expired or no longer matched, so the run derived its own).
    // Absent on every generation that never met a preparation.
    briefPreparation: v.optional(
      v.object({
        preparationId: v.id("briefPreparations"),
        attemptId: v.string(),
        state: v.union(v.literal("attached"), v.literal("adopted"), v.literal("released")),
        at: v.number(),
      })
    ),
    // 2026-09-26 widen (decision 65): the Brief outcome a continuation after
    // a preparation recorded before the writer style was frozen, so the start
    // action opens the seed stage (or records the retryable failure) once the
    // style exists. Absent otherwise.
    seedBriefOutcome: v.optional(v.union(v.literal("ready"), v.literal("failed"))),
    // Story 2 (CAP-5, AD-24): ordered, ungated generation in single/compare.
    // The writer's stop request (stopOrderedGeneration), the section the
    // chain stopped after when fewer than all sections were drafted, and the
    // Build Order actually run. Compliance Notes live in their own table.
    stopRequestedAt: v.optional(v.number()),
    stoppedAfterSection: v.optional(sectionNumberValidator),
    productionOrder: v.optional(v.array(sectionNumberValidator)),
    // Redraft after Stop (owner decision 20, PRD FR-43): a signed-off seed
    // generation stays `completed`; this sub-state tracks drafting only its
    // "Not drafted" Sections into the same report. `attemptStartedAt` fences
    // every redraft write, so a stale action cannot touch a newer attempt.
    redraft: v.optional(
      v.object({
        status: v.union(
          v.literal("running"),
          v.literal("completed"),
          v.literal("failed")
        ),
        attemptStartedAt: v.number(),
        requestedBy: v.id("users"),
        sections: v.array(sectionNumberValidator),
        lastProgressAt: v.number(),
        completedAt: v.optional(v.number()),
        filledSections: v.optional(v.array(sectionNumberValidator)),
        error: v.optional(v.string()),
      })
    ),
    // 2026-09-25 (owner decision 32): the analysis and Brain retrieval a
    // Step-by-step generation prepares in the background while the writer
    // works the Seeds. Sign-off needs `ready`. `attempt` fences every write,
    // so a stale action cannot settle a newer attempt. Written only through
    // transitionDraftingInputs; absent on generations started before the
    // reorder, which froze both inputs before their seed stage opened.
    draftingInputs: v.optional(
      v.object({
        status: v.union(
          v.literal("preparing"),
          v.literal("ready"),
          v.literal("failed")
        ),
        attempt: v.number(),
        startedAt: v.number(),
        settledAt: v.optional(v.number()),
        // Why the attempt failed, as a normalized code only (never provider
        // or model text). Set on `failed` only.
        failureCode: v.optional(draftingInputsFailureCodeValidator),
        // Set once an attempt was cut off at the analyzer's output limit:
        // every later attempt asks for a shorter analysis.
        shorterAnalysis: v.optional(v.boolean()),
      })
    ),
    // Story 3 (CAP-8, AD-26): the Writer Profile this generation ran under —
    // saved profile, or a settings document supplied as Writer's Notes or an
    // attachment — and the save offer. Written only by
    // generations.recordWriterSettings; absent on legacy rows.
    writerSettings: v.optional(writerSettingsValidator),
    // DW-119: when the ordered chain last made progress (a section run
    // created, claimed or drafted). failStaleGenerations ages a running
    // single/compare generation from this stamp instead of startedAt, so a
    // slow but live chain is never reaped while a chain whose action died
    // stops stamping and is. Absent on iterative and legacy rows.
    lastProgressAt: v.optional(v.number()),
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
    error: v.optional(v.string()),
  })
    .index("by_projectId", ["projectId"])
    .index("by_retryOfGenerationId", ["retryOfGenerationId"])
    .index("by_projectId_and_status", ["projectId", "status"])
    .index("by_status_and_startedAt", ["status", "startedAt"])
    .index("by_startedAt", ["startedAt"])
    .index("by_postQaStatus", ["postQaStatus"]),

  // 2026-09-25: one row per progress narration line of a generation (the
  // live "thinking" log), in place of the unbounded array on the generation
  // row. `kind` is derived from the line's leading check or cross.
  generationProgress: defineTable({
    generationId: v.id("generations"),
    projectId: v.id("projects"),
    at: v.number(),
    message: v.string(),
    kind: v.union(v.literal("info"), v.literal("success"), v.literal("failure")),
  })
    .index("by_generationId_and_at", ["generationId", "at"])
    .index("by_projectId", ["projectId"]),

  // ─── Step-by-step idea seeds (AD-33/39) ───────────────────────────────────
  // All eleven tables are project-scoped. Core fields are required for new
  // rows; only fields marked optional in AD-33 are optional here.

  seedSubsections: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    roleId: seedRoleIdValidator,
    kind: seedSubsectionKindValidator,
    state: v.union(
      v.literal("untouched"),
      v.literal("generating"),
      v.literal("in_progress"),
      v.literal("approved"),
      v.literal("skipped"),
      v.literal("failed")
    ),
    currentContextRevision: v.string(),
    selectionRevision: v.string(),
    shownBatchId: v.optional(v.id("seedBatches")),
    pendingBatchId: v.optional(v.id("seedBatches")),
    priorState: v.optional(
      v.union(
        v.literal("untouched"),
        v.literal("generating"),
        v.literal("in_progress"),
        v.literal("approved"),
        v.literal("skipped"),
        v.literal("failed")
      )
    ),
    // Bounded causal evidence while a pending attempt temporarily hides approval.
    pendingApprovalReasons: v.optional(v.array(seedRoleIdValidator)),
    consecutiveFailures: v.number(),
    // 2026-09-28 (fourth) widen: the run of failed attempts in a row whose
    // answers broke the Seed contract (INVALID_OUTPUT), and why the last one
    // did when the writer can act on it. Absent when the last attempt
    // succeeded or failed another way; the step then says why after two.
    invalidOutputStreak: v.optional(
      v.object({
        failures: v.number(),
        // 2026-09-29 (first) widen: "experiment_links" when experiment
        // Seeds kept naming no picked uncertainty, or one outside the list.
        // 2026-09-30 (fourth) widen: "result_links" for Advancement to
        // science and goal improvements Seeds.
        detail: v.optional(
          v.union(
            v.literal("advancement_links"),
            v.literal("experiment_links"),
            v.literal("result_links")
          )
        ),
      })
    ),
    activeStaleEpisodeId: v.optional(v.id("seedStaleEpisodes")),
    approvedBy: v.optional(v.id("users")),
    approvedAt: v.optional(v.number()),
    approvedSelectionRevision: v.optional(v.string()),
    approvedContextRevision: v.optional(v.string()),
    approvedWithConfirmation: v.optional(v.boolean()),
    exclusionAcknowledgedAt: v.optional(v.number()),
  })
    .index("by_generationId", ["generationId"])
    .index("by_generationId_and_roleId", ["generationId", "roleId"])
    .index("by_projectId", ["projectId"]),

  seedBatches: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    roleId: seedRoleIdValidator,
    operation: v.union(
      v.literal("open"),
      v.literal("prefetch"),
      v.literal("retry"),
      v.literal("regenerate"),
      v.literal("feedback")
    ),
    dedupeKey: v.string(),
    commandId: v.string(),
    attemptId: v.string(),
    feedbackRequestId: v.optional(v.id("seedFeedbackRequests")),
    consumedContextRevision: v.string(),
    briefVersionId: v.id("generationBriefs"),
    settingsHash: v.string(),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("shown"),
      v.literal("superseded"),
      v.literal("failed")
    ),
    deliveredLateAt: v.optional(v.number()),
    queuedAt: v.number(),
    leaseExpiresAt: v.number(),
    startedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    model: v.string(),
    slot: v.string(),
    promptVersion: v.string(),
    roleOpen: v.optional(v.boolean()),
    // 2026-09-27 (third) widen: a writer's open found this prefetch still
    // running and now waits on it, so it never spends the quote repair.
    writerWaitingAt: v.optional(v.number()),
    // Owner decision 65: "server" marks the first Batch the server started
    // when the seed stage opened; absent means a person or a prefetch asked.
    startedBy: v.optional(v.literal("server")),
    requestsReserved: v.number(),
    requestsMade: v.optional(v.number()),
    settledAt: v.optional(v.number()),
    seedsDropped: v.optional(v.number()),
    error: v.optional(v.string()),
    // 2026-09-28 (fourth) widen: with error INVALID_OUTPUT, why the last
    // answer broke the Seed contract when the writer can act on it.
    // 2026-09-29 (first) widen: "experiment_links" for experiment links.
    // 2026-09-30 (fourth) widen: "result_links" for result links.
    errorDetail: v.optional(
      v.union(
        v.literal("advancement_links"),
        v.literal("experiment_links"),
        v.literal("result_links")
      )
    ),
    // 2026-09-29 (first, run 7) widen: each rejected answer of a failed
    // attempt as counts by rule and link reason, never model text.
    invalidAnswers: v.optional(v.array(seedAnswerCountsValidator)),
  })
    .index("by_generationId_and_roleId", ["generationId", "roleId"])
    .index("by_status_and_leaseExpiresAt", ["status", "leaseExpiresAt"])
    .index("by_generationId_and_dedupeKey", ["generationId", "dedupeKey"])
    .index("by_generationId_and_status", ["generationId", "status"])
    .index("by_generationId_and_roleId_and_commandId", ["generationId", "roleId", "commandId"])
    .index("by_projectId", ["projectId"]),

  seedBatchContext: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    batchId: v.id("seedBatches"),
    roleId: seedRoleIdValidator,
    kind: v.union(
      v.literal("selection"),
      v.literal("skip"),
      v.literal("feedback"),
      v.literal("ownFeedback"),
      v.literal("target")
    ),
    sourceRoleId: seedRoleIdValidator,
    seedId: v.optional(v.id("seeds")),
    // 2026-09-29 (first) widen: on an experimentation selection row, the
    // uncertainty selection the experiment tested. No backfill.
    uncertaintySeedId: v.optional(v.id("seeds")),
    feedbackRequestId: v.optional(v.id("seedFeedbackRequests")),
    bullets: v.optional(v.array(v.string())),
    text: v.optional(v.string()),
    order: v.number(),
    contributionHash: v.string(),
  })
    .index("by_batchId", ["batchId"])
    .index("by_projectId", ["projectId"]),

  seeds: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    batchId: v.id("seedBatches"),
    roleId: seedRoleIdValidator,
    order: v.number(),
    bullets: v.array(v.string()),
    tags: v.array(v.string()),
    support: seedSupportValidator,
    originalSupport: seedSupportValidator,
    revisionOfSeedId: v.optional(v.id("seeds")),
    feedbackRequestId: v.optional(v.id("seedFeedbackRequests")),
    uncertaintySeedId: v.optional(v.id("seeds")),
    experimentSeedIds: v.optional(v.array(v.id("seeds"))),
    // 2026-09-30 (fourth) widen: on an Advancement to science or goal
    // improvements Seed, the picked uncertainties whose result it states
    // (empty: a goal restatement). Absent on Seeds written before, and when
    // no uncertainty was picked. No backfill.
    answeredUncertaintySeedIds: v.optional(v.array(v.id("seeds"))),
  })
    .index("by_batchId", ["batchId"])
    .index("by_generationId_and_roleId", ["generationId", "roleId"])
    .index("by_projectId", ["projectId"]),

  seedProvenance: defineTable({
    seedId: v.id("seeds"),
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    sourceId: v.id("generationSources"),
    sourceContentHash: v.string(),
    startOffset: v.number(),
    endOffset: v.number(),
    exactExcerpt: v.string(),
    // Stamped at write time from a frozen transcript source: the excerpt's
    // 1-based line and, when the transcript names one, its speaker. Absent on
    // older rows and on citations of non-transcript sources.
    speaker: v.optional(v.string()),
    line: v.optional(v.number()),
    // 2026-09-24 widen: stamped from the cited transcript turn when a Seed
    // cites a verified fact.
    factKey: v.optional(v.string()),
    role: v.optional(transcriptSpeakerRoleValidator),
    startMs: v.optional(v.number()),
    // 2026-09-25 widen: the cited turn's speaker had no role when the Seed
    // was written, so the quote needs a speaker check (decisions 24, 25).
    needsSpeakerCheck: v.optional(v.boolean()),
    // 2026-09-27 (third) widen: the cited words share too few meaningful
    // words with the Seed, or repeat another Seed's excerpt, so the quote
    // needs a check. Absent on older rows.
    needsQuoteCheck: v.optional(v.boolean()),
  })
    .index("by_seedId", ["seedId"])
    .index("by_generationId_and_seedId", ["generationId", "seedId"])
    .index("by_projectId", ["projectId"]),

  seedSelections: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    seedId: v.id("seeds"),
    roleId: seedRoleIdValidator,
    selected: v.boolean(),
    editedBullets: v.optional(v.array(v.string())),
    editedBy: v.optional(v.id("users")),
    editedAt: v.optional(v.number()),
    selectedAt: v.number(),
    version: v.number(),
    orderKey: v.optional(v.string()),
    // 2026-09-30 (fourth, review re-check) widen: the writer kept this
    // Advancement to science or goal improvements pick although its words
    // state a dropped uncertainty's result (these figures), at approval.
    // Evidence only; no hash or revision reads it.
    droppedResultAcknowledgement: v.optional(
      v.object({
        acknowledgedAt: v.number(),
        acknowledgedBy: v.id("users"),
        figures: v.array(v.string()),
        uncertaintySeedIds: v.array(v.id("seeds")),
      })
    ),
  })
    .index("by_generationId_and_roleId", ["generationId", "roleId"])
    .index("by_generationId_and_roleId_and_selected_and_orderKey", ["generationId", "roleId", "selected", "orderKey"])
    .index("by_generationId_and_selected_and_roleId", [
      "generationId",
      "selected",
      "roleId",
    ])
    .index("by_seedId", ["seedId"])
    .index("by_projectId", ["projectId"]),

  seedFeedbackRequests: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    roleId: seedRoleIdValidator,
    targetSeedId: v.id("seeds"),
    targetWording: v.array(v.string()),
    instruction: v.string(),
    status: v.union(
      v.literal("active"),
      v.literal("suspendedBySkip"),
      v.literal("withdrawn")
    ),
    withdrawnAt: v.optional(v.number()),
    commandId: v.optional(v.string()),
    firstApproveExposure: v.optional(v.object({
      approveEventId: v.id("seedDecisionEvents"),
      outcome: v.union(v.literal("selected"), v.literal("not_selected"), v.literal("response_not_available")),
    })),
    eligibleScore: v.optional(v.object({
      approveEventId: v.id("seedDecisionEvents"), selected: v.boolean(),
    })),
    batchId: v.optional(v.id("seedBatches")),
  })
    .index("by_generationId_and_roleId", ["generationId", "roleId"])
    .index("by_generationId_and_status_and_roleId", [
      "generationId",
      "status",
      "roleId",
    ])
    .index("by_generationId_and_roleId_and_commandId", ["generationId", "roleId", "commandId"])
    .index("by_targetSeedId", ["targetSeedId"])
    .index("by_projectId", ["projectId"]),

  seedStaleEpisodes: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    roleId: seedRoleIdValidator,
    openedAt: v.number(),
    reasons: v.array(seedRoleIdValidator),
    disposedAt: v.optional(v.number()),
    disposition: v.optional(v.union(v.literal("resolved"), v.literal("bypassed"))),
    freshAttemptCompleted: v.optional(v.boolean()),
    freshSeedsInSnapshot: v.optional(v.boolean()),
    olderSelectionsConfirmed: v.optional(v.boolean()),
  })
    .index("by_generationId_and_roleId", ["generationId", "roleId"])
    .index("by_projectId", ["projectId"]),

  summaryVersions: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    version: v.number(),
    originGenerationId: v.id("generations"),
    briefVersionId: v.id("generationBriefs"),
    // Content metadata is frozen with the signed plan. Recoveries reuse this
    // row instead of reading mutable project prose at finalization time.
    reportTitle: v.optional(v.string()),
    settingsHash: v.string(),
    skippedRoleIds: v.array(seedRoleIdValidator),
    // 2026-09-30 (first): the uncertainties the writer ticked, then
    // unticked, frozen at sign-off (convex/lib/droppedUncertainties.ts), in
    // Shown Set order, at most 16. The first three are left out of every Line
    // and checked there, each with the wording of the experiments and
    // advancements that recorded it; the rest carry `notChecked` and are named
    // in the Compliance Note as not checked. Absent on rows signed off before,
    // and when the writer dropped none: nothing is left out. Recoveries reuse
    // this row.
    droppedUncertainties: v.optional(v.array(v.object({
      seedId: v.id("seeds"),
      wording: v.array(v.string()),
      experiments: v.array(v.object({ seedId: v.id("seeds"), wording: v.array(v.string()) })),
      advancements: v.array(v.object({ seedId: v.id("seeds"), wording: v.array(v.string()) })),
      notChecked: v.optional(v.boolean()),
    }))),
    readiness: v.boolean(),
    signedOffBy: v.id("users"),
    signedOffAt: v.number(),
  })
    .index("by_generationId", ["generationId"])
    .index("by_projectId", ["projectId"]),

  summaryItems: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    summaryVersionId: v.id("summaryVersions"),
    roleId: seedRoleIdValidator,
    kind: seedSubsectionKindValidator,
    order: v.number(),
    seedId: v.id("seeds"),
    bullets: v.array(v.string()),
    support: seedSupportValidator,
    tags: v.array(v.string()),
    uncertaintySeedId: v.optional(v.id("seeds")),
    experimentSeedIds: v.optional(v.array(v.id("seeds"))),
    // 2026-09-30 (fourth) widen: the uncertainties an Advancement to science
    // or goal improvements item answers, each named by the picked revision
    // (or original) the plan holds. Absent when its Seed records none.
    // Evidence only (review P3-2): drafting and the Self-check do not read it.
    answeredUncertaintySeedIds: v.optional(v.array(v.id("seeds"))),
    // The writer explicitly acknowledged a frozen Brief Claim Exclusion for
    // this role before sign-off. Drafting still follows the signed plan; the
    // conflict is retained as unrepaired compliance evidence.
    confirmedExclusion: v.optional(v.boolean()),
    // The writer changed this Seed's wording (the selection carried
    // `editedBullets` at sign-off), even when the text matches the generated
    // wording. Absent on rows frozen before 2026-09-24; the reader falls back
    // to comparing wording for those.
    edited: v.optional(v.boolean()),
  })
    .index("by_summaryVersionId_and_order", ["summaryVersionId", "order"])
    .index("by_generationId", ["generationId"])
    .index("by_projectId", ["projectId"]),

  seedDecisionEvents: defineTable(
    v.union(
      v.object({
        projectId: v.id("projects"),
        generationId: v.id("generations"),
        kind: seedGenerationEventKindValidator,
        at: v.number(),
        actorUserId: v.id("users"),
        ...seedDecisionEventOptionalFields,
      }),
      v.object({
        projectId: v.id("projects"),
        generationId: v.id("generations"),
        kind: seedGenerationEventKindValidator,
        at: v.number(),
        actorSystem: v.literal(true),
        ...seedDecisionEventOptionalFields,
      }),
      v.object({
        projectId: v.id("projects"),
        generationId: v.id("generations"),
        kind: seedRoleEventKindValidator,
        roleId: seedRoleIdValidator,
        at: v.number(),
        actorUserId: v.id("users"),
        ...seedDecisionEventOptionalFields,
      }),
      v.object({
        projectId: v.id("projects"),
        generationId: v.id("generations"),
        kind: seedRoleEventKindValidator,
        roleId: seedRoleIdValidator,
        at: v.number(),
        actorSystem: v.literal(true),
        ...seedDecisionEventOptionalFields,
      })
    )
  )
    .index("by_generationId_and_at", ["generationId", "at"])
    .index("by_at", ["at"])
    // 2026-10-27 (Phase E, E2b review): who asked for a Seed's Feedback.
    .index("by_feedbackRequestId", ["feedbackRequestId"])
    .index("by_generationId_and_roleId_and_kind_and_at", ["generationId", "roleId", "kind", "at"])
    .index("by_batchId_and_actorUserId_and_kind", ["batchId", "actorUserId", "kind"])
    .index("by_projectId", ["projectId"]),

  // ─── BNH-15: model A/B testing ─────────────────────────────────────────────

  // One candidate report per model for a given generation; the writer picks one.
  reportCandidates: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    model: v.string(),
    label: v.string(),
    content: v.string(),
    agentOutputs: v.string(),
    provenanceId: v.optional(v.id("reportProvenance")),
    createdAt: v.number(),
  })
    .index("by_generationId", ["generationId"])
    .index("by_projectId", ["projectId"])
    .index("by_generationId_and_model", ["generationId", "model"])
    .index("by_provenanceId", ["provenanceId"]),

  // BNH-48: writer's 1–10 score per candidate option. Candidate rows are
  // deleted once a draft is chosen, so model/label/position/AI-score are
  // copied here — the row must stand alone for the post-selection comparison
  // view and model A/B analytics.
  candidateScores: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    candidateId: v.id("reportCandidates"),
    optionPosition: v.number(), // 1-based blind position the writer saw
    model: v.string(),
    label: v.string(),
    qaScore: v.optional(v.number()), // AI QA score at scoring time, for gap analytics
    userId: v.string(),
    score: v.number(), // writer's 1–10
    comment: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_generationId", ["generationId"])
    .index("by_projectId", ["projectId"])
    .index("by_user_and_candidateId", ["userId", "candidateId"])
    .index("by_model_and_updatedAt", ["model", "updatedAt"]),

  // Logged model choices, for aggregate preference stats + recommendation.
  modelSelections: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    userId: v.string(),
    candidateId: v.optional(v.id("reportCandidates")),
    model: v.string(),
    label: v.string(),
    createdAt: v.number(),
  })
    .index("by_userId", ["userId"])
    .index("by_projectId", ["projectId"])
    .index("by_projectId_and_generationId", ["projectId", "generationId"]),

  // ─── AI Chat (document-scoped assistant) ───────────────────────────────────

  chatThreads: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    title: v.string(),
    createdAt: v.number(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_reportId", ["reportId"]),

  // ─── Agent-based chat (BNH-10 P2 — @convex-dev/agent parallel-run) ─────────
  // The agent component owns its own thread/message/stream tables; these map a
  // report to its component thread and hold the app-side state the component
  // can't: proposed report edits and their applied/rejected lifecycle.
  agentChatThreads: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    agentThreadId: v.string(), // component thread id
    title: v.string(),
    createdAt: v.number(),
    // Phase B (2026-10-20), widen only: who started the conversation, set
    // when the row is created. Older rows fall back to the first turn's sender.
    createdBy: v.optional(v.id("users")),
    // Chat parity Phase B (W3): the conversation's web search setting.
    // Absent means on; `chatV2.setThreadWebSearch` and a send's `allowWeb`
    // write it.
    webSearch: v.optional(v.boolean()),
    // Chat parity Phase C (W2), widen only: the newest turn of the path the
    // conversation shows and the model reads (one shared path per
    // conversation). Absent means the newest turn (convex/lib/chatPath.ts).
    activeTipPromptMessageId: v.optional(v.string()),
    // Chat parity Phase C (W3), widen only. When the conversation last had a
    // message (a send or an automatic link); the menu sorts by it, falling
    // back to `createdAt`. Archiving is reversible: an archived conversation
    // leaves the menu, stays readable, and a send restores it.
    lastActivityAt: v.optional(v.number()),
    archivedAt: v.optional(v.number()),
    archivedBy: v.optional(v.id("users")),
    // Phase C (W3, review R2 P2-1), widen only. An admin's permanent delete
    // marks the row first: from then on every read and send treats the
    // conversation as gone, while `chatV2.purgeThread` deletes its rows in
    // pages and the row last. `purgeHeartbeatAt` is when a purge run last
    // finished; a stalled purge is resumed from it.
    deletingAt: v.optional(v.number()),
    deletingBy: v.optional(v.id("users")),
    purgeHeartbeatAt: v.optional(v.number()),
  })
    .index("by_reportId", ["reportId"])
    .index("by_agentThreadId", ["agentThreadId"])
    .index("by_projectId", ["projectId"])
    // Phase C (W3): open conversations (`archivedAt` absent) and archived
    // ones, newest first, without reading the other kind.
    .index("by_reportId_and_archivedAt", ["reportId", "archivedAt"])
    // Review R2 P2-1: conversations being deleted, for the stalled-purge sweep.
    .index("by_deletingAt", ["deletingAt"]),

  // The agent UIMessage cannot durably express turn start/end, so app-owned
  // timing keeps queued and terminal states stable across reloads and races.
  chatTurns: defineTable({
    userId: v.optional(v.id("users")),
    agentThreadId: v.string(),
    promptMessageId: v.string(),
    order: v.number(),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("completed"),
      v.literal("failed"),
      v.literal("aborted"),
    ),
    startedAt: v.optional(v.number()),
    endedAt: v.optional(v.number()),
    stepCount: v.number(),
    // The report text the writer highlighted for this prompt, as editor
    // positions. Proposals from the turn that target it are judged by where
    // it sits: a Section heading or the title is never edited.
    highlight: v.optional(v.object({ text: v.string(), from: v.number(), to: v.number() })),
    // Phase A of report chat parity (2026-10-19), widen only. What the reply
    // is doing now, written by the chat action on each phase change while the
    // turn runs (convex/lib/chatTurnState.ts). Absent on older rows.
    progress: v.optional(chatTurnProgressValidator),
    // The structured Continue offer the turn ended with, if any.
    continuation: v.optional(chatTurnContinuationValidator),
    // The oldest message `order` the model read for this turn. Absent means
    // it read the whole thread.
    historyStartOrder: v.optional(v.number()),
    // 2026-10-26 (Phase E, E2b): the published style lesson set its system
    // text carried. Absent when none was published.
    learningDigestId: v.optional(v.id("learningDigests")),
    // Server only, never sent to the browser: when the turn's searchBrain
    // tool first ran a search. Reasoning summaries of such a turn are not
    // shown (convex/lib/chatPublicOutput.ts).
    brainSearchedAt: v.optional(v.number()),
    // Phase B (2026-10-20), widen only. A turn the server started to carry
    // on a job on its own (chatV2.continueChain).
    origin: v.optional(chatTurnOriginValidator),
    // Why a finished turn with a `continuation` did not continue on its own.
    autoContinueSkipped: v.optional(chatAutoContinueSkipValidator),
    // Stop was pressed just after this turn finished: its chain ends here.
    chainStoppedAt: v.optional(v.number()),
    // Phase C (W3, round 2 N5), widen only: when the chat action really
    // reached its end (finishTurn), stopped turns included. A stopped turn's
    // `endedAt` is the Stop; its action may run on for a while.
    actionEndedAt: v.optional(v.number()),
    // Chat parity Phase C (W2), widen only: alternatives (convex/lib/chatPath.ts).
    // The turn this one follows. Absent means the turn with the next lower
    // order, or, for an alternative, its group's first turn's parent.
    parentPromptMessageId: v.optional(v.string()),
    // The group's first turn (its promptMessageId), set on every later
    // alternative; Edit and Regenerate make one.
    alternativeOf: v.optional(v.string()),
    alternativeKind: v.optional(v.union(v.literal("edit"), v.literal("regenerate"))),
    // The card a refining send named; the server rebuilds its block from it.
    refineProposalId: v.optional(v.id("chatProposals")),
    // The writer's own text length at the start of the stored prompt.
    writerTextLength: v.optional(v.number()),
    // Phase C (2026-10-20), W1, widen only. The project files the writer
    // pinned to this message (at most 5, same project, not archived when
    // sent). The reply reads them in full; their content is never stored.
    pinnedDocumentIds: v.optional(v.array(v.id("projectDocuments"))),
  })
    .index("by_agentThreadId_and_promptMessageId", [
      "agentThreadId",
      "promptMessageId",
    ])
    .index("by_agentThreadId_and_order", ["agentThreadId", "order"])
    // 2026-10-01 (first): the proposal backfill reads the few turns that
    // started shortly before a proposal, however long the thread is.
    .index("by_agentThreadId_and_startedAt", ["agentThreadId", "startedAt"])
    // One turn at a time per thread (security wave 1, a4 #17).
    .index("by_agentThreadId_and_status", ["agentThreadId", "status"])
    // Phase C (W2): the alternatives of one group.
    .index("by_agentThreadId_and_alternativeOf", ["agentThreadId", "alternativeOf"])
    .index("by_userId_and_status", ["userId", "status"])
    // Stale-turn reaper: sweep queued/running rows regardless of thread.
    .index("by_status", ["status"]),

  // One vote per viewer and durable completed answer. Phase C (W3): the voter
  // may change it; a thumbs down may carry a reason.
  chatAnswerFeedback: defineTable({
    turnId: v.id("chatTurns"),
    userId: v.id("users"),
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    agentThreadId: v.string(),
    promptMessageId: v.string(),
    answerMessageId: v.string(),
    promptText: v.string(),
    answerText: v.string(),
    learningSnapshot: v.optional(v.object({
      // Phase C (W3): version 2 may carry the de-identified reason.
      version: v.union(v.literal(1), v.literal(2)),
      promptText: v.string(),
      answerText: v.string(),
      reasonCode: v.optional(chatFeedbackReasonValidator),
      reasonText: v.optional(v.string()),
    })),
    vote: v.union(v.literal(1), v.literal(-1)),
    createdAt: v.number(),
    // Phase C (W3), widen only. When the vote or its reason last changed,
    // and how many times; the learning digest reads a change as a new signal.
    updatedAt: v.optional(v.number()),
    changeCount: v.optional(v.number()),
    // Thumbs down only; cleared when the vote flips to thumbs up.
    reasonCode: v.optional(chatFeedbackReasonValidator),
    reasonText: v.optional(v.string()), // at most 500 characters
  })
    .index("by_turnId_and_userId", ["turnId", "userId"])
    .index("by_projectId", ["projectId"])
    // Phase C (W3): deleting a conversation, and changed votes for the digest.
    .index("by_agentThreadId", ["agentThreadId"])
    .index("by_updatedAt", ["updatedAt"]),

  // One row per tool call the assistant makes (proposeEdit / proposeReplacements
  // / highlightPassages). Same lifecycle semantics as chatMessages.proposedEdit.
  chatProposals: defineTable({
    agentThreadId: v.string(),
    // Stable association with the assistant tool part. `messageId` is retained
    // for legacy rows created before tool-call grouping was available.
    toolCallId: v.optional(v.string()),
    promptMessageId: v.optional(v.string()),
    messageId: v.optional(v.string()),
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    kind: v.union(
      v.literal("edit"), // single passage: targetText → newText
      v.literal("replacements"), // multi-instance find/replace list
      v.literal("references") // locate/highlight only — no state machine
    ),
    targetText: v.optional(v.string()),
    newText: v.optional(v.string()),
    replacements: v.optional(
      v.array(v.object({ find: v.string(), replaceWith: v.string() }))
    ),
    references: v.optional(v.array(v.string())),
    // Set when the proposal came from Contextual Research. This survives the
    // proposal lifecycle and links an accepted edit back to its evidence.
    researchSessionId: v.optional(v.id("researchSessions")),
    // Producer-declared safety property: this proposal targets exactly one
    // occurrence, so apply must refuse when the passage is no longer unique.
    // Any single-target producer (research today, QA/review agents later)
    // sets this instead of applyProposal special-casing its origin.
    requireUniqueTarget: v.optional(v.boolean()),
    // A coordinated revision: every passage must still match exactly once.
    requireUniqueTargets: v.optional(v.boolean()),
    // Owner 2026-10-28: the Line this card edits. Every edit card covers one
    // Line; a change across Lines is saved as one card per Line, and a
    // report-wide find/replace card applies inside its own Line only. Absent
    // on older rows, highlights and record-only revisions.
    section: v.optional(sectionNumberValidator),
    // Owner 2026-10-28: up to two more versions of the same edit, shown as
    // Option 2 and Option 3. The card's own fields are Option 1, the one the
    // AI recommends. Each version is a passage set: every target matches
    // exactly once, inside this card's Line.
    alternatives: v.optional(
      v.array(
        v.object({
          replacements: v.array(v.object({ find: v.string(), replaceWith: v.string() })),
        })
      )
    ),
    // Which version the writer applied: 0 is Option 1. Cleared by Undo.
    appliedOption: v.optional(v.number()),
    // Writer-authored wording revisions made directly in the proposal card.
    // The canonical target never changes; these fields make the learning event
    // auditable without conflating it with model-generated candidates.
    wordingEditedBy: v.optional(v.id("users")),
    wordingEditedAt: v.optional(v.number()),
    wordingEditCount: v.optional(v.number()),
    state: v.union(
      v.literal("pending"),
      v.literal("applied"),
      v.literal("rejected"),
      v.literal("stale")
    ),
    createdAt: v.number(),
    // Deprecated, kept by widen-only discipline. Phase B first kept the Undo
    // record here, on the card row; it now lives in
    // `chatProposalAppliedChanges` (the pointer below), so card readers never
    // load the hunks. Nothing writes this field. `chatV2.undoProposal` still
    // reads it when a row has it, and `listProposals` never sends it to the
    // browser.
    appliedChange: v.optional(
      v.object({
        revisionNumber: v.number(),
        appliedAt: v.number(),
        appliedBy: v.id("users"),
        hunks: v.array(v.object({ before: v.string(), after: v.string() })),
      })
    ),
    // The card's Undo record: set by an apply that kept one, cleared by Undo.
    // Readers learn whether a card can be undone from this pointer alone and
    // never read the record.
    appliedChangeId: v.optional(v.id("chatProposalAppliedChanges")),
    undoneAt: v.optional(v.number()),
    undoneBy: v.optional(v.id("users")),
    // 2026-11-02 (client meeting, rule overrides; shared/ruleOverride.ts):
    // the house rules, template rules or CRA limits this card goes against,
    // named by the Assistant because the writer explicitly asked for the
    // change. Only a holder of `report.overrideRules` applies such a card, and
    // only after confirming these names. Absent on every other card.
    rulesBroken: v.optional(
      v.array(
        v.object({
          kind: v.union(v.literal("house_rule"), v.literal("template"), v.literal("cra_limit"), v.literal("banned_words")),
          name: v.string(),
          reason: v.string(),
        })
      )
    ),
    // One entry per confirmed apply of a rule-breaking card: who, when and
    // which rules. Appended, never rewritten, so an Undo and a second apply
    // keep the first record for audit.
    ruleOverrides: v.optional(
      v.array(
        v.object({
          userId: v.id("users"),
          at: v.number(),
          rules: v.array(v.string()),
        })
      )
    ),
  })
    .index("by_agentThreadId", ["agentThreadId"])
    // Exact per-turn proposal reads for chatV2.listProposals, which joins
    // proposals to the chatTurns window through promptMessageId. Rows without
    // that anchor are read here too (promptMessageId missing) and shown only
    // when a window turn's run time holds them (2026-10-01, first).
    .index("by_agentThreadId_and_promptMessageId", [
      "agentThreadId",
      "promptMessageId",
    ])
    .index("by_agentThreadId_and_toolCallId", ["agentThreadId", "toolCallId"])
    .index("by_projectId", ["projectId"])
    // 2026-10-01 (first): chatV2.backfillProposalPromptMessageIds pages
    // through the rows saved without a prompt (promptMessageId missing).
    .index("by_promptMessageId", ["promptMessageId"]),

  // Story 5 (CAP-13, AD-28): the Completion Report. One child row per item of a
  // Coordinated Revision, written ONLY by internal.chatV2.saveProposal in the
  // same transaction as its `chatProposals` parent, and never mutated after.
  // Carries projectId directly (AD-19).
  //
  // The first block is the AD-28 row shape verbatim. `section`,
  // `paragraphNumber`, `kind` and `rule` are the CAP-12 paragraph anchor, added
  // as optional fields (AD-10 widen), never a rename of an AD-28 field. The
  // shape is authored once in `convex/lib/completionReport.ts`
  // (`completionReportItemValidator`), which `saveProposal` validates against;
  // it is spelled out here rather than imported so the schema module stays free
  // of the tool's zod dependency.
  chatProposalItems: defineTable({
    proposalId: v.id("chatProposals"),
    projectId: v.id("projects"),
    // The id the Deviation Inventory (or the Reference PD comparison) produced,
    // preserved verbatim so the writer's list and the rows use one numbering.
    itemId: v.string(),
    status: v.union(
      v.literal("resolved"),
      v.literal("blocked"),
      v.literal("conflicting")
    ),
    reason: v.string(),
    // `blocked` carries both; `conflicting` carries the locked rule and an
    // alternative. The tool schema refuses a status without its evidence.
    missingFact: v.optional(v.string()),
    missingFactSource: v.optional(v.string()),
    lockedRule: v.optional(v.string()),
    alternative: v.optional(v.string()),
    section: v.optional(sectionNumberValidator),
    // 1-BASED paragraph within the section: the number the writer sees and the
    // number the checklist line echoes. Named `paragraphNumber`, not
    // `paragraphIndex`, precisely so it can never be joined against the 0-based
    // `complianceNotes.paragraphIndex` by name; the inventory converts once,
    // where the notes are read.
    paragraphNumber: v.optional(v.number()),
    kind: v.optional(
      v.union(v.literal("rule"), v.literal("content"), v.literal("reference"))
    ),
    rule: v.optional(v.string()),
    // 2026-10-19 widen (chat parity Phase A, round 3): a content or reference
    // item's fingerprint (kind, Line, paragraph and its normalized
    // instruction), written once at insert. Absent on rule items, on cards
    // saved without a list call in their turn, and on older rows.
    fingerprint: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_proposalId", ["proposalId"])
    // Enumerating a project's items without a table scan: the AD-19 cascade
    // when it lands, and any later reader of the Completion Report.
    .index("by_projectId", ["projectId"]),

  // What an apply changed, so a human can undo it (`chatV2.undoProposal`):
  // runs of top-level Tiptap blocks as JSON strings, before and after the
  // apply, up to 600 KB. One row per applied card that kept a record, pointed
  // to by `chatProposals.appliedChangeId`. It sits apart from the card so the
  // card lists never read it: only Undo, conversation delete and project
  // erasure do. Undo deletes it; applying the card again writes a new one.
  // Never sent to the browser.
  chatProposalAppliedChanges: defineTable({
    proposalId: v.id("chatProposals"),
    projectId: v.id("projects"),
    revisionNumber: v.number(),
    appliedAt: v.number(),
    appliedBy: v.id("users"),
    hunks: v.array(v.object({ before: v.string(), after: v.string() })),
  })
    .index("by_proposalId", ["proposalId"])
    .index("by_projectId", ["projectId"]),

  // Chat parity Phase B (W3): one row per web search the report chat actually
  // sent (a search refused for names, turned off or over its limit writes
  // nothing). Holds the query as sent, after names were removed, and the
  // numbered sources the reply may cite. The answer text is never stored.
  chatWebSearches: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    agentThreadId: v.string(),
    promptMessageId: v.string(),
    // The tool call that ran it, so the trace can name its query.
    toolCallId: v.optional(v.string()),
    query: v.string(),
    status: v.union(v.literal("ok"), v.literal("failed")),
    sources: v.array(
      v.object({ n: v.number(), url: v.string(), title: v.string(), domain: v.string() })
    ),
    createdAt: v.number(),
  })
    .index("by_agentThreadId_and_promptMessageId", ["agentThreadId", "promptMessageId"])
    // Review R2 P3-3: a conversation's newest searches first (creation time).
    .index("by_agentThreadId", ["agentThreadId"])
    .index("by_projectId", ["projectId"]),

  // 2026-11-02 (proposed): public background for drafting, cached per
  // project and source fingerprint so a rerun on the same sources does not
  // search again. Only searches that returned something are cached. Holds
  // the queries as sent (no names, see convex/ai/draftWebBackground.ts), the
  // public answers and their sources. Erased with the project.
  draftWebBackgrounds: defineTable({
    projectId: v.id("projects"),
    fingerprint: v.string(),
    version: v.string(),
    results: v.array(draftWebResultValidator),
    droppedQueries: v.number(),
    createdAt: v.number(),
  }).index("by_projectId_and_fingerprint", ["projectId", "fingerprint"]),

  chatMessages: defineTable({
    threadId: v.id("chatThreads"),
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    role: v.union(v.literal("writer"), v.literal("assistant")),
    content: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("complete"),
      v.literal("error")
    ),
    // Optional excerpt the writer pasted in from the editor (highlight → chat).
    highlight: v.optional(
      v.object({
        text: v.string(),
        from: v.number(),
        to: v.number(),
      })
    ),
    // Documents referenced by this message (uploaded via the paperclip).
    attachmentIds: v.optional(v.array(v.id("projectDocuments"))),
    // BNH-25: passages the assistant located for a "find/show/highlight" request
    // (no edit) — drives scroll-and-highlight in the document panel.
    references: v.optional(v.array(v.string())),
    // A proposed edit the assistant wants to make to the report. Either a single
    // passage replacement (targetText → newText) or, for multi-instance edits
    // like pronoun normalization, a list of find/replace pairs applied to every
    // occurrence (BNH-27).
    proposedEdit: v.optional(
      v.object({
        targetText: v.optional(v.string()),
        targetFrom: v.optional(v.number()),
        targetTo: v.optional(v.number()),
        newText: v.optional(v.string()),
        replacements: v.optional(
          v.array(v.object({ find: v.string(), replaceWith: v.string() }))
        ),
        summaryBefore: v.optional(v.string()),
        summaryAfter: v.optional(v.string()),
        state: v.union(
          v.literal("pending"),
          v.literal("applied"),
          v.literal("rejected")
        ),
      })
    ),
    createdAt: v.number(),
  })
    .index("by_threadId", ["threadId"])
    .index("by_projectId", ["projectId"]),

  // Documents uploaded as context (chat paperclip now; Phase-2 documentation
  // input later). Text is extracted client-side before upload.
  projectDocuments: defineTable({
    projectId: v.id("projects"),
    reportId: v.optional(v.id("reports")),
    fileName: v.string(),
    fileType: v.union(
      v.literal("txt"),
      v.literal("md"),
      v.literal("pdf"),
      v.literal("docx"),
      v.literal("msg"),
      v.literal("eml"),
      v.literal("xlsx"),
      v.literal("image"),
      v.literal("other")
    ),
    // 2026-10-22 (fourth), step 3: optional. New rows keep their text in
    // `projectDocumentTexts`; older rows keep it here until the backfill moves
    // it. Read it only through convex/lib/documentText.ts.
    content: v.optional(v.string()),
    // 2026-09-27 (fourth) widen: words in `content`, stored at upload for the
    // start dialog; older rows are counted when listed.
    wordCount: v.optional(v.number()),
    // 2026-10-22 (fourth) widen: facts about the text, set when it moves to
    // `projectDocumentTexts`, so lists and checks never read it. Read them
    // through convex/lib/documentText.ts, which falls back to `content` for a
    // row whose text has not moved (`textMovedAt` absent).
    textLength: v.optional(v.number()),
    /** Whether the text holds anything other than whitespace. */
    hasText: v.optional(v.boolean()),
    /** sha256 hex of the exact stored text (UTF-8). */
    textHash: v.optional(v.string()),
    /** The opening characters of the text, leading whitespace removed. */
    textPreview: v.optional(v.string()),
    textMovedAt: v.optional(v.number()),
    // 2026-10-26 widen (Phase B2): the server's reading of the stored
    // original (convex/documentReading.ts): the reader version of the latest
    // attempt, when it started, and when it finished (kept or not). Started
    // without finishing: the reading was stopped, and this version does not
    // try it again. Absent: never read on the server.
    serverReader: v.optional(v.string()),
    serverReadStartedAt: v.optional(v.number()),
    serverReadAt: v.optional(v.number()),
    // 2026-10-26 widen (B1, live check): the server reader that wrote the
    // file's current text. Absent when the browser read it, or when a server
    // reading wrote it before this field existed. `serverReader` names the
    // latest attempt, which may have kept the text it found.
    textReader: v.optional(v.string()),
    // 2026-10-26 widen (owner): "markdown" when the text is Word Markdown
    // (shared/wordMarkdown.ts). Drafts freeze it without its bold and italic
    // marks (quotableWordText), so quotes are checked as before. Absent:
    // plain text, as every file read before.
    textFormat: v.optional(v.literal("markdown")),
    // 2026-10-26 widen (Phase B4): search pieces (documentSearchPieces).
    // Every text write marks the file due, to be tried from
    // searchPiecesNextAt on; the sweep claims it by moving that time on,
    // cuts its pieces and records the text and splitter they were cut
    // with. Absent: never indexed.
    searchPiecesDue: v.optional(v.literal(true)),
    searchPiecesNextAt: v.optional(v.number()),
    /** Failed tries of the current text; after four the file leaves the queue. */
    searchPiecesAttempts: v.optional(v.number()),
    searchPiecesTextHash: v.optional(v.string()),
    searchPiecesVersion: v.optional(v.number()),
    // 2026-10-26 widen (Phase B4): labels from the file_labels model role
    // (convex/fileLabels.ts): what the file is, for the file list drafting
    // and chat read. Never evidence: no draft or quote may cite them. They
    // describe the text, name and prompt version recorded with them.
    labels: v.optional(
      v.object({
        documentType: v.string(),
        /** The year the fiscal year the file is about ends in; null when it does not say. */
        fiscalYear: v.union(v.number(), v.null()),
        title: v.string(),
        summary: v.string(),
        model: v.string(),
        promptVersion: v.string(),
        textHash: v.string(),
        fileName: v.string(),
        labeledAt: v.number(),
      })
    ),
    // Due to be labelled, from labelsNextAt on (a claim or a retry moves it on).
    labelsDue: v.optional(v.literal(true)),
    labelsNextAt: v.optional(v.number()),
    labelsAttempts: v.optional(v.number()),
    /** Why the last label call failed (a provider error code or a schema failure), never file text. */
    labelsLastError: v.optional(v.string()),
    // Original file bytes in Convex storage (for preview/download).
    storageId: v.optional(v.id("_storage")),
    mimeType: v.optional(v.string()),
    // Phase C of report chat parity (2026-10-20), widen only: a PDF's page
    // count, worked out on the server the first time the chat views it.
    pageCount: v.optional(v.number()),
    // The original the count was taken from. The count is trusted only while
    // it matches `storageId`: a row whose original is repointed (a project
    // copy, a later original) is counted again. A plain string on purpose: it
    // only names the counted file and never holds it (the storage sweep
    // treats `v.id("_storage")` fields as holders).
    pageCountStorageId: v.optional(v.string()),
    // BNH-24: archived files stay visible to reviewers but are excluded from
    // AI context (generation + chat).
    archived: v.optional(v.boolean()),
    // PSOS-04: per-file processing outcome, derived server-side in
    // uploadDocument from observable extraction facts (shared/documentStatus.ts).
    // Optional during widen → backfill; narrowing is a separate work item.
    processingStatus: v.optional(
      v.union(
        v.literal("ready"),
        v.literal("ready_truncated"),
        v.literal("reference_only"),
        v.literal("could_not_read"),
        v.literal("skipped_unsupported")
      )
    ),
    // Machine reason code ONLY — never free text, so no provider or internal
    // error string can reach a user through this field. Deliberately NOT the
    // financialUploads.processingError shape.
    processingDetail: v.optional(
      v.union(
        v.literal("text_extracted"),
        v.literal("text_truncated"),
        v.literal("image_reference"),
        v.literal("no_text_extracted"),
        v.literal("parse_failed"),
        v.literal("unsupported_extension"),
        v.literal("pasted_text")
      )
    ),
    // Contextual-input category (BNH-9) used for SR&ED weighting at generation.
    category: v.optional(
      v.union(
        v.literal("previous_pd"),
        v.literal("scoping_notes"),
        v.literal("writer_notes"),
        v.literal("background"),
        v.literal("other")
      )
    ),
    source: v.string(),
    uploadedBy: v.string(),
    // CAP-3: the internal role of the user who uploaded this document, frozen
    // at write time. `uploadedBy` is a free-form string (a user id on one path,
    // a display label on three others) so it is NOT a usable join key to
    // `users`; the role has to be a stored fact. ABSENT MEANS CLIENT TRUST:
    // every row predating this field, and any row whose writer is unknown, is
    // presented to the analyzer as ordinary client evidence. Never backfilled.
    // On a duplicated project this describes the ORIGIN row's uploader and is
    // carried forward verbatim, while `uploadedBy` names whoever duplicated;
    // the two fields may describe different people by design.
    uploaderRole: v.optional(
      v.union(v.literal("writer"), v.literal("manager"), v.literal("admin"))
    ),
    // 2026-10-27 widen (F2, project copies file by file): a copied file's
    // row is made first with the facts about its text (length, fingerprint,
    // preview) and no text; its copy job (`textCopyJobId`) then copies the
    // text whole. "pending" until then; "failed" when the original file was
    // removed or changed meanwhile (shown as "Could not copy"; the row then
    // holds no text). Absent: an ordinary file. `copiedFromDocumentId` names
    // the original project's file the copy came from, kept after the copy.
    textCopyState: v.optional(v.union(v.literal("pending"), v.literal("failed"))),
    textCopyJobId: v.optional(v.id("projectCopyJobs")),
    /** Copy steps of this file that failed with an error (F2 review): at two it is given up. */
    textCopyAttempts: v.optional(v.number()),
    copiedFromDocumentId: v.optional(v.id("projectDocuments")),
    createdAt: v.number(),
  })
    .index("by_storageId", ["storageId"])
    .index("by_projectId", ["projectId"])
    // 2026-10-27 (F2): a project's files still being copied, and a job's.
    .index("by_projectId_and_textCopyState", ["projectId", "textCopyState"])
    .index("by_textCopyJobId_and_textCopyState", ["textCopyJobId", "textCopyState"])
    .index("by_projectId_and_copiedFromDocumentId", ["projectId", "copiedFromDocumentId"])
    // 2026-10-22 (fourth): duplicate uploads are found by fingerprint.
    .index("by_projectId_and_textHash", ["projectId", "textHash"])
    // 2026-10-26 (Phase B4): files waiting for their search pieces.
    .index("by_searchPiecesDue_and_searchPiecesNextAt", ["searchPiecesDue", "searchPiecesNextAt"])
    .index("by_projectId_and_searchPiecesDue", ["projectId", "searchPiecesDue"])
    .index("by_labelsDue_and_labelsNextAt", ["labelsDue", "labelsNextAt"])
    .searchIndex("search_content", {
      searchField: "content",
      filterFields: ["projectId"],
    }),

  // 2026-10-26 (Phase B4): a project file's search pieces, about 600 tokens
  // each, cut along its structure (shared/searchPieces.ts), covering its
  // text exactly once. `start`/`end` are positions in the text whose
  // fingerprint is `textHash`; a search drops a piece when its file's text
  // changed since. `searchText` is the label and sheet header (its first
  // `prefixChars` characters) then the piece as the AI reads it. Written
  // only by convex/searchPieces.ts.
  documentSearchPieces: defineTable({
    // The file the piece is cut from: a project file (documentId, projectId)
    // or, since Phase C, a company file (companyFileId, clientId); exactly
    // one pair is set.
    documentId: v.optional(v.id("projectDocuments")),
    projectId: v.optional(v.id("projects")),
    companyFileId: v.optional(v.id("companyFiles")),
    clientId: v.optional(v.id("clients")),
    textHash: v.string(),
    order: v.number(),
    start: v.number(),
    end: v.number(),
    page: v.optional(v.number()),
    pageEnd: v.optional(v.number()),
    label: v.optional(v.string()),
    searchText: v.string(),
    prefixChars: v.number(),
  })
    .index("by_documentId_and_order", ["documentId", "order"])
    .index("by_companyFileId_and_order", ["companyFileId", "order"])
    .index("by_projectId", ["projectId"])
    .searchIndex("search_text", {
      searchField: "searchText",
      filterFields: ["projectId", "clientId"],
    }),

  // 2026-10-26 (Phase C; decision "2026-10-26", part 1): a file a company
  // (a `clients` row) holds, for every project linked to it. Its text is in
  // companyFileTexts; search pieces and labels work as for project files.
  // Read and add: companyFiles.read / companyFiles.add; archive, restore and
  // remove: companyFiles.manage. Written only by convex/companyFiles.ts and
  // the merge in convex/clients.ts.
  companyFiles: defineTable({
    clientId: v.id("clients"),
    fileName: v.string(),
    fileType: v.union(
      v.literal("txt"),
      v.literal("md"),
      v.literal("pdf"),
      v.literal("docx"),
      v.literal("msg"),
      v.literal("eml"),
      v.literal("xlsx"),
      v.literal("image"),
      v.literal("other")
    ),
    category: v.optional(
      v.union(
        v.literal("previous_pd"),
        v.literal("scoping_notes"),
        v.literal("writer_notes"),
        v.literal("background"),
        v.literal("other"),
        // 2026-11-17 widen (company history, docs/product-domain.md): the
        // categories an approved Import file keeps on its company. Set only
        // by Import (a person cannot pick one in Edit details). A final PD
        // is a company file, never a project's previous-year report
        // (decision 42): drafts read it as background
        // (lib/briefEvidence.ts companyFileCategory).
        v.literal("final_pd"),
        v.literal("draft"),
        v.literal("review_copy"),
        v.literal("transcript"),
        v.literal("supporting")
      )
    ),
    mimeType: v.optional(v.string()),
    storageId: v.optional(v.id("_storage")),
    textFormat: v.optional(v.literal("markdown")),
    textLength: v.number(),
    hasText: v.boolean(),
    textHash: v.string(),
    textPreview: v.string(),
    wordCount: v.number(),
    pageCount: v.optional(v.number()),
    // The server's reading of the original, as for project files
    // (convex/lib/serverReading.ts).
    serverReader: v.optional(v.string()),
    serverReadStartedAt: v.optional(v.number()),
    serverReadAt: v.optional(v.number()),
    processingStatus: v.union(
      v.literal("ready"),
      v.literal("ready_truncated"),
      v.literal("reference_only"),
      v.literal("could_not_read"),
      v.literal("skipped_unsupported")
    ),
    processingDetail: v.optional(v.string()),
    archived: v.optional(v.boolean()),
    uploadedBy: v.id("users"),
    uploaderRole: v.optional(v.union(v.literal("writer"), v.literal("manager"), v.literal("admin"))),
    createdAt: v.number(),
    searchPiecesDue: v.optional(v.literal(true)),
    searchPiecesNextAt: v.optional(v.number()),
    searchPiecesAttempts: v.optional(v.number()),
    searchPiecesTextHash: v.optional(v.string()),
    searchPiecesVersion: v.optional(v.number()),
    labels: v.optional(
      v.object({
        documentType: v.string(),
        fiscalYear: v.union(v.number(), v.null()),
        title: v.string(),
        summary: v.string(),
        model: v.string(),
        promptVersion: v.string(),
        textHash: v.string(),
        fileName: v.string(),
        labeledAt: v.number(),
      })
    ),
    labelsDue: v.optional(v.literal(true)),
    labelsNextAt: v.optional(v.number()),
    labelsAttempts: v.optional(v.number()),
    labelsLastError: v.optional(v.string()),
    /** The browser's key for the save that made this row, so a retried save finds it. */
    attemptKey: v.optional(v.string()),
    // 2026-11-04 (Edit details): the fiscal year a person filed the file
    // under. Unset: the AI label's year is shown; null: a person said none.
    // Since 2026-11-17 a draft pins a final PD by this year (never by the AI
    // label's): the final PDs of the two fiscal years before the project's.
    fiscalYear: v.optional(v.union(v.number(), v.null())),
    // 2026-11-17 widen (company history): the Import file this company file
    // was approved from, the PD's writer and reviewer (pdWriters), and the
    // PD number from its file name ("04"). Set only by Import's approve
    // (a later change); absent on every file added by hand. A draft prefers
    // a final PD whose number matches the project's when a year has several.
    importItemId: v.optional(v.id("ingestionItems")),
    writerId: v.optional(v.id("pdWriters")),
    reviewerId: v.optional(v.id("pdWriters")),
    pdNumber: v.optional(v.string()),
    // 2026-11-17 widen (Approve on Import): the Import file's own labels as
    // they were when it was approved, kept for the company's history and
    // for editing after approval (a later change). Never evidence.
    importLabels: v.optional(
      v.object({
        pdTitle: v.optional(v.string()),
        versionCode: v.optional(pdVersionCodeValidator),
        versionNumber: v.optional(v.number()),
        scienceCode: v.optional(v.string()),
        fiscalYearEnd: v.optional(v.number()),
        writerInitials: v.optional(v.string()),
        reviewerInitials: v.optional(v.string()),
        // 2026-11-17 widen (edit after approval): an Admin marked the final
        // PD "Reviewed by CRA" (ingestionItems.craReviewed). A label only,
        // never a craOutcome and never evidence.
        craReviewed: v.optional(v.boolean()),
      })
    ),
    // 2026-11-18 widen (a company holds all its files, review P2-1): the
    // name's search words (shared/fileNameTerms.ts), set wherever a name is
    // written; rows made before are filled by
    // `companyFiles.backfillCompanyFileNameTerms`.
    fileNameTerms: v.optional(v.string()),
  })
    .index("by_clientId_and_archived", ["clientId", "archived"])
    // 2026-11-17: a company's files of one category, newest first within it
    // (a draft's company files and the chat's list read the hand-added
    // categories this way, so imported history never crowds them out).
    .index("by_clientId_and_archived_and_category", ["clientId", "archived", "category"])
    // 2026-11-17: a company's final PDs of one fiscal year, not archived,
    // read by a draft's pinned set without scanning the company's other
    // files (archived ones never use up its places).
    .index("by_clientId_and_category_and_archived_and_fiscalYear", ["clientId", "category", "archived", "fiscalYear"])
    .index("by_importItemId", ["importItemId"])
    // The same file: one company, text, name, not archived.
    .index("by_clientId_and_textHash_and_fileName_and_archived", ["clientId", "textHash", "fileName", "archived"])
    .index("by_clientId_and_attemptKey", ["clientId", "attemptKey"])
    .index("by_clientId_and_searchPiecesDue", ["clientId", "searchPiecesDue"])
    .index("by_storageId", ["storageId"])
    .index("by_searchPiecesDue_and_searchPiecesNextAt", ["searchPiecesDue", "searchPiecesNextAt"])
    .index("by_labelsDue_and_labelsNextAt", ["labelsDue", "labelsNextAt"])
    // 2026-11-18 (a company holds all its files): find a file by name among
    // all of a company's files, not only the pages the Files tab loaded.
    .searchIndex("search_fileName", { searchField: "fileName", filterFields: ["clientId"] })
    // 2026-11-18 (review P2-1): the same, by the name's words and their parts
    // (`fileNameTerms`), so "2021" finds "AcmeFY2021T661.pdf".
    .searchIndex("search_fileNameTerms", { searchField: "fileNameTerms", filterFields: ["clientId"] }),

  // A company file's text, in pieces (as projectDocumentTexts), keyed by the
  // file only, so moving a file to another company moves no text.
  companyFileTexts: defineTable({
    companyFileId: v.id("companyFiles"),
    start: v.number(),
    text: v.string(),
  }).index("by_companyFileId_and_start", ["companyFileId", "start"]),

  // Every add, archive, restore, removal, replacement (2026-11-04) and merge
  // move of a company file, with who and when; the file name is kept because
  // removal deletes the row.
  companyFileEvents: defineTable({
    clientId: v.id("clients"),
    companyFileId: v.id("companyFiles"),
    fileName: v.string(),
    action: v.union(
      v.literal("add"),
      v.literal("archive"),
      v.literal("restore"),
      v.literal("remove"),
      v.literal("merge_in"),
      v.literal("merge_out"),
      v.literal("replaced")
    ),
    /** The other company of a merge move. */
    otherClientId: v.optional(v.id("clients")),
    /** A replacement's earlier name, when the new original has another one. */
    previousFileName: v.optional(v.string()),
    userId: v.id("users"),
    at: v.number(),
  }).index("by_clientId_and_at", ["clientId", "at"]),

  // ── Company contacts (2026-11-04, the company profile: People) ──────────
  // A company's own people (not Banhall users; they never sign in), listed
  // on its People tab. Read: companyContacts.read; add, edit, mark and
  // remove: companyContacts.manage. At most one main contact per company
  // (marking one clears the other in the same mutation). A merge moves them
  // to the kept company. Contacts never reach an AI call.
  companyContacts: defineTable({
    clientId: v.id("clients"),
    firstName: v.string(),
    lastName: v.string(),
    role: v.string(),
    email: v.string(),
    phone: v.optional(v.string()),
    isMain: v.boolean(),
    createdBy: v.id("users"),
    createdAt: v.number(),
    updatedBy: v.optional(v.id("users")),
    updatedAt: v.number(),
  })
    .index("by_clientId", ["clientId"])
    .index("by_clientId_and_isMain", ["clientId", "isMain"]),

  // ── Company website reads (2026-11-04, the company profile: Activity) ───
  // One row each time a read of the company's website finishes: its text
  // saved as a new company file, unchanged from the file it already has, or
  // failed with its plain reason. Written by convex/companyWebsite.ts only;
  // read by the company's Activity tab. `userId` is who asked for the read.
  companyWebsiteReads: defineTable({
    clientId: v.id("clients"),
    url: v.string(),
    host: v.string(),
    outcome: v.union(v.literal("saved"), v.literal("unchanged"), v.literal("failed")),
    reason: v.optional(v.string()),
    companyFileId: v.optional(v.id("companyFiles")),
    userId: v.id("users"),
    at: v.number(),
  }).index("by_clientId_and_at", ["clientId", "at"]),

  // 2026-10-26 (B1, first part): a file's earlier text, kept when a better
  // reading replaces it (part 4 of the first 2026-10-26 entry: "upgrading a
  // reader makes a new version instead of overwriting"). The file's current
  // text stays in `projectDocumentTexts`; each earlier one is a version here,
  // its text in `projectDocumentTextVersionPieces`, never changed.
  projectDocumentTextVersions: defineTable({
    documentId: v.id("projectDocuments"),
    projectId: v.id("projects"),
    /** 1 for the first text kept, then up. */
    version: v.number(),
    textHash: v.string(),
    textLength: v.number(),
    textFormat: v.optional(v.literal("markdown")),
    /** The server reader that had read it, when one had. */
    reader: v.optional(v.string()),
    /** Why it was replaced. */
    why: v.union(v.literal("word_markdown"), v.literal("server_reading")),
    keptAt: v.number(),
  })
    .index("by_documentId_and_version", ["documentId", "version"])
    .index("by_projectId", ["projectId"]),

  projectDocumentTextVersionPieces: defineTable({
    versionId: v.id("projectDocumentTextVersions"),
    projectId: v.id("projects"),
    start: v.number(),
    text: v.string(),
  })
    .index("by_versionId_and_start", ["versionId", "start"])
    .index("by_projectId", ["projectId"]),

  // 2026-10-22 (fourth): a project file's text, in pieces of at most
  // DOCUMENT_TEXT_PIECE_CHARS characters that never split a character, each
  // with its exact starting position. Written and read only through
  // convex/lib/documentText.ts.
  // 2026-10-27 (F2, `docs/todos/phase-f-scale.md`): one project copy (the
  // duplicate wizard, review from project). It makes the new project's rows
  // first, then copies each file's text whole in its own transaction. The
  // action that started it waits for it; after a crash it continues itself
  // under its lease, and a cron resumes a stalled one. Deleted with the new
  // project; the original project's reference is cleared if that project is
  // erased first, and its remaining files are then marked "could not copy".
  projectCopyJobs: defineTable({
    toProjectId: v.id("projects"),
    fromProjectId: v.optional(v.id("projects")),
    /** Who copies: their access is checked again on every step. */
    userId: v.id("users"),
    scope: v.object({
      targetTranscriptId: v.optional(v.id("transcripts")),
      includeReport: v.boolean(),
      includeReviews: v.boolean(),
      excludeDocumentIds: v.array(v.id("projectDocuments")),
      previousYearReport: v.boolean(),
    }),
    status: v.union(v.literal("preparing"), v.literal("copying"), v.literal("done"), v.literal("failed")),
    /** While preparing: the kind of row being made and the last source row made. */
    phase: v.optional(
      v.union(
        v.literal("files"),
        v.literal("previous_year_report"),
        v.literal("evidence"),
        v.literal("report"),
        v.literal("reviews")
      )
    ),
    cursorCreationTime: v.optional(v.number()),
    leaseToken: v.optional(v.string()),
    leaseUntil: v.optional(v.number()),
    /** Times a stalled job was taken up again. */
    resumes: v.optional(v.number()),
    filesMade: v.number(),
    filesCopied: v.number(),
    filesFailed: v.number(),
    evidenceCopied: v.number(),
    pdReviewsCopied: v.number(),
    /** Originals cloned and attached: files', transcripts'. */
    originalsAttached: v.optional(v.number()),
    transcriptOriginalsAttached: v.optional(v.number()),
    /** Originals whose bytes could not be read twice: the file or transcript came without one. */
    originalsNotCopied: v.optional(v.number()),
    /** Copied transcripts whose original the job has dealt with, attached or not (round 2: one step each). */
    transcriptOriginalsDone: v.optional(v.array(v.id("transcripts"))),
    reportId: v.optional(v.id("reports")),
    previousYearReportId: v.optional(v.id("projectDocuments")),
    /** Why a job stopped before its end (a code, never file text). */
    stopReason: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    finishedAt: v.optional(v.number()),
  })
    .index("by_toProjectId_and_status", ["toProjectId", "status"])
    .index("by_fromProjectId", ["fromProjectId"])
    .index("by_status_and_leaseUntil", ["status", "leaseUntil"]),

  // F2 review (2026-10-27): an original being cloned for a project copy,
  // written before the copy action stores the clone and deleted in the step
  // that attaches or releases it. One left behind marks a runner that
  // stopped between the two; the cron then deletes the clone it may have
  // stored, found by its fingerprint, size and time, once every file in the
  // record's window is too old for any save to attach (an hour,
  // `FRESH_UPLOAD_MS`) and nothing holds it.
  projectCopyClones: defineTable({
    jobId: v.id("projectCopyJobs"),
    /** The original's fingerprint and size, which its clone shares. */
    sha256: v.string(),
    size: v.number(),
    startedAt: v.number(),
    /** The cleanup's place in the record's window: the last stored file it looked at. */
    scannedThrough: v.optional(v.number()),
  })
    .index("by_startedAt", ["startedAt"])
    .index("by_jobId", ["jobId"]),

  projectDocumentTexts: defineTable({
    documentId: v.id("projectDocuments"),
    projectId: v.id("projects"),
    start: v.number(),
    text: v.string(),
  })
    .index("by_documentId_and_start", ["documentId", "start"])
    .index("by_projectId", ["projectId"])
    .searchIndex("search_text", {
      searchField: "text",
      filterFields: ["projectId"],
    }),

  // PSOS-04: durable record of upload attempts that never produced a
  // projectDocuments row (storage/network failure, client-side type rejection).
  // A failed upload has no document to carry a status, so the audit trail lives
  // here. `upload_failed` is never a projectDocuments.processingStatus value.
  documentUploadAttempts: defineTable({
    projectId: v.id("projects"),
    // Client-generated UUID; the idempotency key for retry and outbox flush.
    // Format-validated server-side so no prose can flow through it.
    attemptKey: v.string(),
    // The user's own file name (already stored on projectDocuments), capped.
    fileName: v.string(),
    fileSizeBytes: v.optional(v.number()),
    origin: v.union(
      v.literal("chat_upload"),
      v.literal("context_input"),
      v.literal("review_pd")
    ),
    status: v.union(
      v.literal("in_progress"),
      v.literal("failed"),
      // Resolved to a document row in the same transaction as its insert;
      // excluded from the receipt so a file can never show twice.
      v.literal("succeeded"),
      // User removed the row; kept for audit until pruned.
      v.literal("dismissed")
    ),
    // Machine codes only — never a raw error.
    failureCode: v.optional(
      v.union(v.literal("rejected_unsupported"), v.literal("upload_failed"))
    ),
    documentId: v.optional(v.id("projectDocuments")),
    createdBy: v.id("users"),
    createdAt: v.number(),
    // Drives read-time staleness derivation for abandoned in_progress rows.
    updatedAt: v.number(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_projectId_attemptKey", ["projectId", "attemptKey"]),

  // ─── Contextual Research: selected text → two researchers → review ──────
  // Large/unbounded evidence is split into child tables so the session remains
  // a small, reactive status document throughout a long-running workflow.
  researchSessions: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    requestedBy: v.id("users"),
    selectedText: v.string(),
    selectionFrom: v.number(),
    selectionTo: v.number(),
    surroundingContext: v.string(),
    instruction: v.string(),
    // Redacted prompt shared with external research providers. Private project
    // documents are only supplied to the final reviewer.
    externalBrief: v.string(),
    // 2026-09-26 (audit wave 2): the name placeholder map the brief and the
    // reviewer's prompt were masked with; every reviewer output is restored
    // with it. Absent on sessions started before, and when placeholders are
    // switched off.
    placeholders: v.optional(
      placeholderMapValidator
    ),
    reportRevisionNumber: v.number(),
    // Phase C (W3): "vet" when the session is "Vet against public sources";
    // its instruction was built on the server from a fixed text.
    preset: v.optional(v.literal("vet")),
    status: v.union(
      v.literal("queued"),
      v.literal("researching"),
      v.literal("reviewing"),
      v.literal("completed"),
      v.literal("failed"),
      v.literal("canceled")
    ),
    workflowId: v.optional(v.string()),
    brainStatus: v.optional(
      v.union(v.literal("complete"), v.literal("empty"), v.literal("degraded"))
    ),
    answer: v.optional(v.string()),
    evidenceBoundary: v.optional(v.string()),
    // Non-brain source count, computed once at review time; copied onto the
    // version-history checkpoint when the proposal is applied.
    evidenceSourceCount: v.optional(v.number()),
    confidence: v.optional(
      v.union(v.literal("high"), v.literal("medium"), v.literal("low"))
    ),
    warnings: v.optional(v.array(v.string())),
    proposalId: v.optional(v.id("chatProposals")),
    // One writer rating per session, persisted so a remounted panel can't
    // queue duplicate Brain feedback rows.
    feedback: v.optional(
      v.object({
        rating: v.union(v.literal("helpful"), v.literal("not_helpful")),
        submittedBy: v.id("users"),
        submittedAt: v.number(),
      })
    ),
    errorMessage: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_reportId", ["reportId"])
    .index("by_reportId_and_requestedBy", ["reportId", "requestedBy"])
    .index("by_projectId", ["projectId"]),

  researchRuns: defineTable({
    sessionId: v.id("researchSessions"),
    projectId: v.id("projects"),
    provider: v.union(
      v.literal("gpt"),
      v.literal("perplexity"),
      v.literal("reviewer")
    ),
    model: v.string(),
    status: v.union(
      v.literal("running"),
      v.literal("completed"),
      v.literal("failed")
    ),
    responseText: v.optional(v.string()),
    providerResponseId: v.optional(v.string()),
    errorMessage: v.optional(v.string()),
    inputTokens: v.optional(v.number()),
    outputTokens: v.optional(v.number()),
    costUsd: v.optional(v.number()),
    webSearchRequests: v.optional(v.number()),
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
  })
    .index("by_sessionId", ["sessionId"])
    .index("by_sessionId_and_provider", ["sessionId", "provider"])
    .index("by_projectId", ["projectId"]),

  researchSources: defineTable({
    sessionId: v.id("researchSessions"),
    projectId: v.id("projects"),
    kind: v.union(
      v.literal("external"),
      v.literal("project_document"),
      v.literal("brain_pattern")
    ),
    title: v.string(),
    canonicalUrl: v.optional(v.string()),
    domain: v.optional(v.string()),
    excerpt: v.optional(v.string()),
    projectDocumentId: v.optional(v.id("projectDocuments")),
    brainSourceId: v.optional(v.id("brainSources")),
    citedByGpt: v.optional(v.boolean()),
    citedByPerplexity: v.optional(v.boolean()),
    verification: v.union(
      v.literal("provider_cited"),
      v.literal("cross_provider"),
      v.literal("project_evidence"),
      v.literal("brain_pattern")
    ),
    createdAt: v.number(),
  })
    .index("by_sessionId", ["sessionId"])
    .index("by_projectId", ["projectId"]),

  researchClaims: defineTable({
    sessionId: v.id("researchSessions"),
    projectId: v.id("projects"),
    text: v.string(),
    evidenceKind: v.union(
      v.literal("external"),
      v.literal("project"),
      v.literal("mixed")
    ),
    support: v.union(
      v.literal("supported"),
      v.literal("qualified"),
      v.literal("conflicting"),
      v.literal("unsupported")
    ),
    sourceIds: v.array(v.id("researchSources")),
    createdAt: v.number(),
  })
    .index("by_sessionId", ["sessionId"])
    .index("by_projectId", ["projectId"]),

  // ─── Error reporting (in-app "we noticed an error" + manual flag) ──────────
  // One row per reported issue. Captures everything Claude Code needs to debug:
  // the error message/stack, the page, the user's note, and a breadcrumb trail
  // of the last actions taken before the report. Breadcrumbs are a small bounded
  // list (capped client-side) so storing them inline is safe.
  errorReports: defineTable({
    // "auto" = surfaced by the error banner; "manual" = user clicked "Flag issue".
    kind: v.union(v.literal("auto"), v.literal("manual")),
    // BNH-38: bug report vs. feature request (auto-captured errors are always bugs).
    reportType: v.optional(v.union(v.literal("bug"), v.literal("feature"))),
    message: v.string(),
    stack: v.optional(v.string()),
    source: v.optional(v.string()),
    url: v.string(),
    userNote: v.optional(v.string()),
    breadcrumbs: v.array(
      v.object({
        type: v.string(),
        label: v.string(),
        detail: v.optional(v.string()),
        at: v.number(),
      })
    ),
    userAgent: v.optional(v.string()),
    userId: v.optional(v.id("users")),
    userEmail: v.optional(v.string()),
    status: v.union(v.literal("open"), v.literal("resolved")),
    createdAt: v.number(),
    // Jul 17: feature requests are visible to all writers; +1s are stored
    // inline (tiny volume — a handful of writers).
    upvoterIds: v.optional(v.array(v.id("users"))),
    // Security wave 1 (a2 P1-3): a random id the browser keeps for its
    // session, so a signed-out reporter has a per-minute budget too.
    sessionId: v.optional(v.string()),
  })
    .index("by_status", ["status"])
    // Per-minute reporting budgets: per signed-in user (and, with userId
    // unset, for all signed-out reports together) and per browser session.
    .index("by_userId_and_createdAt", ["userId", "createdAt"])
    .index("by_sessionId_and_createdAt", ["sessionId", "createdAt"])
    // Retention sweep: bug reports (reportType "bug" or unset) by age.
    .index("by_reportType_and_createdAt", ["reportType", "createdAt"]),

  // Non-destructive version history of the report (Google-Docs-style restore).
  reportSnapshots: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    content: v.string(),
    reason: v.union(
      v.literal("pre_chat_edit"),
      // Chat parity Phase B (W3): taken in the same transaction as
      // chatV2.undoProposal, before an applied card is undone.
      v.literal("pre_chat_undo"),
      // Sprint 1 story 4 (CAP-4a): taken in the same transaction as
      // comments.acceptEdit, so accepting a client's suggested edit is
      // restorable to the exact pre-accept text.
      v.literal("pre_client_edit"),
      v.literal("manual"),
      v.literal("periodic"),
      v.literal("pre_restore"),
      v.literal("milestone"),
      // Untouched AI draft frozen at candidate selection — the post-edit
      // distance baseline (BNH-10 flywheel).
      v.literal("generated"),
      // Immutable client-review snapshot frozen when publishForReview runs so
      // live post-publish edits never leak onto /review/[shareToken].
      v.literal("publish_review")
    ),
    // Stable key for workflow-labelled snapshots (e.g. R0/R1/R4/R5).
    milestoneKey: v.optional(v.string()),
    label: v.optional(v.string()),
    createdByRole: v.union(v.literal("writer"), v.literal("system")),
    createdAt: v.number(),
    provenanceId: v.optional(v.id("reportProvenance")),
    sourceRevisionNumber: v.optional(v.number()),
    generationId: v.optional(v.id("generations")),
    sourceTranscriptId: v.optional(v.id("transcripts")),
    // 2026-09-03 widen: the full ordered set; sourceTranscriptId stays the first.
    sourceTranscriptIds: v.optional(v.array(v.id("transcripts"))),
    contentHash: v.optional(v.string()),
    // Present on the checkpoint captured before a research-backed edit, keeping
    // the source trail attached to version history.
    researchSessionId: v.optional(v.id("researchSessions")),
    researchSourceCount: v.optional(v.number()),
  })
    .index("by_reportId", ["reportId"])
    .index("by_reportId_and_reason", ["reportId", "reason"])
    .index("by_projectId", ["projectId"])
    .index("by_generationId", ["generationId"])
    .index("by_projectId_and_milestoneKey", ["projectId", "milestoneKey"])
    .index("by_provenanceId", ["provenanceId"]),

  // Terminal operational observations, independent of billing. No retrieval text.
  rerankOutcomes: defineTable({
    operationId: v.string(),
    observedAt: v.number(),
    callSite: v.string(),
    outcome: v.union(v.literal("success"), v.literal("fallback"), v.literal("skip"), v.literal("search_error")),
  })
    .index("by_operationId", ["operationId"])
    .index("by_observedAt", ["observedAt"]),

  // BNH-10 flywheel (CAP-2): post-edit distance frozen at the three milestones
  // where the writer's divergence from the AI draft is meaningful. Rows are
  // append-only readings; the read surface is index-only per report and per
  // accountable writer (projects.ownerId, PSOS-07 — never createdBy).
  reportEditDistance: defineTable({
    reportId: v.id("reports"),
    projectId: v.id("projects"),
    generationId: v.optional(v.id("generations")),
    // projects.ownerId at the time of the reading; optional because ownerId is
    // still optional on legacy projects (those rows never appear per-writer).
    writerUserId: v.optional(v.id("users")),
    revisionNumber: v.number(),
    /** 0 = untouched draft, 1 = fully rewritten. */
    ped: v.number(),
    computedAt: v.number(),
    trigger: v.union(
      v.literal("candidate_selection"),
      v.literal("milestone"),
      v.literal("client_publish"),
      // 2026-10-27 (Phase E, E3), widen only: a chat card applied, and the
      // end of an editing burst (convex/lib/editDistance.ts).
      v.literal("chat_apply"),
      v.literal("edit")
    ),
    // 2026-10-27 (Phase E, E3), widen only. Who made the change read
    // (writerUserId stays the project owner); absent on older rows.
    editorUserId: v.optional(v.id("users")),
    // A chat apply's reading: the style lesson set its chat turn used.
    learningDigestId: v.optional(v.id("learningDigests")),
  })
    .index("by_reportId", ["reportId"])
    .index("by_projectId", ["projectId"])
    .index("by_writerUserId_and_computedAt", ["writerUserId", "computedAt"])
    .index("by_computedAt", ["computedAt"])
    // E3 review: Learning health's chart reads the three milestones only.
    .index("by_trigger_and_computedAt", ["trigger", "computedAt"]),

  // 2026-10-27 (Phase E, E3): one row per report while an editing burst is
  // open. The first save of a burst writes it and schedules the burst's
  // reading 10 minutes later; saves never read reportEditDistance.
  reportEditSizeDue: defineTable({
    reportId: v.id("reports"),
    projectId: v.id("projects"),
    // The latest editor in the burst.
    editorUserId: v.id("users"),
    dueAt: v.number(),
  })
    .index("by_reportId", ["reportId"])
    .index("by_projectId", ["projectId"]),

  // Human-verified claimant/participant identity and relationship evidence.
  // Rows are retained and rejected/superseded rather than deleted.
  projectIdentityEvidence: defineTable({
    projectId: v.id("projects"),
    subjectName: v.string(),
    relationship: v.union(
      v.literal("claimant"),
      v.literal("employee"),
      v.literal("contractor"),
      v.literal("other")
    ),
    evidenceKind: v.union(
      v.literal("corporate_registry"),
      v.literal("contract"),
      v.literal("invoice"),
      v.literal("payroll"),
      v.literal("project_document"),
      v.literal("other")
    ),
    projectDocumentId: v.optional(v.id("projectDocuments")),
    sourceDescription: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("verified"),
      v.literal("rejected")
    ),
    verifiedBy: v.optional(v.id("users")),
    verifiedAt: v.optional(v.number()),
    rejectionReason: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_projectId_and_relationship", ["projectId", "relationship"]),

  // One durable slot per configured model. State transitions are fenced by
  // generationId/model instead of callback counters.
  generationCandidateRuns: defineTable({
    generationId: v.id("generations"),
    projectId: v.id("projects"),
    model: v.string(),
    label: v.string(),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("succeeded"),
      v.literal("failed")
    ),
    candidateId: v.optional(v.id("reportCandidates")),
    qaScore: v.optional(v.number()),
    // Compare scoring continues after the candidate becomes available.
    candidateQaStatus: v.optional(v.union(
      v.literal("queued"), v.literal("running"), v.literal("waiting"),
      v.literal("done"), v.literal("failed")
    )),
    candidateQaStartedAt: v.optional(v.number()),
    candidateReportQaStartedAt: v.optional(v.number()),
    candidateQaSourceRunId: v.optional(v.id("generationCandidateRuns")),
    error: v.optional(v.string()),
    scheduledJobId: v.optional(v.id("_scheduled_functions")),
    // Iterative mode's background one-shot comparison draft. Ghost candidates
    // are peek-only: never selectable, never used as section context.
    ghost: v.optional(v.boolean()),
    queuedAt: v.number(),
    startedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    // Story 2 (AD-24): when this candidate's one assembled-draft consistency
    // pass was recorded. The last section in production order is withheld
    // from getOrderedSectionDrafts until it is set.
    consistencyCheckedAt: v.optional(v.number()),
  })
    .index("by_generationId", ["generationId"])
    .index("by_generationId_and_candidateId", ["generationId", "candidateId"])
    .index("by_candidateQaSourceRunId", ["candidateQaSourceRunId"])
    .index("by_candidateQaStatus", ["candidateQaStatus"])
    .index("by_generationId_and_model", ["generationId", "model"])
    .index("by_status_and_startedAt", ["status", "startedAt"])
    .index("by_projectId", ["projectId"]),

  // ─── Iterative (section-by-section) generation ─────────────────────────────
  // One row per T661 section per generation. The writer reviews/edits/approves
  // each drafted section before the next is generated with the approved text
  // as canonical context. State transitions are fenced like candidate runs.
  generationSectionRuns: defineTable({
    generationId: v.id("generations"),
    projectId: v.id("projects"),
    section: v.union(v.literal("s242"), v.literal("s244"), v.literal("s246")),
    status: v.union(
      v.literal("pending"), // not yet reachable (prior section unapproved)
      v.literal("queued"), // scheduled for drafting
      v.literal("running"), // drafting in flight
      v.literal("awaiting_review"), // draft ready; writer reviewing
      v.literal("approved"), // writer approved (possibly edited) text
      v.literal("failed"), // drafting failed; writer can regenerate
      // Story 2 (AD-24): an ordered (single/compare) section finished its
      // draft, Self-check and at most one repair. Ungated: no writer review.
      v.literal("drafted")
    ),
    draftText: v.optional(v.string()), // what the model produced
    approvedText: v.optional(v.string()), // what the writer approved
    qa: v.optional(v.string()), // deterministic QA findings (JSON)
    metrics: v.optional(v.string()), // sectionMetrics (JSON)
    model: v.string(),
    label: v.string(),
    attempt: v.number(),
    guidance: v.optional(v.string()), // writer's regeneration guidance
    error: v.optional(v.string()),
    // Story 2 (AD-24): ordered-chain rows only. Iterative generations never
    // create these, so iterative's (generationId, section) lookups never meet
    // one. candidateRunId scopes the row to its compare/single candidate.
    candidateRunId: v.optional(v.id("generationCandidateRuns")),
    orderIndex: v.optional(v.number()), // position in the production order
    selfCheck: v.optional(v.string()), // SelfCheckSummary (JSON)
    slotCounts: v.optional(v.string()), // AD-27 per-slot call counts (JSON)
    // 2026-09-25 widen: typed copies of the four JSON strings above (dual
    // write; older rows filled by generations.backfillSectionRunData).
    // Readers take these first and parse the string only without them.
    metricsData: v.optional(sectionMetricsValidator),
    qaData: v.optional(sectionQaFindingsValidator),
    selfCheckData: v.optional(selfCheckSummaryValidator),
    slotCountsData: v.optional(slotCountsValidator),
    queuedAt: v.number(),
    startedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
  })
    .index("by_generationId", ["generationId"])
    .index("by_generationId_and_section", ["generationId", "section"])
    .index("by_candidateRunId_and_section", ["candidateRunId", "section"])
    .index("by_projectId", ["projectId"]),

  // Frozen per-generation artifacts for the iterative flow (analysis JSON,
  // brain-block JSON). Kept out of the live-subscribed generations row so the
  // hot document stays light.
  generationArtifacts: defineTable({
    generationId: v.id("generations"),
    kind: v.union(
      v.literal("analysis"),
      v.literal("brain_blocks"),
      // 2026-09-25: the ordered chain's frozen payload, persisted once per
      // candidate chain (`candidateRunId`) and passed to the chain's
      // scheduled actions by id instead of in their arguments.
      v.literal("ordered_payload"),
      // 2026-09-25: the generation's outputs, off the live generation row
      // (convex/lib/generationOutputs.ts).
      v.literal("agent_outputs"),
      v.literal("brain_retrieval_brief"),
      v.literal("brain_provenance"),
      // Single and Compare chronology starts after shared analysis, while
      // their section drafts are still in progress.
      v.literal("early_chronology"),
      // 2026-09-25 (owner decision 32): the frozen writer style (the
      // `brain_blocks` shape without `blocks`), saved before the seed stage
      // opens so Seeds never wait for Brain retrieval. `brain_blocks` still
      // carries the same style next to the blocks for every drafting reader.
      v.literal("writer_style")
    ),
    // JSON text for `analysis`, `brain_blocks` and `writer_style`; empty for
    // kinds stored in a typed field below.
    content: v.string(),
    candidateRunId: v.optional(v.id("generationCandidateRuns")),
    orderedPayload: v.optional(orderedPayloadValidator),
    brainProvenance: v.optional(v.array(brainProvenanceEntryValidator)),
  }).index("by_generationId_and_kind", ["generationId", "kind"]),

  // 2026-09-25: one row per settled post-assembly QA pass that captured the
  // report revision it scored, keyed to that revision so a reader can tell a
  // result that no longer describes the report (convex/lib/qaResults.ts).
  // `qa` and `chronology` are the JSON the pass merged into agent outputs.
  generationQaResults: defineTable({
    generationId: v.id("generations"),
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    revisionNumber: v.number(),
    contentHash: v.string(),
    status: v.union(v.literal("done"), v.literal("failed")),
    qa: v.optional(v.string()),
    chronology: v.optional(v.string()),
    qaScore: v.optional(v.number()),
    attemptStartedAt: v.optional(v.number()),
    completedAt: v.number(),
  })
    .index("by_reportId_and_revisionNumber_and_contentHash", [
      "reportId",
      "revisionNumber",
      "contentHash",
    ])
    .index("by_generationId_and_completedAt", ["generationId", "completedAt"])
    .index("by_projectId", ["projectId"]),

  // 2026-10-26 (Phase D, step 2): what each step of a draft sent of each
  // frozen row, one row per source per step run, written once and never
  // patched (Seed Batches run at once). Read by the Inputs band.
  generationSourceUse: defineTable({
    generationId: v.id("generations"),
    projectId: v.id("projects"),
    step: v.union(v.literal("analyzer"), v.literal("brief"), v.literal("seeds"), v.literal("facts_check")),
    /** The run within the step: a Seed step (its role), a Line's facts check ("line:242"), or "reused" for a reused Brief. */
    run: v.optional(v.string()),
    sourceId: v.id("generationSources"),
    /** The source's content fingerprint, so a reused Brief's record is copied to rows with the same text. */
    contentHash: v.optional(v.string()),
    state: v.union(v.literal("whole"), v.literal("part"), v.literal("left_out")),
    /** How much of the source was sent, and its size, in `unit`. */
    sent: v.number(),
    total: v.number(),
    unit: v.union(v.literal("chars"), v.literal("bytes")),
    /**
     * 2026-10-28 widen (Phase D, step 1): for a source read in part, the
     * parts of its frozen text that were sent (string positions, start
     * inclusive, end exclusive, in order), when the step knows them. At
     * most 256; absent on older records and whole or left-out reads.
     */
    ranges: v.optional(v.array(v.object({ start: v.number(), end: v.number() }))),
    at: v.number(),
  })
    .index("by_generationId", ["generationId"])
    .index("by_generationId_and_step_and_run", ["generationId", "step", "run"])
    .index("by_projectId_and_generationId", ["projectId", "generationId"]),
  // Immutable source text captured before candidate fan-out.
  generationSources: defineTable({
    generationId: v.id("generations"),
    projectId: v.id("projects"),
    kind: v.union(
      v.literal("transcript"),
      v.literal("project_document"),
      // 2026-09-03 widen: a digest enters the pipeline as its own frozen
      // source row, never as live text.
      v.literal("transcript_digest"),
      // Story 1 (CAP-1/2/4): writer-supplied Storyline frozen as a source row
      v.literal("writer_storyline"),
      // 2026-09-24 widen (transcript method): one rendered fact pack per
      // transcript, frozen next to that transcript's full-text row. Citations
      // always validate against the transcript row, never the pack.
      v.literal("transcript_facts"),
      // 2026-10-26 widen (Phase C): a file of the project's company, frozen
      // after the project's own files. Client trust always (no uploaderRole).
      v.literal("company_file")
    ),
    transcriptId: v.optional(v.id("transcripts")),
    digestId: v.optional(v.id("transcriptDigests")),
    // 2026-09-24 widen: the FACTS_VERSION a transcript_facts row was rendered
    // from, and the evidence behind each fact id in the pack: the verbatim
    // spans (client turns only, decision 25) in the transcript row frozen
    // next to it, with the speaker, role and time stamped at freeze.
    factsVersion: v.optional(v.string()),
    factSpans: v.optional(
      v.array(
        v.object({
          id: v.string(),
          type: transcriptFactTypeValidator,
          quotes: v.array(
            v.object({
              charStart: v.number(),
              charEnd: v.number(),
              speakerLabel: v.optional(v.string()),
              role: v.optional(transcriptSpeakerRoleValidator),
              startMs: v.optional(v.number()),
              // 2026-09-25: the turn's speaker has no role yet (decision 24).
              needsSpeakerCheck: v.optional(v.boolean()),
            })
          ),
        })
      )
    ),
    projectDocumentId: v.optional(v.id("projectDocuments")),
    // A company_file row's file and the company it came from at the freeze.
    companyFileId: v.optional(v.id("companyFiles")),
    clientId: v.optional(v.id("clients")),
    // 2026-11-17 widen (company history): a company_file row's fiscal year
    // (companyFiles.fiscalYear) at the freeze, so a pinned final PD traces
    // to its year after the file's year is edited. Absent: the file had none.
    fiscalYear: v.optional(v.number()),
    label: v.string(),
    // B1, second part (2026-10-27), widen only: the text the draft read.
    // Present on every row written before the change; a new project file or
    // company file row refers to a stored version instead (`textVersionId`),
    // and a new transcript row to its transcript; `textLength` is how many
    // characters it read. Read through `sourceRowText`
    // (convex/lib/sourceText.ts), never directly.
    content: v.optional(v.string()),
    textVersionId: v.optional(v.id("sourceTextVersions")),
    textLength: v.optional(v.number()),
    contentHash: v.string(),
    truncated: v.boolean(),
    originalLength: v.number(),
    capturedAt: v.number(),
    // CAP-3: uploader role frozen off the `projectDocuments` row at
    // reservation, so the analyzer's trust decision is pinned to the
    // reservation rather than re-read live. ABSENT MEANS CLIENT TRUST (legacy
    // rows, transcript rows, and any document whose uploader role is unknown).
    uploaderRole: v.optional(
      v.union(v.literal("writer"), v.literal("manager"), v.literal("admin"))
    ),
    // Budget-application metadata, NOT capture metadata: what the analyzer's
    // context budget did with this row (see convex/ai/trustedContext.ts).
    // Written after the fact by generations.recordContextBudget; absent on
    // legacy rows, on any row whose generation predates the budget, and on
    // full-text transcript rows a digest-mode generation superseded with
    // transcript_digest rows (only the rows the analyzer read are recorded).
    // `content`/`contentHash`/`truncated`/`originalLength` above stay frozen.
    contextBudget: v.optional(
      v.object({
        budgetTokens: v.number(),
        included: v.boolean(),
        includedLength: v.number(),
        truncated: v.boolean(),
        // Story 4 (CAP-11): the document cap the budget ran under, so the
        // Brief's Inputs band can show "cap N". Absent on pre-feature rows.
        maxDocuments: v.optional(v.number()),
      })
    ),
    // Story 4 (CAP-11, AD-30): the one per-row inclusion outcome the Brief
    // reads. Written only by generations.recordContextBudget (from
    // `sourceInclusion` in convex/ai/trustedContext.ts); absent on legacy rows
    // and on any row the analyzer never read. Never backfilled.
    inclusion: v.optional(
      v.union(
        v.literal("included"),
        v.literal("condensed"),
        v.literal("not_included")
      )
    ),
  })
    .index("by_generationId", ["generationId"])
    .index("by_projectId_and_generationId", ["projectId", "generationId"])
    // B1, second part: which draft rows use a stored text version.
    .index("by_textVersionId", ["textVersionId"]),

  // B1, second part (2026-10-27): text a draft read from a project file or a
  // company file, stored once and never changed: the exact text after the
  // cut to its length limit and, for a Word file, with its Markdown marks
  // taken out. A project's versions go with the project; a company file's
  // go once the file is removed and no draft row refers to them
  // (convex/lib/sourceText.ts).
  sourceTextVersions: defineTable({
    projectId: v.optional(v.id("projects")),
    companyFileId: v.optional(v.id("companyFiles")),
    clientId: v.optional(v.id("clients")),
    textHash: v.string(),
    textLength: v.number(),
    // UTF-8 bytes, so a reader can tell a version will not fit its budget
    // without reading it.
    textBytes: v.number(),
    createdAt: v.number(),
  })
    .index("by_projectId_and_textHash", ["projectId", "textHash"])
    .index("by_companyFileId_and_textHash", ["companyFileId", "textHash"]),

  sourceTextVersionPieces: defineTable({
    versionId: v.id("sourceTextVersions"),
    projectId: v.optional(v.id("projects")),
    companyFileId: v.optional(v.id("companyFiles")),
    start: v.number(),
    text: v.string(),
  })
    .index("by_versionId_and_start", ["versionId", "start"])
    .index("by_projectId", ["projectId"])
    .index("by_companyFileId", ["companyFileId"]),

  // Immutable claim-to-source bundle for one exact report content hash.
  reportProvenance: defineTable({
    projectId: v.id("projects"),
    generationId: v.optional(v.id("generations")),
    sourceTranscriptId: v.optional(v.id("transcripts")),
    // 2026-09-03 widen: the full ordered set; sourceTranscriptId stays the
    // first. digestIds names the digests the claims were cited against.
    sourceTranscriptIds: v.optional(v.array(v.id("transcripts"))),
    digestIds: v.optional(v.array(v.id("transcriptDigests"))),
    contentHash: v.string(),
    status: v.union(
      v.literal("needs_review"),
      v.literal("approved"),
      v.literal("rejected")
    ),
    claims: v.array(
      v.object({
        claimId: v.string(),
        section: v.union(v.literal("242"), v.literal("244"), v.literal("246")),
        material: v.boolean(),
        claimText: v.string(),
        claimTextHash: v.string(),
        state: v.union(
          v.literal("needs_review"),
          v.literal("approved"),
          v.literal("unsupported")
        ),
        sources: v.array(
          v.object({
            generationSourceId: v.id("generationSources"),
            sourceContentHash: v.string(),
            exactExcerpt: v.string(),
            startOffset: v.number(),
            endOffset: v.number(),
            speaker: v.optional(v.string()),
            timestampStart: v.optional(v.string()),
            timestampEnd: v.optional(v.string()),
          })
        ),
      })
    ),
    createdAt: v.number(),
    createdBy: v.optional(v.id("users")),
    reviewedAt: v.optional(v.number()),
    reviewedBy: v.optional(v.id("users")),
  })
    .index("by_projectId", ["projectId"])
    .index("by_contentHash", ["contentHash"]),

  // Official export authorization/completion audit for one immutable revision.
  reportExports: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    reportVersion: v.number(),
    revisionNumber: v.number(),
    snapshotId: v.optional(v.id("reportSnapshots")),
    provenanceId: v.optional(v.id("reportProvenance")),
    contentHash: v.string(),
    canonicalDtoHash: v.optional(v.string()),
    templateVersion: v.string(),
    actorId: v.id("users"),
    status: v.union(
      v.literal("authorized"),
      v.literal("completed"),
      v.literal("failed")
    ),
    authorizedAt: v.number(),
    completedAt: v.optional(v.number()),
    documentHash: v.optional(v.string()),
    failureCode: v.optional(v.string()),
  })
    .index("by_projectId", ["projectId"])
    .index("by_reportId", ["reportId"])
    .index("by_status_and_authorizedAt", ["status", "authorizedAt"])
    .index("by_provenanceId", ["provenanceId"]),

  // ─── BNH-29: writer's human QA score + feedback on a generated report ───────
  // One review per writer per report version. Surfaced to the admin alongside
  // the AI QA score; NEVER auto-applied to the brain (manual review only).
  writerReviews: defineTable({
    // New judgments pin content; baseline revision is 0. Historical rows may lack both.
    revisionNumber: v.optional(v.number()),
    contentHash: v.optional(v.string()),
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    reportVersion: v.optional(v.number()),
    userId: v.id("users"),
    writerName: v.optional(v.string()),
    score: v.number(), // writer's 0–100 quality score
    comment: v.optional(v.string()),
    aiScore: v.optional(v.number()), // AI QA score at submit, for gap analytics
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_reportId", ["reportId"])
    .index("by_user_report", ["userId", "reportId"])
    .index("by_projectId", ["projectId"]),

  // ─── AD-29 (story 6, CAP-16): Paired Comparison records ────────────────────
  // The Success signal's only durable home. Every judgement field is entered by
  // a human judge; nothing here is ever derived from tool output
  // (`chatProposalItems`, `complianceNotes`, `generations.qa`, `writerReviews`).
  // Pinned to the exact report revision the judge read, exactly like
  // `writerReviews` and `reviewDecisions`. A recorded row is never patched or
  // deleted: the only correction path is a new row whose `voidsComparisonId`
  // names the row it replaces. `generationId` is optional because a
  // hand-written report has none. Carries `projectId` directly (AD-19).
  comparisons: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    revisionNumber: v.number(),
    contentHash: v.string(),
    generationId: v.optional(v.id("generations")),
    banhallModel: v.string(),
    baselineProduct: v.string(),
    baselineModel: v.string(),
    // Q15 is unresolved; the model-equivalence caveat is stored per record.
    modelCaveat: v.string(),
    judgeUserId: v.id("users"),
    preference: v.union(
      v.literal("banhall"),
      v.literal("baseline"),
      v.literal("tie")
    ),
    deviationsBanhall: v.number(),
    deviationsBaseline: v.number(),
    countingMethod: v.string(),
    correctionsBanhall: v.number(),
    correctionsBaseline: v.number(),
    usedInDevelopment: v.boolean(),
    recordedAt: v.number(),
    voidsComparisonId: v.optional(v.id("comparisons")),
    // The stripped plain texts the judge actually read.
    banhallDraftText: v.string(),
    baselineDraftText: v.string(),
    // Evidence, never a gate: a false is stored and surfaced, and the record
    // still lands.
    draftTextMatches: v.boolean(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_recordedAt", ["recordedAt"]),

  // ─── Reviewer decision recorded when a project leaves internal review ──────
  // Required (fail-closed, typed REVIEW_DECISION_REQUIRED) on the two
  // internal-review completion edges — `internal_review` → `edits` and
  // `internal_review` → `ready_for_delivery` — and written by
  // `setWorkflowStage` in the same transaction as the stage patch and the
  // `stage_changed` event. The row pins the judgement to the exact report
  // revision that was read (`revisionNumber` + `contentHash`), so "the review
  // is done" is an audited fact rather than an unattributed stage flip.
  // `toStage` is inlined rather than imported from lib/contracts to keep the
  // schema free of runtime imports; only the two completion destinations are
  // representable.
  reviewDecisions: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    reviewerId: v.id("users"),
    revisionNumber: v.number(),
    contentHash: v.string(),
    decision: v.union(v.literal("approve"), v.literal("return")),
    toStage: v.union(
      v.literal("edits"),
      v.literal("client_review"),
      v.literal("ready_for_delivery")
    ),
    note: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_reportId", ["reportId"]),

  // Immutable delivery and submission outcome records pinned directly to an
  // exact report revision (reportId, revisionNumber, contentHash) when a
  // project enters `ready_for_delivery` (Submitted) or `delivered` (Delivered).
  productionOutcomes: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    revisionNumber: v.number(),
    contentHash: v.string(),
    outcomeType: v.union(v.literal("ready_for_delivery"), v.literal("delivered")),
    recordedBy: v.id("users"),
    recordedAt: v.number(),
    note: v.optional(v.string()),
  })
    .index("by_projectId", ["projectId"])
    .index("by_projectId_and_outcomeType", ["projectId", "outcomeType"])
    .index("by_reportId", ["reportId"]),

  // Per-writer feedback on individual generated QA observations. Target keys
  // survive candidate deletion after selection; item text is copied for admin review.
  qaItemFeedback: defineTable({
    // New judgments pin content; baseline revision is 0. Historical rows may lack both.
    revisionNumber: v.optional(v.number()),
    contentHash: v.optional(v.string()),
    targetKey: v.string(),
    projectId: v.id("projects"),
    reportId: v.optional(v.id("reports")),
    candidateId: v.optional(v.id("reportCandidates")),
    generationId: v.optional(v.id("generations")),
    itemKey: v.string(),
    itemKind: v.union(v.literal("issue"), v.literal("strength")),
    section: v.string(),
    itemText: v.string(),
    originalSeverity: v.optional(v.union(v.literal("deduction"), v.literal("warning"))),
    overrideSeverity: v.optional(v.union(v.literal("deduction"), v.literal("warning"))),
    vote: v.optional(v.union(v.literal(-1), v.literal(1))),
    userId: v.string(),
    writerName: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_targetKey", ["targetKey"])
    .index("by_user_target_item", ["userId", "targetKey", "itemKey"])
    .index("by_projectId", ["projectId"]),

  // ─── BNH-10: The Brain — curated, governed cross-project knowledge ──────────
  // The RAG component holds the vectors; THESE tables are the source of truth
  // for governance. The Brain index only ever contains APPROVED knowledge:
  // approve → ingest (embedSource), revoke → confirmed erasure. Nothing is ever
  // auto-applied — the admin gatekeeps every entry ("treat the brain sacred").
  brainSources: defineTable({
    kind: v.union(
      v.literal("pd_pair"), // a gold transcript→PD pair (the training corpus)
      v.literal("cra_letter"), // CRA audit response (negative-signal source, BNH-18)
      v.literal("writer_feedback") // promoted writer feedback / global rule (BNH-3/29)
    ),
    status: v.union(
      v.literal("pending"), // in the queue, NOT yet in the Brain
      v.literal("approved"), // ingested & retrievable
      v.literal("revoked") // unlearned — erasure requested; ragEntryId, if retained, is failure evidence
    ),
    title: v.string(),
    industry: v.string(), // → RAG namespace
    scienceCode: v.optional(v.string()),
    writerName: v.optional(v.string()),
    writerTier: v.number(), // 0..1 ranking weight, blended after the relevance floor; an imported PD's follows its writer's weight on Team (default 0.7 since 2026-11-18), other routes keep what they stored (nominations and feedback 0.4); RAG `importance` is 1 since 2026-11-17
    docType: v.string(), // "pd" | "transcript" | "cra_letter"
    fiscalYear: v.optional(v.number()),
    craOutcome: v.optional(
      v.union(v.literal("approved"), v.literal("rejected"), v.literal("disputed"))
    ),
    content: v.string(), // extracted text (the retrievable knowledge)
    ragKey: v.string(), // stable key for replace/unlearn
    ragEntryId: v.optional(v.string()), // set by ingestOnComplete (provenance)
    sourceHash: v.string(), // dedup (BNH-17)
    storageId: v.optional(v.id("_storage")), // original bytes, if any
    sourceProjectId: v.optional(v.id("projects")), // if promoted from a live project
    createdBy: v.string(),
    createdAt: v.number(),
    // 2026-11-17 widen (Brain reads at volume): the import file this source
    // was made from, and that file's `ingestionItems.contentHash`, so a file
    // approved again matches its source by bytes, not only by text.
    importItemId: v.optional(v.id("ingestionItems")),
    importContentHash: v.optional(v.string()),
    // The status a revoke moved it from: "pending" is a rejection, "approved"
    // a removal. Absent on rows revoked before 2026-11-17.
    revokedFromStatus: v.optional(v.union(v.literal("pending"), v.literal("approved"))),
    // 2026-11-17 widen (Send back to review): the Import file whose Send back
    // revoked this source. Such a source never blocks a new Brain copy of
    // that PD: after its next approval and Brain check a new row is made
    // (with its own ragKey), and this one stays revoked for the history.
    sentBackItemId: v.optional(v.id("ingestionItems")),
    // 2026-11-17 widen: the RAG importance of the source's last finished
    // embed (set by ingestOnComplete). Every embed since is 1; absent on
    // older rows, embedded at their tier as it stood then. Since the PR #51
    // review an absent value is unknown (the current tier does not tell it),
    // so brain:reembedBelowFullImportance, reweightSource and the build
    // refresh those rows at importance 1.
    ragImportance: v.optional(v.number()),
    // 2026-11-17 widen (review round 2): the chunk note prompt version of
    // the source's last finished embed when it had chunk notes (set by
    // ingestOnComplete); absent with no notes, or on older rows, whose notes
    // came from the prompt that asked for the company.
    chunkNotesVersion: v.optional(v.number()),
    // 2026-11-18 (fourth) widen (the Brain moves to Voyage 4): the source's
    // entry in the voyage4 index (voyage-4-large, namespace "brain-v4") and
    // that entry's chunk note version. `ragEntryId`, `ragImportance` and
    // `chunkNotesVersion` describe the voyage3 index. Revoke and unlearn
    // erase both entries; each field is cleared only by its own confirmed
    // erasure.
    ragEntryIdV4: v.optional(v.string()),
    chunkNotesVersionV4: v.optional(v.number()),
    // 2026-11-21 widen: Voyage 4 embedding prompt version (2 = asymmetric
    // input_type "document"/"query"). Older unprompted v4 entries lack this
    // version so buildSearchIndex rebuilds them and cutover refuses them.
    embeddingVersionV4: v.optional(v.number()),
  })
    .index("by_storageId", ["storageId"])
    .index("by_status", ["status"])
    .index("by_hash", ["sourceHash"])
    .index("by_ragKey", ["ragKey"])
    .index("by_industry", ["industry"])
    .index("by_scienceCode", ["scienceCode"])
    .index("by_importItemId", ["importItemId"])
    .index("by_importContentHash", ["importContentHash"])
    .index("by_sourceProjectId", ["sourceProjectId"]),

  // 2026-11-17 (Brain reads at volume): every import file linked to a
  // source, by its `ingestionItems.contentHash`, whether it matched by bytes
  // or by text. Dedup looks a file's bytes up here first, so a later copy of
  // any linked file finds its source even when its text is read differently.
  // Written and deleted only through `convex/ai/brain/rag.ts`
  // (`linkBrainSourceImportFile`, `deleteBrainSource`). Kept on revoke, so a
  // revoked source still refuses every file linked to it.
  brainSourceImportFiles: defineTable({
    contentHash: v.string(),
    sourceId: v.id("brainSources"),
    importItemId: v.id("ingestionItems"),
  })
    .index("by_contentHash_and_sourceId", ["contentHash", "sourceId"])
    .index("by_sourceId", ["sourceId"]),

  // 2026-11-17 (Brain reads at volume): one small row per `brainSources` row
  // with what /admin/brain lists, so the list pages without reading any
  // source's text. Kept in step with its source in one place
  // (`convex/ai/brain/rag.ts`, writeBrainSource helpers); built for older
  // rows by `brain:backfillBrainSourceCards`.
  brainSourceCards: defineTable({
    sourceId: v.id("brainSources"),
    kind: v.union(
      v.literal("pd_pair"),
      v.literal("cra_letter"),
      v.literal("writer_feedback")
    ),
    status: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("revoked")
    ),
    title: v.string(),
    industry: v.string(),
    scienceCode: v.optional(v.string()),
    writerName: v.optional(v.string()),
    writerTier: v.number(),
    docType: v.string(),
    craOutcome: v.optional(
      v.union(v.literal("approved"), v.literal("rejected"), v.literal("disputed"))
    ),
    ragEntryId: v.optional(v.string()),
    createdAt: v.number(),
    // 2026-11-17 widen: the source's import file, so retrieval can leave a
    // company's own imported PDs out of its own exemplars without reading
    // the source's text. Filled for older cards by brain:backfillBrainSourceCards.
    importItemId: v.optional(v.id("ingestionItems")),
    // 2026-11-17 widen: brainSources.ragImportance and chunkNotesVersion, for the re-embed pass.
    ragImportance: v.optional(v.number()),
    chunkNotesVersion: v.optional(v.number()),
    // 2026-11-18 (fourth) widen: brainSources.ragEntryIdV4 and
    // chunkNotesVersionV4, for the voyage4 build chain and the admin list.
    ragEntryIdV4: v.optional(v.string()),
    chunkNotesVersionV4: v.optional(v.number()),
    embeddingVersionV4: v.optional(v.number()),
  })
    .index("by_sourceId", ["sourceId"])
    .index("by_createdAt", ["createdAt"])
    .index("by_status_and_createdAt", ["status", "createdAt"]),

  // 2026-11-17 (Brain reads at volume): stored counts behind `brain:brainStats`.
  // `scope` "status" counts every source by status; `scope` "industry" counts
  // approved sources by industry. Changed only with `brainSourceCards`, so the
  // counts always equal a recount of the cards. A count that reaches 0 is
  // deleted. `scope` "meta", key "cards_ready": written by the card
  // backfill's last page (its `count` is the sources it synced); the paged
  // re-embed refuses to start without it.
  brainSourceCounts: defineTable({
    scope: v.union(v.literal("status"), v.literal("industry"), v.literal("meta")),
    key: v.string(),
    count: v.number(),
  }).index("by_scope_and_key", ["scope", "key"]),

  // 2026-11-18 (fourth) (the Brain moves to Voyage 4): which search index
  // serves. At most one row, key "search"; no row means "voyage3" serves.
  // Written only by brain:setServingSearchIndex, brain:buildSearchIndex
  // (`lastBuild`) and brain:dropOldSearchIndex (`oldIndexDropped`). Moving
  // `serving` is the cutover; moving it back is the rollback, as long as the
  // old index is still written (`oldIndexDropped` unset).
  brainSearchIndexState: defineTable({
    key: v.literal("search"),
    serving: v.union(v.literal("voyage3"), v.literal("voyage4")),
    // Set when the drop of the voyage3 index starts: from then no embed
    // writes to it and the pointer can no longer move back.
    oldIndexDropped: v.optional(v.boolean()),
    // The last finished build pass of the voyage4 index: approved sources it
    // read, those that had an entry, those it queued, and those still
    // missing once their embeds finished. The pointer moves to voyage4 only
    // after a pass with none missing.
    lastBuild: v.optional(
      v.object({
        finishedAt: v.number(),
        approved: v.number(),
        present: v.number(),
        queued: v.number(),
        missing: v.number(),
        // The index the pass filled; absent: every written index.
        index: v.optional(v.union(v.literal("voyage3"), v.literal("voyage4"))),
      })
    ),
    // Review 51 widen: a build pass is running (its first step's time is
    // the run's id; a step of another run stops). Cleared by its last step.
    buildRunning: v.optional(
      v.object({
        startedAt: v.number(),
        index: v.optional(v.union(v.literal("voyage3"), v.literal("voyage4"))),
      })
    ),
    // Review 51 widen: a pointer move whose live check of every approved
    // card did not fit in one call; the next call goes on from `cursor`.
    moveCheck: v.optional(
      v.object({
        index: v.union(v.literal("voyage3"), v.literal("voyage4")),
        cursor: v.string(),
        checked: v.number(),
        startedAt: v.number(),
      })
    ),
    // Final review widen: when search last moved to the index it reads now
    // (absent before any move: voyage3 since the start).
    servingSince: v.optional(v.number()),
    // Final review widen: the last calibration run (brain:calibrateSearchIndexes
    // writes only this): when, with how many probes, and which index served.
    // The old index's drop waits for one after the cutover with enough probes.
    lastCalibration: v.optional(
      v.object({
        at: v.number(),
        probes: v.number(),
        serving: v.union(v.literal("voyage3"), v.literal("voyage4")),
      })
    ),
    changedBy: v.string(),
    changedAt: v.number(),
  }).index("by_key", ["key"]),

  // Final review of #48 to #51 (P2-1): a Brain copy the old-page send back
  // job left approved because it could not tie it to the file's own old
  // approval ("unknown_origin") or because it came from another route or is
  // shared ("unlink_only"). One row per copy, written by a real run. An Admin
  // decides each on /admin/brain: "removed" (through the audited revoke,
  // which closes the row) or "kept". brain:buildSearchIndex does not start
  // while an unknown-origin row is still open, unless told to.
  brainOldPageCopies: defineTable({
    sourceId: v.id("brainSources"),
    itemId: v.id("ingestionItems"),
    outcome: v.union(v.literal("unknown_origin"), v.literal("unlink_only")),
    detail: v.string(),
    status: v.union(v.literal("open"), v.literal("kept"), v.literal("removed")),
    recordedAt: v.number(),
    decidedBy: v.optional(v.string()),
    decidedAt: v.optional(v.number()),
  })
    .index("by_sourceId", ["sourceId"])
    .index("by_status_and_outcome", ["status", "outcome"])
    .index("by_status_and_recordedAt", ["status", "recordedAt"]),

  // Review 51 (2026-11-18 (fourth)): the chunk notes one embed made, kept
  // until every index it adds to has its entry, so a pool retry after a
  // failed add never pays Haiku for them again. One row per source and
  // note version; `notes[i]` is the note of raw chunk i ("" for none).
  // Deleted by the embed once its adds finish, and with the source.
  brainChunkNotes: defineTable({
    sourceId: v.id("brainSources"),
    notesVersion: v.number(),
    chunkCount: v.number(),
    notes: v.array(v.string()),
    createdAt: v.number(),
  }).index("by_sourceId_and_notesVersion", ["sourceId", "notesVersion"]),

  // Review 51 (2026-11-18 (fourth)): an embed's add to one index while it
  // runs, so brain:deleteOldSearchNamespace can wait for adds to voyage3
  // that started before its drop (an add would make the namespace again).
  // Written before the add, deleted after it; a row older than an action
  // can run is stale and ignored.
  brainIndexWrites: defineTable({
    index: v.union(v.literal("voyage3"), v.literal("voyage4")),
    sourceId: v.id("brainSources"),
    startedAt: v.number(),
  }).index("by_index_and_startedAt", ["index", "startedAt"]),

  // ─── BNH-39: PD review mode — AI review of an existing written PD ──────────
  // One row per review run. The uploaded PD lives in projectDocuments
  // (source "review_pd"); `result` holds the structured feedback report JSON
  // (strengths / risks / suggested strengthening / qualitative score).
  pdReviews: defineTable({
    // New judgments pin content; baseline revision is 0. Historical rows may lack both.
    revisionNumber: v.optional(v.number()),
    contentHash: v.optional(v.string()),
    projectId: v.id("projects"),
    documentId: v.id("projectDocuments"),
    sourceFileName: v.string(),
    status: v.union(
      v.literal("running"),
      v.literal("completed"),
      v.literal("failed")
    ),
    result: v.optional(v.string()),
    model: v.optional(v.string()),
    error: v.optional(v.string()),
    createdBy: v.string(),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
    // Round 2 (decision 56): context files the writer unticked in the start
    // dialog; the review agent does not read them.
    excludedSources: v.optional(
      v.object({
        documentIds: v.array(v.id("projectDocuments")),
        transcriptIds: v.array(v.id("transcripts")),
      })
    ),
  })
    .index("by_projectId", ["projectId"])
    // Stale-review reaper: running rows older than the cutoff.
    .index("by_status_and_createdAt", ["status", "createdAt"]),

  // BNH-39: timestamped audit trail of the review + reviewer interactions,
  // surfaced on the project card.
  pdReviewEvents: defineTable({
    projectId: v.id("projects"),
    reviewId: v.optional(v.id("pdReviews")),
    actor: v.string(),
    action: v.union(
      v.literal("review_started"),
      v.literal("review_completed"),
      v.literal("review_failed"),
      v.literal("review_viewed"),
      v.literal("generate_from_review")
    ),
    detail: v.optional(v.string()),
    at: v.number(),
  }).index("by_projectId", ["projectId"]),

  // BNH-39: writer → admin conduit. Writers flag feedback; the admin gatekeeps
  // what actually reaches the Brain. Never auto-applied.
  brainFeedbackQueue: defineTable({
    fromUserId: v.string(),
    fromName: v.optional(v.string()),
    reportId: v.optional(v.id("reports")),
    projectId: v.optional(v.id("projects")),
    body: v.string(),
    suggestedRule: v.optional(v.string()),
    status: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("rejected")
    ),
    reviewedBy: v.optional(v.string()),
    reviewNote: v.optional(v.string()),
    createdAt: v.number(),
    // 2026-10-26 widen (Phase E, E2a): the Brain source approving this item
    // nominated (or the existing one it deduplicated into), and when removing
    // that source withdrew the item from the lesson sets.
    brainSourceId: v.optional(v.id("brainSources")),
    withdrawnAt: v.optional(v.number()),
    // The approval time builds used for it (review): a set with no admission
    // record is matched by its cutoff with one indexed read.
    withdrawnApprovedAt: v.optional(v.number()),
  })
    .index("by_status", ["status"])
    // Story 0 (AD-19): project deletion detaches the optional project link.
    .index("by_projectId", ["projectId"])
    .index("by_brainSourceId", ["brainSourceId"])
    .index("by_withdrawnAt", ["withdrawnAt"])
    .index("by_withdrawnApprovedAt", ["withdrawnApprovedAt"]),

  // BNH-39: full audit trail + revert log. Every approve/revoke/reweight/unlearn
  // is recorded so the admin can see (and undo) what changed the Brain.
  brainAuditLog: defineTable({
    action: v.union(
      v.literal("ingest"),
      v.literal("approve"),
      v.literal("reject"),
      v.literal("revoke"),
      v.literal("reweight"),
      v.literal("revert"),
      // Confirmed erasure evidence (CAP-10). `revoke` is intent only; these
      // two record the outcome of the confirmed-erasure action.
      v.literal("unlearn_confirmed"),
      v.literal("unlearn_failed"),
      // 2026-11-17 widen (edit after approval): an Admin changed an imported
      // PD's writer or science code on Import, and its Brain copy followed.
      v.literal("relabel"),
      // 2026-11-18 (fourth) widen: the serving search index moved (cutover
      // or rollback), or the old index's drop started. No `sourceId`.
      v.literal("switch_index"),
      // Final review widen: an Admin kept a copy the old-page send back left
      // approved (removing one is a `revoke`).
      v.literal("keep_old_page_copy")
    ),
    sourceId: v.optional(v.id("brainSources")),
    feedbackId: v.optional(v.id("brainFeedbackQueue")),
    actorId: v.string(),
    reason: v.optional(v.string()),
    revertOf: v.optional(v.id("brainAuditLog")),
    at: v.number(),
  })
    .index("by_source", ["sourceId"])
    // Approval-time lookup for the distillation stream: the audit row is the
    // only record of WHEN feedback was decided (the queue row has no
    // reviewedAt), and freshness must key off approval, not submission.
    .index("by_feedbackId", ["feedbackId"])
    .index("by_at", ["at"]),

  // ─── Learning loop: distilled human-feedback digests injected into agents ───
  // Written by the scheduled summarization action (convex/ai/learning.ts). The
  // newest row per kind is the active digest; older rows are kept as an audit
  // trail of exactly what the system "learned" and when.
  // Edit-mining events from section-by-section drafting: what the model
  // drafted vs what the writer approved (after editing), plus the one-shot
  // ghost's take on the same section for contrast. Distilled into the
  // draft_style digest — a continuous learning loop that needs no manual
  // scoring: every iterative session contributes automatically.
  proposalWordingEditEvents: defineTable({
    projectId: v.id("projects"),
    reportId: v.id("reports"),
    proposalId: v.id("chatProposals"),
    userId: v.id("users"),
    originalText: v.string(),
    editedText: v.string(),
    createdAt: v.number(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_userId", ["userId"])
    // Phase C (W3): deleting a conversation deletes its cards' edit events.
    .index("by_proposalId", ["proposalId"]),

  sectionEditEvents: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    section: v.union(v.literal("s242"), v.literal("s244"), v.literal("s246")),
    draftText: v.string(), // model's draft (capped)
    approvedText: v.string(), // writer-approved text (capped)
    ghostText: v.optional(v.string()), // one-shot ghost's same section (capped)
    /** 0..1 — rough share of the draft the writer changed (word-level). */
    editRatio: v.number(),
    userId: v.optional(v.id("users")),
    createdAt: v.number(),
  })
    .index("by_generationId", ["generationId"])
    .index("by_projectId", ["projectId"])
    // 2026-10-27 (Phase E, E1a): a writer's own section edits, newest first.
    .index("by_userId_and_createdAt", ["userId", "createdAt"]),

  // 2026-10-27 (Phase E, E1a; part 5 of the first 2026-10-26 entry): a
  // writer's saved preferences, private to that writer (convex/writerMemory.ts).
  // No project, company or draft id: the style-only check keeps project
  // facts out (convex/lib/preferenceCheck.ts).
  writerMemories: defineTable({
    userId: v.id("users"),
    /** At most 160 characters; "" once a dismissed text is cleared after 90 days. */
    text: v.string(),
    /** The folded text, so the same preference is never suggested twice. */
    textKey: v.string(),
    // "cleared": dismissed more than 90 days ago, text gone, key kept (review:
    // a cleared row leaves the cleanup's range).
    state: v.union(v.literal("suggested"), v.literal("on"), v.literal("off"), v.literal("dismissed"), v.literal("cleared")),
    origin: v.union(v.literal("suggested"), v.literal("written")),
    /** How many of the writer's own signals backed a suggestion. */
    support: v.optional(v.number()),
    /** How many request texts a suggestion keeps while it is open. */
    sourceCount: v.optional(v.number()),
    /** The text key the model's style-only check passed. */
    checkedTextKey: v.optional(v.string()),
    createdAt: v.number(),
    decidedAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_userId_and_state", ["userId", "state"])
    .index("by_userId_and_textKey", ["userId", "textKey"])
    .index("by_state_and_decidedAt", ["state", "decidedAt"]),

  // An open suggestion's whole request, masked, so approval can check it
  // again; deleted on the writer's decision and with each project.
  writerMemorySources: defineTable({
    memoryId: v.id("writerMemories"),
    userId: v.id("users"),
    projectId: v.id("projects"),
    /** The signal: a learning signal, a chat card rewording, a section edit or a chat message. */
    ref: v.string(),
    text: v.string(),
    /** The company the text came from (its client key), for the vocabulary rule. */
    company: v.string(),
  })
    .index("by_memoryId", ["memoryId"])
    .index("by_projectId", ["projectId"]),

  // One suggestion run per writer at a time, and when the last one ran.
  writerMemoryRuns: defineTable({
    userId: v.id("users"),
    leaseUntil: v.number(),
    /** The run holding the lease (review: an older run never clears a newer one's). */
    leaseId: v.optional(v.string()),
    /** When a run last answered (the sign-off run waits a day after it). */
    lastRunAt: v.optional(v.number()),
    /** The newest signal a run that answered read; moves only then (review). */
    cursorAt: v.optional(v.number()),
  }).index("by_userId", ["userId"]),

  // 2026-10-26 (Phase E, E2b): Step-by-step choices and reviewer outcomes
  // as learning signals, one masked copy per source row (convex/learningSignals.ts).
  // The rows themselves are never changed; a signal goes with its project.
  learningSignals: defineTable({
    kind: v.union(
      v.literal("seed_rewording"),
      v.literal("seed_feedback"),
      v.literal("seed_choices"),
      v.literal("review_decision"),
      v.literal("review_comment")
    ),
    /** The row it was made from, so it is made once and replaced with it. */
    sourceKey: v.string(),
    projectId: v.id("projects"),
    generationId: v.optional(v.id("generations")),
    /** Who acted: the writer, the requester, the reviewer or the commenter. */
    producerId: v.id("users"),
    /** Masked: the names the app knows are placeholders, the record's names removed. */
    payload: v.object({
      roleId: v.optional(v.string()),
      before: v.optional(v.string()),
      after: v.optional(v.string()),
      instruction: v.optional(v.string()),
      about: v.optional(v.string()),
      note: v.optional(v.string()),
      decision: v.optional(v.union(v.literal("approve"), v.literal("return"))),
      tags: v.optional(v.array(v.object({ tag: v.string(), offered: v.number(), chosen: v.number() }))),
      newIdeas: v.optional(v.number()),
      skipped: v.optional(v.number()),
    }),
    at: v.number(),
  })
    .index("by_sourceKey", ["sourceKey"])
    .index("by_kind_and_at", ["kind", "at"])
    .index("by_producerId_and_at", ["producerId", "at"])
    .index("by_projectId", ["projectId"]),

  // When the learning signals last changed (one row). A signal written with
  // an old time (the one-off pass) or removed moves it, so the next style
  // build is not taken for unchanged inputs (E2b review).
  learningSignalChanges: defineTable({
    key: v.literal("signals"),
    at: v.number(),
  }).index("by_key", ["key"]),

  learningDigests: defineTable({
    kind: v.union(v.literal("qa_calibration"), v.literal("draft_style")),
    admission: v.optional(admissionValidator), // absent on historical candidates
    content: v.string(), // immutable candidate prompt block
    sourceCount: v.number(), // feedback rows that informed this digest
    feedbackCutoff: v.number(), // newest feedback updatedAt included
    model: v.string(), // model that produced the digest
    createdAt: v.number(),
    // 2026-10-26 widen (Phase E, E2a): the learning revision (the latest
    // feedback withdrawal) the build read, so a rebuild after a withdrawal
    // is not taken for unchanged inputs. Absent on older candidates (0).
    learningRevision: v.optional(v.number()),
    // Per-writer flavor Phase B prep. Global publication rejects these rows
    // until per-writer activation semantics are separately approved.
    userId: v.optional(v.id("users")),
  })
    .index("by_kind", ["kind"])
    .index("by_kind_and_userId", ["kind", "userId"]),

  // Latest operational outcome per global kind, separate from immutable candidates.
  learningDigestAttempts: defineTable({
    kind: v.union(v.literal("qa_calibration"), v.literal("draft_style")),
    attemptedAt: v.number(),
    outcome: attemptOutcomeValidator,
    admission: admissionValidator,
  }).index("by_kind", ["kind"]),

  // Append-only publication ledger. Automatic distillation only creates
  // immutable candidates; an authorized administrator explicitly selects the
  // one that may affect prompts. Selecting an older digest is a rollback and
  // selecting null is the operational kill switch.
  learningDigestSelections: defineTable({
    kind: v.union(v.literal("qa_calibration"), v.literal("draft_style")),
    selectedDigestId: v.union(v.id("learningDigests"), v.null()),
    previousSelectionId: v.optional(v.id("learningDigestSelections")),
    actorKind: v.union(v.literal("system"), v.literal("user")),
    actorUserId: v.optional(v.id("users")),
    action: v.union(
      v.literal("compatibility_freeze"),
      v.literal("select"),
      v.literal("disable"),
      // 2026-10-26 widen (Phase E, E2a): turned off because a Brain source
      // the published set drew on was removed.
      v.literal("source_withdrawn")
    ),
    reason: v.optional(v.string()),
    selectedAt: v.number(),
  }).index("by_kind", ["kind"]),

  // ─── Per-writer flavor (Phase A): persistent custom writing instructions ───
  // One row per user; injected into the section-drafting prompts
  // (convex/ai/pipeline.ts). Never overrides CRA structure or length budgets.
  // 2026-08-24 widen (PSOS-49): optional styleOverrides — per-category waivers
  // of the default house-style rules (shared/styleOverrides.ts). A waived
  // category means the writer's own instructions govern that area (rule text
  // omitted from prompts, scrub/QA scans skipped). Legacy rows without the
  // field normalize to all-false, i.e. the pre-override behavior. Only takes
  // effect while `enabled` is true.
  writerProfiles: defineTable({
    userId: v.id("users"),
    customInstructions: v.string(),
    enabled: v.boolean(),
    styleOverrides: v.optional(styleOverridesValidator),
    // Story 2 (CAP-5): custom section generation order, stored as sent
    // (trimmed) and validated on read (convex/lib/orderedChain.ts
    // resolveBuildOrder); an invalid order falls back to 242 → 244 → 246.
    buildOrder: v.optional(v.array(v.string())),
    // Story 2 (CAP-9): per-paragraph / per-section Self-check rules.
    selfCheckRules: v.optional(v.array(selfCheckRuleValidator)),
    // Round 2 (I2): the stored "What they cover" analysis of the saved
    // instructions. Written only for the text whose hash it carries and
    // cleared whenever the instructions change, so it is never stale.
    coverage: v.optional(writerCoverageValidator),
    updatedBy: v.id("users"),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_userId", ["userId"]),

  // Round 2 (I2, decision 58): Writing preferences Preview samples. Keyed by
  // a hash of everything that shapes the sample, so a repeat view makes no
  // model call. The house-style sample is shared (no userId); requestedBy
  // counts toward the requester's daily cap.
  writerStylePreviews: defineTable({
    userId: v.optional(v.id("users")),
    requestedBy: v.id("users"),
    variant: v.union(v.literal("house"), v.literal("preferences")),
    inputsHash: v.string(),
    paragraphs: v.array(v.string()),
    model: v.string(),
    createdAt: v.number(),
  })
    .index("by_userId_and_variant", ["userId", "variant"])
    .index("by_inputsHash", ["inputsHash"])
    .index("by_requestedBy_and_createdAt", ["requestedBy", "createdAt"]),

  // ─── Jul 17: in-app changelog ──────────────────────────────────────────────
  // Dated entries so non-early-adopter writers can see what changed since they
  // last looked. Authored by admins (AI-drafted from commits is fine —
  // authorship happens outside the app; this is just storage + display).
  changelogEntries: defineTable({
    title: v.string(),
    // Markdown body: features + fixes for the release.
    body: v.string(),
    kind: v.union(v.literal("feature"), v.literal("fix"), v.literal("mixed")),
    publishedAt: v.number(),
    // Admin-authored entries carry the author; pipeline entries don't.
    createdBy: v.optional(v.id("users")),
    // Jul 20 pipeline: one auto entry per work day ("2026-07-19"). Re-running
    // the pipeline for a day replaces its entry instead of duplicating, and
    // commitHashes records exactly which commits the summary covers.
    workDay: v.optional(v.string()),
    commitHashes: v.optional(v.array(v.string())),
  })
    .index("by_publishedAt", ["publishedAt"])
    .index("by_workDay", ["workDay"]),

  // Per-user read watermark for the changelog badge.
  changelogReads: defineTable({
    userId: v.id("users"),
    lastSeenAt: v.number(),
  }).index("by_userId", ["userId"]),

  // Workspace dashboard preview pilot: one row per user, admin-managed.
  // Fail-closed — a user without an enabled row never sees the preview, and
  // the global "workspace.dashboard.v1.enabled" appSettings master switch
  // must also be on. Never store this allowlist inside appSettings.
  workspaceDashboardAccess: defineTable({
    userId: v.id("users"),
    enabled: v.boolean(),
    updatedBy: v.id("users"),
    updatedAt: v.number(),
    // Optimistic-concurrency version for public admin mutations. Optional so
    // pre-versioning rows stay valid; treated as 0 when absent.
    version: v.optional(v.number()),
  }).index("by_userId", ["userId"]),

  // Append-only audit trail for workspace dashboard rollout configuration
  // changes (master switch + per-user access). Rows are never patched or
  // deleted — duplicate-row repair on the config tables never touches this
  // history.
  workspaceDashboardRolloutEvents: defineTable({
    actorId: v.id("users"),
    scope: v.union(v.literal("master"), v.literal("user_access")),
    targetUserId: v.optional(v.id("users")),
    enabled: v.boolean(),
    previousEnabled: v.optional(v.boolean()),
    via: v.union(v.literal("public"), v.literal("internal")),
    occurredAt: v.number(),
  })
    .index("by_occurredAt", ["occurredAt"])
    .index("by_targetUserId_and_occurredAt", ["targetUserId", "occurredAt"]),

  // ─── BNH-17: OneDrive bulk ingestion (staging, human-in-the-loop) ─────────
  // The client's historical corpus lives in OneDrive under
  // `Applications/<Client>/<Fiscal year>/…` — PDs as Word docs in one of ~4
  // submission folders, interview transcripts under `WIP/Technical/Audio`
  // (Jun 19 meeting). The Graph delta sync discovers files into
  // ingestionItems; NOTHING reaches the Brain from here without an explicit
  // admin approval (the Brain is sacred — same gate as brainSources).
  //
  // Item lifecycle: discovered → fetched → extracted → pending_review →
  // approved | rejected, with `failed` for fetch/extract errors. Admins can
  // move non-approved rows to `deleted`; that queue action is reversible and
  // never deletes the OneDrive original. Approval creates a brainSources row
  // (already approved) and links it back.

  // Singleton delta cursor for the Graph sync ("key" is always "onedrive").
  // `nextLink` checkpoints a partially walked delta feed so a large initial
  // crawl resumes mid-walk instead of replaying from the last deltaLink.
  oneDriveSyncState: defineTable({
    key: v.string(),
    deltaLink: v.optional(v.string()),
    nextLink: v.optional(v.string()),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // One row per sync run — the admin-visible sync log.
  oneDriveSyncRuns: defineTable({
    status: v.union(
      v.literal("running"),
      v.literal("completed"),
      v.literal("failed")
    ),
    triggeredBy: v.string(),
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
    error: v.optional(v.string()),
    discovered: v.number(), // new/changed files seen this run
    processed: v.number(), // fetched + extracted this run
    skipped: v.number(), // unsupported type / too large / folder
    // Heartbeat patched on every progress update — the stale-run guard keys
    // off this (not startedAt) so healthy long continuation chains aren't
    // treated as crashed.
    lastProgressAt: v.optional(v.number()),
    // 2026-11-12: the Import batch this run's files arrive in (startSync
    // makes one). Runs from before have none; the History tab lists those
    // from this table.
    batchId: v.optional(v.id("importBatches")),
  }).index("by_startedAt", ["startedAt"]),

  // 2026-11-17 (Approve on Import, docs/product-domain.md): one row per
  // approval an Admin starts, "Approve N ready" on a company or Approve on
  // selected files. A scheduled chain (ingestion.runApproval) approves its
  // files one mutation each and moves the counters, which the page shows.
  // Safe to run again: a file already approved is counted, never made twice.
  importApprovals: defineTable({
    startedBy: v.id("users"),
    startedAt: v.number(),
    updatedAt: v.number(),
    // "company": the ready files of one company band on To review, found a
    // page at a time (`cursor`, then `paged`). "files": files a person picked.
    scope: v.union(v.literal("company"), v.literal("files")),
    companyKey: v.optional(v.string()),
    companyName: v.optional(v.string()),
    cursor: v.optional(v.string()),
    paged: v.optional(v.boolean()),
    // Files listed in it so far (the next file's position).
    listed: v.optional(v.number()),
    status: v.union(v.literal("running"), v.literal("done"), v.literal("stopped")),
    // Files in the approval (a company's ready count when it started, until
    // its pages are read), files looked at, approved and left on To review.
    total: v.number(),
    done: v.number(),
    approved: v.number(),
    refused: v.number(),
    // The person closed its line on the page.
    dismissedAt: v.optional(v.number()),
  })
    .index("by_startedBy_and_startedAt", ["startedBy", "startedAt"])
    // Approvals still running, for every Admin's approval line.
    .index("by_status_and_startedAt", ["status", "startedAt"])
    .index("by_scope_and_companyKey_and_status", ["scope", "companyKey", "status"]),

  // 2026-11-17: the files of one approval, in order, with what became of each.
  importApprovalFiles: defineTable({
    approvalId: v.id("importApprovals"),
    itemId: v.id("ingestionItems"),
    position: v.number(),
    state: v.union(v.literal("waiting"), v.literal("approved"), v.literal("already"), v.literal("refused")),
    reason: v.optional(approveRefusalValidator),
    // Plain words beside the reason ("merged into Halden Foods").
    detail: v.optional(v.string()),
    name: v.string(),
  })
    .index("by_approvalId_and_state_and_position", ["approvalId", "state", "position"])
    .index("by_approvalId_and_itemId", ["approvalId", "itemId"])
    // 2026-11-19 (Greptile on PR #46): Send back reads the approvals a file
    // still waits in by the file, not from a bounded list of running ones.
    .index("by_itemId_and_state", ["itemId", "state"]),

  // 2026-11-17 (Send back to review, edit after approval;
  // docs/product-domain.md): one row for every Send back and every edit an
  // Admin made to an approved Import file, append only. An edit lists each
  // field it changed with the value before and after (a writer or reviewer
  // by its pdWriters id, with its label as it was then). A Send back says
  // what became of the company file (removed, or already gone) and of the
  // Brain copy (revoked, only this file unlinked, already removed from the
  // Brain before, or none).
  importFileEvents: defineTable({
    itemId: v.id("ingestionItems"),
    // 2026-11-18 (second) widen: "reopen_brain_check", a final PD kept out
    // of the Brain that an Admin put back in Brain check.
    // 2026-12-01 widen: "promote_draft", an Admin confirmed an orphan W/R draft as Final PD.
    action: v.union(
      v.literal("edit"),
      v.literal("send_back"),
      v.literal("reopen_brain_check"),
      v.literal("promote_draft")
    ),
    userId: v.id("users"),
    at: v.number(),
    changes: v.optional(
      v.array(
        v.object({
          field: v.union(
            v.literal("writer"),
            v.literal("reviewer"),
            v.literal("scienceCode"),
            v.literal("pdTitle"),
            v.literal("craReviewed")
          ),
          before: v.optional(v.string()),
          after: v.optional(v.string()),
          beforeLabel: v.optional(v.string()),
          afterLabel: v.optional(v.string()),
        })
      )
    ),
    companyFileId: v.optional(v.id("companyFiles")),
    companyFile: v.optional(v.union(v.literal("removed"), v.literal("gone"), v.literal("updated"))),
    brainSourceId: v.optional(v.id("brainSources")),
    brain: v.optional(
      v.union(
        v.literal("revoked"),
        v.literal("unlinked"),
        v.literal("already_removed"),
        v.literal("relabeled"),
        v.literal("reembedded"),
        v.literal("none")
      )
    ),
  }).index("by_itemId_and_at", ["itemId", "at"]),

  // 2026-11-12 (Import page, adding files): one row per batch of files that
  // arrived together, for the History tab and the status line under the
  // toolbar. `source`: "page" (dropped on the Import page or Add files; the
  // signed-in admin is `addedBy`), "uploader" (the client uploader, which
  // sends no person or batch: files that arrive within a quiet gap of each
  // other are one batch) or "onedrive" (one OneDrive sync run). Counters move
  // as files arrive and are read; nothing here touches the Brain.
  importBatches: defineTable({
    source: v.union(v.literal("page"), v.literal("uploader"), v.literal("onedrive")),
    addedBy: v.optional(v.id("users")),
    startedAt: v.number(),
    // When the last file arrived (or the browser last reported).
    lastFileAt: v.number(),
    // Page only: the files the browser is sending (after leaving out those
    // already here), and whether it has finished sending them.
    toSend: v.optional(v.number()),
    sendingDone: v.optional(v.boolean()),
    // Files staged: new, or changed, so they are read again.
    added: v.number(),
    // Files skipped because the same file is already in Import.
    alreadyHere: v.number(),
    // Page only: files the browser could not send.
    failed: v.number(),
    // Of `added`, how many have finished being read, and how many of those could not be read.
    read: v.number(),
    couldNotRead: v.number(),
    lastReadAt: v.optional(v.number()),
    // 2026-12-10 widen (Import at real scale): files the browser or the
    // uploader did not take in (wrong type, too large, could not be sent),
    // each listed in importSkips. Absent means none.
    skipped: v.optional(v.number()),
    // 2026-12-10 widen: the run id the desktop uploader names its run with,
    // so its files join one batch however long the run takes.
    batchKey: v.optional(v.string()),
  })
    .index("by_startedAt", ["startedAt"])
    .index("by_lastFileAt", ["lastFileAt"])
    .index("by_source_and_lastFileAt", ["source", "lastFileAt"])
    .index("by_source_and_batchKey", ["source", "batchKey"]),

  // 2026-12-10 (Import at real scale): a company-year pairing group waiting
  // for its recheck after files in it were read. Reads finishing close
  // together share one recheck instead of each re-reading the whole group
  // (ingestion.schedulePairRecheck); recomputePairs removes the row.
  importPairRechecks: defineTable({
    groupKey: v.string(),
    dueAt: v.number(),
  }).index("by_groupKey", ["groupKey"]),

  // 2026-12-10 (Import at real scale): one row per file the Import page or
  // the desktop uploader did not take in, with why, so nothing goes missing
  // without a reason. Written by ingestion.recordImportSkips and the
  // uploader's /ingestion/skips route; read by ingestion.importSkips.
  importSkips: defineTable({
    batchId: v.id("importBatches"),
    path: v.string(),
    name: v.string(),
    extension: v.string(),
    size: v.optional(v.number()),
    reason: v.union(
      v.literal("file_type"),
      v.literal("too_large"),
      v.literal("empty"),
      v.literal("junk"),
      v.literal("unreadable"),
      v.literal("upload_failed"),
      v.literal("refused"),
      v.literal("in_deleted"),
      v.literal("excluded_folder"),
      v.literal("read_failed")
    ),
    detail: v.optional(v.string()),
    itemId: v.optional(v.id("ingestionItems")),
    createdAt: v.number(),
    // 2026-12-10 widen (Import fix round 1): the source of the batch that
    // last left this file out ("page" or "uploader"). One row is kept per
    // source and path: a later skip of the same file updates it. Rows from
    // before have none and are left as they are.
    source: v.optional(v.union(v.literal("page"), v.literal("uploader"), v.literal("onedrive"))),
  })
    .index("by_batchId", ["batchId"])
    .index("by_source_and_path", ["source", "path"]),

  // 2026-12-10 (Import fix round 1): how many of a batch's files finished
  // being read, kept in a few rows per batch (shards) instead of on the
  // importBatches row, so reads finishing at once (thousands in one run) do
  // not all write the same row. A batch's read count is its row's own (from
  // before) plus its shards'. Written by ingestion.finishBatchRead; read by
  // importActivity and importHistory.
  importBatchReadCounts: defineTable({
    batchId: v.id("importBatches"),
    shard: v.number(),
    read: v.number(),
    couldNotRead: v.number(),
    lastReadAt: v.number(),
  }).index("by_batchId_and_shard", ["batchId", "shard"]),

  ingestionItems: defineTable({
    driveItemId: v.string(), // Graph item id — stable upsert key
    path: v.string(), // human-readable path under the sync root
    name: v.string(),
    // Inferred from `<root>/<Client>/<Fiscal year>/…` folder convention.
    clientName: v.optional(v.string()),
    fiscalYearLabel: v.optional(v.string()), // folder name, e.g. "2025 - Dec 31"
    fiscalYear: v.optional(v.number()),
    docKind: v.union(
      v.literal("pd"), // Word doc in a Submitted/To be submitted folder
      v.literal("transcript"), // under WIP/Technical/Audio
      v.literal("supporting"),
      v.literal("unknown")
    ),
    size: v.number(),
    lastModifiedAt: v.number(),
    contentHash: v.string(), // Graph quickXorHash, else sha256 of bytes
    storageId: v.optional(v.id("_storage")), // original bytes once fetched
    // Short extract preview for list/detail UI. New writes store preview text
    // in ingestionItemTexts (by_itemId) and record textLength here so
    // ingestionItems rows stay small when scanning stats or queues.
    text: v.optional(v.string()),
    textLength: v.optional(v.number()),
    textStorageId: v.optional(v.id("_storage")),
    extractNote: v.optional(v.string()), // e.g. "pdf — text extraction pending"
    status: v.union(
      v.literal("discovered"),
      v.literal("fetched"),
      v.literal("pending_review"), // extracted, waiting on the admin
      v.literal("approved"),
      v.literal("rejected"),
      v.literal("failed"),
      v.literal("deleted")
    ),
    error: v.optional(v.string()),
    // Pair bookkeeping per client+fiscal-year group. Gaps are a feature, not
    // an error — "we need to get the transcript for this one" (Jun 19).
    // `${companyKey}::${fiscalYear}` since 2026-11-11 ("?" for a missing
    // part; lib/ingestionClassify.ts pairGroupKeyFor). Rows staged before
    // carry main's `${clientName}::${fiscalYearLabel}` until their next write
    // or ingestion.backfillIngestionLabels.
    pairGroupKey: v.string(),
    pairStatus: v.optional(
      v.union(
        v.literal("paired"),
        v.literal("missing_transcript"), // PD with no transcript in group
        v.literal("missing_pd"), // transcript with no PD in group
        v.literal("ambiguous_pd") // >1 PD candidate — admin picks one
      )
    ),
    brainSourceId: v.optional(v.id("brainSources")), // set on approve
    reviewedBy: v.optional(v.string()),
    reviewedAt: v.optional(v.number()),
    reviewNote: v.optional(v.string()),
    // 2026-08-18 amendment — historical projects ported from ingestion.
    // Navigational association only (like projects.sourceProjectId); widen
    // fields, no backfill. Set by ingestionPort.portItemToProject. Indexed
    // since story 0 (AD-19) so project deletion can detach it without a scan.
    portedProjectId: v.optional(v.id("projects")),
    portedDocumentId: v.optional(v.id("projectDocuments")),
    portedAt: v.optional(v.number()),
    portedBy: v.optional(v.string()),
    // Soft deletion keeps review decisions reversible and auditable. Only
    // terminal queue states can be removed; approved Brain sources are
    // governed from the Brain admin instead.
    deletedFromStatus: v.optional(
      v.union(
        v.literal("pending_review"),
        v.literal("rejected"),
        v.literal("failed")
      )
    ),
    deletedBy: v.optional(v.string()),
    deletedAt: v.optional(v.number()),
    // 2026-11-11 widen (Import sheet, labels): what classify works out from
    // the item's path and file name (convex/lib/ingestionClassify.ts).
    // Refreshed whenever the stored path is written; absent on rows from
    // before the change until ingestion.backfillIngestionLabels runs.
    // `docKind` above still drives pairing and approval; since phase 2 every
    // write sets it from `category` (convex/lib/ingestionSheet.ts).
    category: v.optional(ingestionCategoryValidator),
    companyKey: v.optional(v.string()), // dashboardCompanyKey(client folder)
    // UTC, from the fiscal year label; a final PD's file name date fills in
    // a day the label left out.
    fiscalYearEnd: v.optional(v.number()),
    // true: neither gave the day, so the month's last day (or Dec 31) was assumed
    fiscalYearEndAssumed: v.optional(v.boolean()),
    // From the file name ("04 Client 2025-03-31 T2.DW.PN Title") of a final
    // PD, or of a draft or review copy whose name carries a version token.
    // Initials are never an Owner or a user link. Since 2026-11-16 the
    // writer's initials pick the file's writer (writerId, below).
    pdNumber: v.optional(v.string()),
    versionCode: v.optional(pdVersionCodeValidator),
    versionNumber: v.optional(v.number()),
    writerInitials: v.optional(v.string()),
    reviewerInitials: v.optional(v.string()),
    // 2026-11-23 widen: slot 2 lowercase reviewer initials (".mo" = review in
    // progress), slot 3 accepted client edits, slot 4 financial reviewer.
    reviewerInProgress: v.optional(v.boolean()),
    clientInitials: v.optional(v.string()),
    financialInitials: v.optional(v.string()),
    // 2026-11-17 widen: every initials group of a version token with three
    // to six groups ("T0.DW.PN.KT"), kept alongside the unpacked positional slots.
    initialsGroups: v.optional(v.array(v.string())),
    // 2026-11-24 widen: optional additional co-writer and extra client initials
    // assigned manually on Import (primary writerInitials/reviewerInitials stay
    // singular for writer ranking and Brain retiering).
    coWriterInitials: v.optional(v.array(v.string())),
    extraClientInitials: v.optional(v.array(v.string())),
    pdTitle: v.optional(v.string()),
    // 2026-12-01 widen: cross-category PD workflow chain key
    // (`${companyKey}::${fiscalYear}::${pdNumber}`), normalized extracted-text
    // hash (detects identical-text R3/T0 copies whose zip bytes differ only by
    // SharePoint customXml GUIDs), explicit orphan-draft promotion override,
    // OOXML review/comment counts, and legal claimant from CRA Section A.
    versionChainKey: v.optional(v.string()),
    extractedTextHash: v.optional(v.string()),
    promotedFromDraft: v.optional(v.boolean()),
    trackChangeCount: v.optional(v.number()),
    commentCount: v.optional(v.number()),
    documentClaimantName: v.optional(v.string()),
    // 2026-11-11 widen (Import sheet, phase 2). Worked out on every write by
    // convex/lib/ingestionSheet.ts settleItem; absent on rows not written
    // since, until ingestion.backfillIngestionLabels runs. A row with no
    // sheetTab is not on the sheet and not in importCompanies.
    // review: discovered, fetched, pending_review, failed; approved;
    // deleted: rejected, deleted.
    sheetTab: v.optional(sheetTabValidator),
    // Review tab only: true when checkReasons is not empty.
    needsCheck: v.optional(v.boolean()),
    checkReasons: v.optional(v.array(checkReasonValidator)),
    // Order inside a category section: PD number, version, then name for
    // final PDs, drafts and review copies; the lower-cased name otherwise.
    sortKey: v.optional(v.string()),
    // Set by a person on the sheet (ingestion.setSheetLabels), or since
    // 2026-11-12 taken from the writer a person said the file name's
    // initials stand for. Since 2026-11-16 the label of `writerId` below.
    writerName: v.optional(v.string()),
    // 2026-11-12 widen: where writerName came from. Absent on names set
    // before (a person's: editedLabels has "writerName").
    writerNameSource: v.optional(writerNameSourceValidator),
    // 2026-11-16 widen (writers from initials): the writer the file points
    // at (pdWriters). Filled by the check on the file name's initials only
    // while the file has no writer, then frozen: it moves only on a
    // firm-wide pick (and its Undo) or a person setting it on the file.
    // writerName stays as the writer's label when it was written, for the
    // old page and approval (an approved file's stored name is never
    // rewritten); the sheet shows the writer's label as it is now. Absent
    // on rows not written since, until ingestion.backfillImportWriters runs.
    writerId: v.optional(v.id("pdWriters")),
    // 2026-11-16 widen: on a file that follows a person's firm-wide pick
    // (writerNameSource "pick"), the writer it had before the pick (all
    // three absent: it had none), so the pick's Undo puts back exactly that.
    // Absent on every other file.
    writerBeforePick: v.optional(
      v.object({
        writerId: v.optional(v.id("pdWriters")),
        writerName: v.optional(v.string()),
        writerNameSource: v.optional(writerNameSourceValidator),
      })
    ),
    // 2026-11-17 widen (reviewers from the file name): the writer
    // (pdWriters) who reviewed the PD, from reviewerInitials by the same
    // check as the writer and the same freeze rule: filled only while the
    // file has no reviewer, then it moves only on a firm-wide pick for the
    // initials (and its Undo), an Admin's Link or Unlink (which change the
    // writer's account, never the file's reviewer) or a person setting it
    // on the file. No stored name: the sheet shows the writer's label as it
    // is now. Final PDs, drafts and review copies only. A missing reviewer
    // is never a check reason.
    reviewerId: v.optional(v.id("pdWriters")),
    // Where reviewerId came from, as writerNameSource: "person", "initials"
    // or "pick". Absent with no reviewer, but "person" with no reviewerId
    // when a person chose "No reviewer" (2026-11-17 fifth, edit after
    // approval): its reviewer initials never fill it again.
    reviewerSource: v.optional(writerNameSourceValidator),
    // On a file whose reviewer follows a pick (reviewerSource "pick"), the
    // reviewer it had before it (both absent: none), so the pick's Undo puts
    // back exactly that. Absent on every other file.
    reviewerBeforePick: v.optional(
      v.object({
        reviewerId: v.optional(v.id("pdWriters")),
        reviewerSource: v.optional(writerNameSourceValidator),
      })
    ),
    // 2026-11-17 widen: an Admin marked this final PD "Reviewed by CRA"
    // (ingestion.setCraReviewed), by hand only, never by AI. Who and when
    // with it. Set on final PDs only; like the science code it stays stored
    // when a file is moved to another category and shows again when it is
    // moved back, but only a final PD shows it.
    // Never written into any craOutcome field, which steers retrieval.
    craReviewed: v.optional(v.boolean()),
    craReviewedBy: v.optional(v.id("users")),
    craReviewedAt: v.optional(v.number()),
    // A code from shared/craScienceCodes.ts: read from a final PD's text
    // ("document") or set by a person ("person"). Source is absent with no code.
    scienceCode: v.optional(v.string()),
    scienceCodeSource: v.optional(scienceCodeSourceValidator),
    // 2026-11-16 widen (writers from initials): the distinct names that
    // follow a writer cue ("Prepared by Dana Whitlock") in the file's full
    // text, at most 5 (shared/writerNameFromText.ts), read by the
    // extraction or by ingestion.backfillDocumentWriterNames. [] when the
    // text names no one; absent when the text has not been read for them.
    // The one that matches the file's writer initials names a past writer
    // the check made (convex/lib/teamRoster.ts nameWriterFromDocument).
    documentWriterNames: v.optional(v.array(v.string())),
    // 2026-11-24 widen: distinct client-side technical contact names extracted
    // from CRA Schedule 60 Section C (lines 254, 256, 260/261 table; shared/pdSectionC.ts),
    // with Track Changes and Comments sources reserved for future XML parsing.
    // [] when text was read and found no contacts; absent until extracted.
    documentClientNames: v.optional(v.array(documentClientNameValidator)),
    // The labels a person set. A move or a new copy on the drive keeps
    // these instead of what the new path says.
    editedLabels: v.optional(v.array(editableLabelValidator)),
    // 2026-11-12 (Import page, adding files). The section a file shows in on
    // the sheet: its category, or "unknown" (Not sorted yet) while it is
    // being read. Worked out on every write (settleItem).
    sheetSection: v.optional(ingestionCategoryValidator),
    // New: true from when the file arrives (new, or new bytes) until
    // ingestion.clearExpiredNew clears it 24 hours after `arrivedAt`.
    isNew: v.optional(v.boolean()),
    arrivedAt: v.optional(v.number()),
    // The batch the file last arrived in (importBatches), and whether that
    // batch still waits for this file's reading to count it as read.
    batchId: v.optional(v.id("importBatches")),
    batchReadPending: v.optional(v.boolean()),
    // 2026-11-17 widen (Approve on Import, docs/product-domain.md): the
    // company file an approval made from this file (companyFiles), so the
    // Approved tab links to it and Send back (a later change) removes it.
    // Absent on files approved on the old page before this change.
    companyFileId: v.optional(v.id("companyFiles")),
    // 2026-11-17 widen: a final PD's Brain check, the person's look at its
    // scrubbed Brain copy before one is made. "waiting" from its approval
    // until an Admin adds it (brainSourceId is set) or keeps it out.
    // Absent on every other file, and on final PDs approved before.
    brainCheck: v.optional(v.union(v.literal("waiting"), v.literal("added"), v.literal("kept_out"))),
    brainCheckedBy: v.optional(v.id("users")),
    brainCheckedAt: v.optional(v.number()),
    // 2026-11-18 (second) widen (Brain check order): set only while
    // brainCheck is "waiting", by patchItem, cleared otherwise.
    // brainCheckYearRank is minus the fiscal year (newest first), 0 for a
    // PD with no fiscal year (last). brainCheckWriterRank is minus the
    // writer's weight times 1000, rounded (highest weight first;
    // shared/writerWeight.ts), and is absent on a PD of the last three
    // fiscal years: the Brain check lists those first, then the rest by
    // writer weight. The New Year cron writes them again.
    brainCheckYearRank: v.optional(v.number()),
    brainCheckWriterRank: v.optional(v.number()),
    // 2026-11-17 widen: true when the extraction cut the file's text at the
    // import's limit, so the import does not hold its whole text. Set by
    // every extraction; absent on rows read before, which fall back to the
    // words the extraction left in extractNote (ingestion.importTextCut)
    // and store this field at their approval.
    textCut: v.optional(v.boolean()),
    // 2026-11-17 widen (Send back to review): the Admin who last sent this
    // file back from Approved to To review, and when. The full record of
    // every Send back and edit after approval is importFileEvents.
    sentBackBy: v.optional(v.id("users")),
    sentBackAt: v.optional(v.number()),
    // 2026-12-10 widen (Import at real scale): the scheduled read of a
    // "fetched" file, so the stuck-read sweep (ingestion.reapStuckReads)
    // knows when it ended without a result, and when the sweep already sent
    // it back to be read once.
    readJobId: v.optional(v.id("_scheduled_functions")),
    readRetriedAt: v.optional(v.number()),
    // 2026-12-10 widen (Import fix round 1): an approved file whose bytes
    // changed on the drive keeps its approved bytes and is flagged
    // (extractNote). These are the size and hash of the changed bytes seen
    // then, so the uploader's check (and the page's) says "here" for them
    // instead of sending them again on every run.
    changedAfterApprovalSize: v.optional(v.number()),
    changedAfterApprovalHash: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_storageId", ["storageId"])
    // 2026-12-10: the oldest files still waiting in a status ("fetched"), for the stuck-read sweep.
    .index("by_status_and_updatedAt", ["status", "updatedAt"])
    // 2026-11-18 (Send back to review): the approved files that still point
    // at a Brain source, so Send back revokes a copy only when no other
    // approved file uses it, reading at most two files.
    .index("by_brainSourceId_and_status", ["brainSourceId", "status"])
    // 2026-11-17: the final PDs waiting for a Brain check, company by company.
    .index("by_brainCheck_and_companyKey_and_fiscalYear", ["brainCheck", "companyKey", "fiscalYear"])
    // 2026-11-18 (second): the Brain check order, both parts from one index.
    // First the last three fiscal years (no writer rank), newest first;
    // then the rest, highest writer weight first, then newest year (a PD of
    // no year last), then company. Named without "_and_" to stay within the
    // backend's 64 characters.
    .index("by_brainCheck_brainCheckWriterRank_brainCheckYearRank_companyKey", [
      "brainCheck",
      "brainCheckWriterRank",
      "brainCheckYearRank",
      "companyKey",
    ])
    .index("by_textStorageId", ["textStorageId"])
    .index("by_driveItemId", ["driveItemId"])
    .index("by_status", ["status"])
    .index("by_pairGroupKey", ["pairGroupKey"])
    .index("by_versionChainKey", ["versionChainKey"])
    .index("by_pairStatus", ["pairStatus"])
    .index("by_portedProjectId", ["portedProjectId"])
    // Import sheet (phase 2). Rows with no company have no companyKey. The
    // first one is in creation order, which no label edit changes, so the
    // counts rebuild can page through it while files change.
    .index("by_sheetTab_and_companyKey", ["sheetTab", "companyKey"])
    // A section's files (2026-11-12: by sheetSection, so a file being read
    // lists under Not sorted yet until it is read).
    .index("by_sheetTab_and_companyKey_and_sheetSection_and_sortKey", [
      "sheetTab",
      "companyKey",
      "sheetSection",
      "sortKey",
    ])
    // Named without "_and_": the full names pass the 64 characters the
    // backend allows (tests/convexIndexNames.test.ts guards every name).
    .index("by_sheetTab_companyKey_sheetSection_needsCheck_sortKey", [
      "sheetTab",
      "companyKey",
      "sheetSection",
      "needsCheck",
      "sortKey",
    ])
    .index("by_sheetTab_companyKey_sheetSection_isNew_sortKey", [
      "sheetTab",
      "companyKey",
      "sheetSection",
      "isNew",
      "sortKey",
    ])
    // The New files whose 24 hours are up (ingestion.clearExpiredNew).
    .index("by_isNew_and_arrivedAt", ["isNew", "arrivedAt"])
    // "Already here": a file with the same bytes (the page asks before sending).
    .index("by_contentHash", ["contentHash"])
    // 2026-11-12: the files whose name gave these initials, for applying a
    // writer a person matched to them (ingestion.matchWriterInitials).
    .index("by_sheetTab_and_writerInitials", ["sheetTab", "writerInitials"])
    // 2026-11-16: a writer's files by tab, for refreshing them after a
    // rename, link or unlink, and for moving them when two writers become one.
    .index("by_writerId_and_sheetTab", ["writerId", "sheetTab"])
    // 2026-11-17: the files whose name gave these reviewer initials, for a
    // pick's walk.
    .index("by_sheetTab_and_reviewerInitials", ["sheetTab", "reviewerInitials"])
    // 2026-11-17: whether a company has import files with a Brain source,
    // so retrieval fetches extra hits only for those companies.
    .index("by_companyKey_and_brainSourceId", ["companyKey", "brainSourceId"])
    .searchIndex("search_name", { searchField: "name", filterFields: ["sheetTab"] }),

  // Extracted preview text split out of ingestionItems so stats and queue
  // scans never read multi-KB preview strings per row.
  ingestionItemTexts: defineTable({
    itemId: v.id("ingestionItems"),
    text: v.string(),
    updatedAt: v.number(),
  }).index("by_itemId", ["itemId"]),

  // 2026-11-12 (Import sheet): "these initials are this writer", said once
  // by a person for the whole firm, as text. Superseded on 2026-11-16 by
  // pdWriters and pdWriterPicks below: ingestion.migrateImportWriterInitials
  // copies each row into them, and no code reads or writes this table any
  // more. Kept in the schema (widen only) until a later narrow step.
  importWriterInitials: defineTable({
    initials: v.string(),
    writerName: v.string(),
    setBy: v.string(),
    updatedAt: v.number(),
    // 2026-11-16 widen: when ingestion.migrateImportWriterInitials copied
    // this row; a copied row is never copied again, so a pick a person undid
    // stays undone when the migration runs again.
    migratedAt: v.optional(v.number()),
  }).index("by_initials", ["initials"]),

  // ─── 2026-11-16: writers from initials (docs/product-domain.md) ─────────
  // The people who wrote PDs, as Import knows them: one row per writer,
  // with a login (`userId`, a team member) or without one (a past writer:
  // initials from a file name, maybe a name an Admin added). Not
  // writerProfiles, which is a signed-in user's writing preferences. A
  // writer with no login is never a user: it cannot sign in, has no role,
  // is never a project Owner and is never assigned work. A team member has
  // at most one writer of their own (made by the check or a person's
  // choice, no linkedAt) and at most one past writer an Admin linked to
  // them (linkedAt set); Unlink takes the second away again, so files never
  // move between writers when an account is linked or unlinked.
  pdWriters: defineTable({
    // The file name initials an import-made writer was made from, upper
    // case. Absent on a member's own writer (their saved initials on users
    // govern) and on one a person typed on Import (the pick, if any,
    // carries the initials).
    initials: v.optional(v.string()),
    // A name an Admin or a person on Import gave it, or since 2026-11-16 one
    // read from a PD (nameSource). Absent: shown as its initials.
    name: v.optional(v.string()),
    // 2026-11-16 widen: where the name came from. "document": read from a
    // PD's writer cue, only ever on a writer the check made with no login,
    // which no person named. "person": an Admin's Edit name (also with no
    // name: they cleared it), so no PD names it again. "documents_disagree":
    // two PDs named different people, so it went back to its initials and
    // no PD names it again. Absent: a person's name (as before), or never named.
    nameSource: v.optional(v.union(v.literal("document"), v.literal("person"), v.literal("documents_disagree"))),
    // The team member this writer is: their own writer, or a past writer an
    // Admin linked to them (linkedBy, linkedAt).
    userId: v.optional(v.id("users")),
    linkedBy: v.optional(v.id("users")),
    linkedAt: v.optional(v.number()),
    // How it was made: by the check on an imported file ("import") or by a
    // person choosing 'Use "..."', or by the migration of a person's match
    // ("person"). updatedBy below is set by every Admin change (a name, a
    // link, an unlink): only a writer the check made that no person ever
    // changed is removed when nothing points at it any more.
    createdVia: v.union(v.literal("import"), v.literal("person")),
    createdBy: v.optional(v.id("users")),
    createdAt: v.number(),
    updatedBy: v.optional(v.id("users")),
    updatedAt: v.optional(v.number()),
    // How many import files point at this writer, on every tab. Kept in
    // step by ingestion.ts insertItem and patchItem, so Team never counts
    // by reading files.
    fileCount: v.number(),
    // 2026-12-01 widen: live category === "final_pd" rows on review or approved
    // pointing at this writer (excludes drafts, review copies, and deleted/rejected
    // rows), used for Team's "PDs" column. Absent on legacy rows until rewritten.
    finalPdCount: v.optional(v.number()),
    // How many files following a pick remember this writer as the one they
    // had before it (ingestionItems.writerBeforePick), so the pick's Undo
    // can give them back: a writer held this way is never removed. Absent: 0.
    heldCount: v.optional(v.number()),
    // 2026-11-17 widen: how many import files point at this writer as their
    // reviewer (ingestionItems.reviewerId), on every tab, kept in step like
    // fileCount. A writer with reviewed files is never removed on its own
    // and cannot be deleted. heldCount above also counts the files that
    // remember it as their reviewer before a pick. Absent: 0.
    reviewCount: v.optional(v.number()),
    // 2026-11-17 widen (Brain copies of imported PDs): the writer's tier,
    // 0..1, which ranks their PDs' Brain copies. Since 2026-11-18 (second)
    // the writer weight an Admin sets on Team (users.setWriterWeight), one
    // per person: a member's own row and the past writer linked to them
    // carry the same value. Absent: 0.7 (shared/writerWeight.ts; owner:
    // Tracy 1.0, everyone else 0.7).
    tier: v.optional(v.number()),
    // 2026-11-23 widen: Banhall PD staff role (technical_manager,
    // technical_writer, junior_technical_writer, financial), which supplies a
    // default writer weight when no custom tier is set. One per person: synced
    // across a team member's own row and linked past writer.
    staffRole: v.optional(writerStaffRoleValidator),
    // 2026-11-23 widen: whether a writer without a login is still active at
    // Banhall (true: current staff without login yet; false/absent: former).
    isActive: v.optional(v.boolean()),
  })
    .index("by_initials", ["initials"])
    .index("by_userId", ["userId"])
    .index("by_name", ["name"]),

  // 2026-11-16: "these initials are this writer", said by a person for the
  // whole firm by choosing a writer on an Import file whose name gave the
  // initials (ingestion.matchWriterInitials, with Undo). Every file with
  // the initials whose writer no person set on the file follows it (writer
  // source "pick"), whatever writer it had; a writer a person set on one
  // file still wins for that file. One row per initials (upper case).
  pdWriterPicks: defineTable({
    initials: v.string(),
    writerId: v.id("pdWriters"),
    setBy: v.id("users"),
    updatedAt: v.number(),
  })
    .index("by_initials", ["initials"])
    .index("by_writerId", ["writerId"]),

  // 2026-11-12 (Import sheet): what a person picked on the sheet for a
  // company the app does not have yet, kept by company key so it holds on
  // every tab until the company is created on approval. `industry` is a
  // slug from the app's industry list (shared/industries.ts), as on
  // clients.industry. `confirmedDistinct` (2026-11-23) is true when an Admin
  // dismissed a "Similar to existing client?" match to keep it separate.
  importNewCompanies: defineTable({
    companyKey: v.string(),
    industry: v.optional(v.string()),
    confirmedDistinct: v.optional(v.boolean()),
    setBy: v.string(),
    updatedAt: v.number(),
  }).index("by_companyKey", ["companyKey"]),

  // 2026-11-11 (Import sheet, phase 2): what one company band shows without
  // reading its files. One row per sheet tab and company key; companyKey is
  // "" for files with no company yet. Kept in step with ingestionItems by
  // convex/lib/importCompanyCounts.ts on every write, deleted when its total
  // reaches zero, and rebuilt from the rows by
  // ingestion.rebuildImportCompanyCounts. companyKey is the normalized
  // lower-case name, so its order is name order.
  importCompanies: defineTable({
    sheetTab: sheetTabValidator,
    companyKey: v.string(),
    // The client folder name (or a person's company name) of the latest
    // file written; "" for the no-company band.
    displayName: v.string(),
    ...importCountFields,
    // needsCheck > 0, for listing only the bands with something to check.
    hasCheck: v.boolean(),
    // newFiles > 0 (2026-11-12), for listing only the bands with New files.
    // Absent on a band row not written since; read as false.
    hasNew: v.optional(v.boolean()),
    // Goes up on every change of the counts; the rebuild checks it did not
    // move while it paged through the files.
    revision: v.number(),
    updatedAt: v.number(),
  })
    .index("by_sheetTab_and_companyKey", ["sheetTab", "companyKey"])
    .index("by_sheetTab_and_hasCheck_and_companyKey", ["sheetTab", "hasCheck", "companyKey"])
    .index("by_sheetTab_and_hasNew_and_companyKey", ["sheetTab", "hasNew", "companyKey"]),

  // 2026-11-17 (Import progress, docs/product-domain.md): how many final
  // PDs are staged on To review and how many are approved, without reading
  // import files. One "total" row (key "all"), one row per fiscal year
  // (key "2025", or "none") and one row per writer (key: the writer's id,
  // or "none" for no writer yet, or "unsorted" for a name with three or
  // four initials groups waiting for the client). Kept in step with
  // ingestionItems by convex/lib/importCompanyCounts.ts on every write;
  // a year or writer row is deleted at zero. Deleted files are never
  // counted. Rebuilt by ingestion.rebuildImportFinalPdCounts.
  importFinalPdCounts: defineTable({
    kind: v.union(v.literal("total"), v.literal("year"), v.literal("writer")),
    key: v.string(),
    // On a writer row for one writer.
    writerId: v.optional(v.id("pdWriters")),
    // Final PDs on To review, and on Approved.
    review: v.number(),
    approved: v.number(),
    // On the total row only: goes up on every change of any row, so the
    // rebuild can tell nothing moved while it paged through the files.
    revision: v.optional(v.number()),
    updatedAt: v.number(),
  }).index("by_kind_and_key", ["kind", "key"]),

  // ─── Story 1 (CAP-1/2/4): Generation Brief ────────────────────────────────
  // Stores the Brief: Storyline, Claim Exclusions, Confidence Map, Glossary Terms.
  // Keyed by (projectId, inputsHash); reused across generations with identical inputs.
  generationBriefs: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    // Hash over frozen generationSources rows (excluding writer_storyline and
    // transcript_digest kinds) to detect when inputs change. Determines reuse.
    inputsHash: v.string(),
    // Version for this (projectId, inputsHash): starts at 1, increments on edits
    version: v.number(),
    // Origin of the Storyline: writer-supplied, derived from analysis, or
    // writer-edited after derivation.
    origin: v.union(
      v.literal("writer"),
      v.literal("derived"),
      v.literal("edited")
    ),
    // The Storyline text (writer-supplied or derived). Updated only on origin=writer
    // or when an edit changes the Storyline itself (story 4 mutation).
    storylineText: v.string(),
    // When origin=edited, the edit magnitude (changed entries count + Storyline edit distance).
    editMagnitude: v.optional(
      v.object({
        changedEntriesCount: v.number(),
        storylineEditDistance: v.number(),
      })
    ),
    // Count of derived entries whose citation failed byte-match validation
    // and were dropped rather than inserted (Block-If: the drop is counted
    // on the Brief, the generation continues). Absent on a writer-edited
    // version, where no re-derivation ran. A reused Brief's speaker check
    // (briefWithoutExcludedQuotes) writes a new version that adds its own
    // drops to the count, whatever the origin.
    droppedEntryCount: v.optional(v.number()),
    // Story 4: who last shaped `storylineText` — `writer` when typed into an
    // empty Storyline, `edited` after any other Storyline change, otherwise
    // carried over. Absent on pre-story-4 rows, where `origin` stands in.
    storylineOrigin: v.optional(
      v.union(v.literal("writer"), v.literal("derived"), v.literal("edited"))
    ),
    // 2026-10-30 widen (review round 4, A1): the Brief derivation version a
    // model-derived Brief was made under (BRIEF_DERIVATION_VERSION). Absent
    // on Briefs made before; a derived Brief from an earlier version is not
    // reused for the same inputs, while one a writer shaped still is.
    derivationVersion: v.optional(v.number()),
    // 2026-09-26 widen (decision 65): a Brief adopted from a preparation
    // names it, its attempt, its key, the planning model it ran on and when
    // it finished. Usage stays on the preparation's own rows; adoption made
    // no provider call. Absent on every Brief a generation derived itself.
    preparation: v.optional(
      v.object({
        preparationId: v.id("briefPreparations"),
        attemptId: v.string(),
        key: v.string(),
        model: v.string(),
        preparedAt: v.number(),
      })
    ),
    createdAt: v.number(),
  })
    .index("by_projectId_and_inputsHash", ["projectId", "inputsHash"])
    .index("by_generationId", ["generationId"])
    // Latest-brief-for-project lookup (any inputsHash), used to diff a
    // re-derivation's entries against whatever the project last had.
    .index("by_projectId", ["projectId"]),

  // 2026-09-26 (decision 65): Brief preparation, stage 1. A project's Brief
  // prepared ahead of Generate from its current evidence, so a Step-by-step
  // run whose own frozen evidence and policy give the same key adopts it
  // without a Brief call. Technical work only: no workflow stage, report
  // prose, seed choice or generation is written. Lifecycle queued -> running
  // -> ready | failed; queued, running or ready -> obsolete; queued ->
  // cancelled. One attempt per row; `attemptId` fences every write.
  briefPreparations: defineTable({
    // One scope: the project, or (stage 2, tenth amendment) a private New
    // project intake draft. A draft's preparation gets its project here
    // when the draft is promoted; `intakeDraftId` stays for the key scope.
    projectId: v.optional(v.id("projects")),
    intakeDraftId: v.optional(v.id("intakeDrafts")),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("ready"),
      v.literal("failed"),
      v.literal("obsolete"),
      v.literal("cancelled")
    ),
    // Debounce: each evidence change bumps the revision and moves runAt;
    // a scheduled start for an older revision does nothing.
    revision: v.number(),
    runAt: v.number(),
    scheduledJobId: v.optional(v.id("_scheduled_functions")),
    // Why a queued row is not starting yet.
    // `names`: a draft's names changed less than 5 seconds ago (stage 2).
    waitingFor: v.optional(
      v.union(
        v.literal("structure"),
        v.literal("speakers"),
        v.literal("slot"),
        v.literal("uploads"),
        v.literal("names"),
        // 2026-09-27 (second): a draft's files are still being read or saved.
        v.literal("reads"),
        // 2026-11-18: the company's files are still moving here from a merge.
        v.literal("company_files")
      )
    ),
    deferrals: v.optional(v.number()),
    // Waits for uploads still arriving, counted apart from `deferrals`.
    uploadWaits: v.optional(v.number()),
    // Waits for a draft's names to settle, counted apart from `deferrals`.
    namesWaits: v.optional(v.number()),
    // 2026-09-27 (second) widen: waits for a draft's files still being read,
    // counted apart from `deferrals`, and when the first one began (the
    // start stops waiting 3 minutes after it).
    readsWaits: v.optional(v.number()),
    readsWaitStartedAt: v.optional(v.number()),
    // 2026-11-18 widen: waits for a company's files still moving into it
    // from a merge, counted apart from the other waits (at most 30 minutes).
    companyFilesWaits: v.optional(v.number()),
    // 2026-09-27 (fourth) widen: the writer pressed Start while this row
    // was queued, so it was sent at once (no debounce, no names or reads
    // wait) and a draft's promotion carries it to the project.
    confirmedAt: v.optional(v.number()),
    // 2026-09-27 (fourth) widen: a project's start dialog leave-out list
    // (decision 56), so the preparation reads exactly the ticked files, and
    // when it was set (a new queued row takes it over while it is fresh).
    excludedTranscriptIds: v.optional(v.array(v.id("transcripts"))),
    excludedDocumentIds: v.optional(v.array(v.id("projectDocuments"))),
    excludedCompanyFileIds: v.optional(v.array(v.id("companyFiles"))),
    selectionAt: v.optional(v.number()),
    // The report editor whose evidence change asked for it; rechecked
    // before the paid call.
    triggeredBy: v.id("users"),
    triggerReason: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
    // Set when claimed (running).
    attemptId: v.optional(v.string()),
    leaseExpiresAt: v.optional(v.number()),
    key: v.optional(v.string()),
    modelFreeze: v.optional(modelFreezeValidator),
    planningModel: v.optional(v.string()),
    placeholders: v.optional(
      placeholderMapValidator
    ),
    dispatchedAt: v.optional(v.number()),
    // The scheduled runBriefPreparation job, so a waiting run can see it failed.
    actionJobId: v.optional(v.id("_scheduled_functions")),
    // When the attempt's call ended (completed, failed, cancelled or fenced
    // after it was made obsolete). Until then a dispatched attempt holds the
    // project's and user's running slot, whatever its status.
    attemptEndedAt: v.optional(v.number()),
    firmDay: v.optional(v.number()),
    // Spend held before the call, and what its usage rows settled.
    reservedUsd: v.optional(v.number()),
    usageCostUsd: v.optional(v.number()),
    usageCalls: v.optional(v.number()),
    // 2026-09-27 (second) widen: the call was stopped because the attempt
    // went out of date, and when. `costUnknown` when the stream reported no
    // usage before it stopped; the reservation stays counted either way.
    abortedAt: v.optional(v.number()),
    costUnknown: v.optional(v.boolean()),
    // Set when ready.
    storylineText: v.optional(v.string()),
    droppedEntryCount: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    // Set when it ends any other way: a normalized code, never provider text.
    failureCode: v.optional(v.string()),
    endedReason: v.optional(v.string()),
    endedAt: v.optional(v.number()),
    adoptedCount: v.optional(v.number()),
    lastAdoptedAt: v.optional(v.number()),
    // A ready row's content is deleted 7 days after it finished or was last
    // adopted, whichever is later.
    contentExpiresAt: v.optional(v.number()),
    // The 24-hour purge of a failed, obsolete or cancelled row's content.
    contentPurgedAt: v.optional(v.number()),
  })
    .index("by_projectId", ["projectId"])
    .index("by_projectId_and_status", ["projectId", "status"])
    .index("by_projectId_and_key", ["projectId", "key"])
    .index("by_projectId_and_firmDay", ["projectId", "firmDay"])
    .index("by_triggeredBy_and_firmDay", ["triggeredBy", "firmDay"])
    .index("by_triggeredBy_and_status", ["triggeredBy", "status"])
    .index("by_status_and_contentPurgedAt_and_endedAt", ["status", "contentPurgedAt", "endedAt"])
    .index("by_status_and_contentExpiresAt", ["status", "contentExpiresAt"])
    .index("by_intakeDraftId", ["intakeDraftId"])
    .index("by_intakeDraftId_and_status", ["intakeDraftId", "status"])
    .index("by_intakeDraftId_and_key", ["intakeDraftId", "key"])
    .index("by_intakeDraftId_and_firmDay", ["intakeDraftId", "firmDay"])
    // The draft purge reads only rows whose content is still there.
    .index("by_intakeDraftId_and_contentPurgedAt", ["intakeDraftId", "contentPurgedAt"]),

  // The evidence one preparation froze (convex/lib/briefEvidence.ts), the
  // rows its entries cite. Deleted with the project and by the purge.
  briefPreparationSources: defineTable({
    preparationId: v.id("briefPreparations"),
    projectId: v.optional(v.id("projects")),
    intakeDraftId: v.optional(v.id("intakeDrafts")),
    kind: v.union(v.literal("transcript"), v.literal("project_document"), v.literal("company_file")),
    transcriptId: v.optional(v.id("transcripts")),
    projectDocumentId: v.optional(v.id("projectDocuments")),
    companyFileId: v.optional(v.id("companyFiles")),
    clientId: v.optional(v.id("clients")),
    // 2026-11-17 widen: as generationSources.fiscalYear.
    fiscalYear: v.optional(v.number()),
    // A draft's frozen row names its intake source; promotion adds the
    // project's transcript or file id through the exact source-key link.
    intakeSourceId: v.optional(v.id("intakeSources")),
    sourceKey: v.optional(v.string()),
    label: v.string(),
    content: v.string(),
    contentHash: v.string(),
    truncated: v.boolean(),
    originalLength: v.number(),
    uploaderRole: v.optional(v.union(v.literal("writer"), v.literal("manager"), v.literal("admin"))),
    capturedAt: v.number(),
  })
    .index("by_preparationId", ["preparationId"])
    .index("by_projectId", ["projectId"])
    .index("by_intakeDraftId", ["intakeDraftId"]),

  // A ready preparation's validated entries, citing its own frozen rows.
  briefPreparationEntries: defineTable({
    preparationId: v.id("briefPreparations"),
    projectId: v.optional(v.id("projects")),
    intakeDraftId: v.optional(v.id("intakeDrafts")),
    group: v.union(
      v.literal("storyline"),
      v.literal("claimExclusion"),
      v.literal("confidenceMap"),
      v.literal("glossaryTerm")
    ),
    text: v.string(),
    reason: v.optional(
      v.union(
        v.literal("business_risk"),
        v.literal("routine_engineering"),
        v.literal("outside_claim_period"),
        v.literal("not_technological")
      )
    ),
    confidence: v.optional(
      v.union(
        v.literal("established"),
        v.literal("partial"),
        v.literal("unresolved"),
        v.literal("unreliable")
      )
    ),
    sourceId: v.id("briefPreparationSources"),
    sourceContentHash: v.string(),
    startOffset: v.number(),
    endOffset: v.number(),
    exactExcerpt: v.string(),
  })
    .index("by_preparationId", ["preparationId"])
    .index("by_projectId", ["projectId"])
    .index("by_intakeDraftId", ["intakeDraftId"]),

  // Display-only facts streamed by one preparation attempt, the same shape
  // as generationReadingFacts. Never generation input.
  briefPreparationFacts: defineTable({
    preparationId: v.id("briefPreparations"),
    projectId: v.optional(v.id("projects")),
    intakeDraftId: v.optional(v.id("intakeDrafts")),
    attemptId: v.string(),
    seq: v.number(),
    chip: v.string(),
    quote: v.string(),
    sourceLabel: v.string(),
    speaker: v.optional(v.string()),
    line: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_preparationId_and_attemptId_and_seq", ["preparationId", "attemptId", "seq"])
    .index("by_projectId", ["projectId"])
    .index("by_intakeDraftId", ["intakeDraftId"]),

  // A Step-by-step start waiting on a running preparation with its key.
  // The preparation's completion, failure or lease expiry releases every
  // waiting row and schedules the run's continuation (no polling).
  briefPreparationWaiters: defineTable({
    preparationId: v.id("briefPreparations"),
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    attemptId: v.string(),
    status: v.union(v.literal("waiting"), v.literal("released")),
    registeredAt: v.number(),
    // After this the run stops waiting and derives its own Brief.
    deadlineAt: v.optional(v.number()),
    releasedAt: v.optional(v.number()),
  })
    .index("by_preparationId_and_status", ["preparationId", "status"])
    .index("by_generationId", ["generationId"])
    .index("by_projectId", ["projectId"]),

  // 2026-09-26 (tenth, decision 65): Brief preparation, stage 2. A signed-in
  // creator's private New project intake: what the page has read so far,
  // saved while the writer finishes setting up, so the Brief can be
  // prepared before the project exists and confirming does not upload
  // anything on its critical path. Only the owner reads or changes it; no
  // project, generation, owner or workflow row exists until promotion.
  // Expires 24 hours after its last edit and 7 days after it was made.
  intakeDrafts: defineTable({
    ownerId: v.id("users"),
    status: v.union(
      v.literal("open"),
      v.literal("promoting"),
      v.literal("promoted"),
      v.literal("discarded"),
      v.literal("expired")
    ),
    createdAt: v.number(),
    lastEditedAt: v.number(),
    expiresAt: v.number(),
    // The names the placeholder map and the speaker rules read, as the
    // project will carry them. Cleared when the content is purged.
    clientName: v.optional(v.string()),
    interviewerUserId: v.optional(v.id("users")),
    interviewees: v.optional(v.array(v.string())),
    // The start dialog's leave-out list while it is open (source keys).
    excludedSourceKeys: v.optional(v.array(v.string())),
    // What is saved, so an edit checks the caps and asks for a preparation
    // without reading every source's text.
    transcriptCount: v.optional(v.number()),
    transcriptChars: v.optional(v.number()),
    documentCount: v.optional(v.number()),
    documentChars: v.optional(v.number()),
    // When the client name, interviewer or interviewees last changed: the
    // speaker model call and the paid Brief wait until they settle.
    contextChangedAt: v.optional(v.number()),
    // 2026-09-27 (second) widen: how many files the New project page is
    // still reading or has read but not saved yet, as it last reported, and
    // when. A count not refreshed for 90 seconds no longer holds the start.
    pendingReads: v.optional(v.number()),
    pendingReadsUpdatedAt: v.optional(v.number()),
    // When promotion began, so the sweep can resume or end a stuck one, and
    // how often it resumed it (at most 5, within 30 minutes).
    promotionStartedAt: v.optional(v.number()),
    promotionResumes: v.optional(v.number()),
    // Promotion ended before every source was installed: the missing files
    // are recorded as not saved on the project's receipt.
    promotionIncomplete: v.optional(v.boolean()),
    // Promotion: the one project this draft becomes, set once.
    projectId: v.optional(v.id("projects")),
    promotionCommandId: v.optional(v.string()),
    promotedAt: v.optional(v.number()),
    endedAt: v.optional(v.number()),
    contentPurgedAt: v.optional(v.number()),
  })
    .index("by_ownerId_and_status", ["ownerId", "status"])
    .index("by_status_and_expiresAt", ["status", "expiresAt"])
    .index("by_status_and_contentPurgedAt", ["status", "contentPurgedAt"])
    .index("by_status_and_promotionStartedAt", ["status", "promotionStartedAt"])
    .index("by_projectId", ["projectId"]),

  // One readable transcript or supporting document of a draft, under the
  // stable source key the page gave it. Text is immutable per key: a
  // change is a new key. `storageId` is the original file, moved to the
  // project row at promotion (never copied).
  intakeSources: defineTable({
    draftId: v.id("intakeDrafts"),
    sourceKey: v.string(),
    kind: v.union(v.literal("transcript"), v.literal("document")),
    position: v.number(),
    // A transcript's label, or a document's file name.
    label: v.string(),
    // The text lives in `intakeSourceTexts` (chunked), so reading a draft's
    // sources never reads their text.
    contentHash: v.string(),
    contentLength: v.number(),
    // Whether the text holds anything but whitespace (a project skips blank files).
    hasText: v.boolean(),
    sourceFormat: v.optional(transcriptSourceFormatValidator),
    // Set by the draft's turn and speaker build (current parser version).
    parserVersion: v.optional(v.string()),
    speakerNames: v.optional(storedSpeakerNamesValidator),
    // The model's look at speakers the rules could not place.
    // needed: waiting for the client name the call's placeholders hide.
    speakerModel: v.optional(
      v.union(v.literal("needed"), v.literal("pending"), v.literal("done"), v.literal("failed"))
    ),
    // The names and text the model look was asked (or answered) for: a
    // later change of either asks again.
    speakerModelKey: v.optional(v.string()),
    // 2026-10-26 widen (owner): Word Markdown, as projectDocuments.textFormat.
    textFormat: v.optional(v.literal("markdown")),
    fileType: v.optional(
      v.union(
        v.literal("txt"),
        v.literal("md"),
        v.literal("pdf"),
        v.literal("docx"),
        v.literal("msg"),
        v.literal("eml"),
        v.literal("xlsx"),
        v.literal("image"),
        v.literal("other")
      )
    ),
    category: v.optional(
      v.union(
        v.literal("previous_pd"),
        v.literal("scoping_notes"),
        v.literal("writer_notes"),
        v.literal("background"),
        v.literal("other")
      )
    ),
    intake: v.optional(v.union(v.literal("file"), v.literal("pasted"))),
    extractionOutcome: v.optional(v.union(v.literal("ok"), v.literal("failed"))),
    // 2026-09-27 (fourth) widen: a previous-year report's fiscal year, so a
    // reload brings back a report with no text under its year and note.
    fiscalYear: v.optional(v.number()),
    uploaderRole: v.optional(v.union(v.literal("writer"), v.literal("manager"), v.literal("admin"))),
    storageId: v.optional(v.id("_storage")),
    mimeType: v.optional(v.string()),
    // Promotion: the project row this source became.
    transcriptId: v.optional(v.id("transcripts")),
    projectDocumentId: v.optional(v.id("projectDocuments")),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_draftId_and_sourceKey", ["draftId", "sourceKey"])
    .index("by_draftId_and_position", ["draftId", "position"])
    .index("by_storageId", ["storageId"]),

  // A draft transcript's speaker roles, the shape of transcriptSpeakers.
  // Turns are not stored: they are parsed from the text when needed.
  intakeSourceSpeakers: defineTable({
    sourceId: v.id("intakeSources"),
    draftId: v.id("intakeDrafts"),
    label: v.string(),
    role: transcriptSpeakerRoleValidator,
    roleSource: v.union(v.literal("heuristic"), v.literal("model"), v.literal("consultant")),
    confidence: v.number(),
    turnCount: v.number(),
    sampleTurnIndex: v.optional(v.number()),
  })
    .index("by_sourceId_and_label", ["sourceId", "label"])
    .index("by_draftId", ["draftId"]),

  // A draft source's text, in chunks well under the 1 MiB document limit.
  intakeSourceTexts: defineTable({
    sourceId: v.id("intakeSources"),
    draftId: v.id("intakeDrafts"),
    index: v.number(),
    text: v.string(),
  })
    .index("by_sourceId_and_index", ["sourceId", "index"])
    .index("by_draftId", ["draftId"]),

  // Per user and firm day: drafts started and speaker model calls made for
  // drafts, against their daily caps.
  intakeDailyCounts: defineTable({
    userId: v.id("users"),
    firmDay: v.number(),
    drafts: v.number(),
    speakerCalls: v.number(),
  }).index("by_userId_and_firmDay", ["userId", "firmDay"]),

  // The exact source-key link a promotion writes: this draft source became
  // this transcript or file of the project. Content-free; the preparation
  // key reads it so a draft's preparation and the project's run name the
  // same sources the same way, and adoption maps citations through it.
  intakeSourceLinks: defineTable({
    draftId: v.id("intakeDrafts"),
    projectId: v.id("projects"),
    sourceKey: v.string(),
    kind: v.union(v.literal("transcript"), v.literal("document")),
    transcriptId: v.optional(v.id("transcripts")),
    projectDocumentId: v.optional(v.id("projectDocuments")),
    // A transcript's turn build finished (promotion waits for every one).
    builtAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_projectId", ["projectId"])
    .index("by_draftId_and_sourceKey", ["draftId", "sourceKey"])
    .index("by_transcriptId", ["transcriptId"]),

  // Round 2 (F2, decision 57): the facts "Reading the interview" shows while
  // the Step-by-step Brief is written, located on the frozen transcript as
  // they stream in. Display only: never generation input, never read by
  // Seeds, the Summary, drafting or QA. Erased with the project.
  generationReadingFacts: defineTable({
    generationId: v.id("generations"),
    projectId: v.id("projects"),
    seq: v.number(),
    chip: v.string(),
    // At most 300 characters, names restored (decision 26).
    quote: v.string(),
    sourceLabel: v.string(),
    speaker: v.optional(v.string()),
    line: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_generationId_and_seq", ["generationId", "seq"])
    .index("by_projectId", ["projectId"]),

  // Child rows of generationBriefs: individual entries (Storyline questions,
  // Claim Exclusions, Confidence Map items, Glossary Terms). Never stored as
  // arrays on the parent (Convex guideline).
  generationBriefEntries: defineTable({
    briefId: v.id("generationBriefs"),
    projectId: v.id("projects"),
    // Entry group: storyline (primary narrative), storylineQuestion (Self-check
    // raises these), claimExclusion (eligibility reason required), confidenceMap
    // (confidence classification + source), glossaryTerm (rule-based matcher + model).
    group: v.union(
      v.literal("storyline"),
      v.literal("storylineQuestion"),
      v.literal("claimExclusion"),
      v.literal("confidenceMap"),
      v.literal("glossaryTerm")
    ),
    // Entry text content (the Storyline claim, exclusion statement, etc.)
    text: v.string(),
    // For claimExclusion: the eligibility reason (one of the fixed set)
    reason: v.optional(
      v.union(
        v.literal("business_risk"),
        v.literal("routine_engineering"),
        v.literal("outside_claim_period"),
        v.literal("not_technological")
      )
    ),
    // For confidenceMap: the confidence level of the fact
    confidence: v.optional(
      v.union(
        v.literal("established"),
        v.literal("partial"),
        v.literal("unresolved"),
        v.literal("unreliable")
      )
    ),
    // The frozen generationSources row this entry cites
    sourceId: v.id("generationSources"),
    // Byte-match validation: the source's contentHash
    sourceContentHash: v.string(),
    // Exact passage range in the source (byte offsets)
    startOffset: v.number(),
    endOffset: v.number(),
    // The exact excerpt from the source (for validation)
    exactExcerpt: v.string(),
    // When re-deriving (inputs changed), mark whether this entry was added,
    // removed, or unchanged compared to the previous version.
    change: v.optional(
      v.union(
        v.literal("added"),
        v.literal("removed"),
        v.literal("unchanged")
      )
    ),
    // For storylineQuestion group: the question text and resolution state
    // (story 2's Self-check raises these; story 4's saveEntryEdit resolves them)
    question: v.optional(
      v.object({
        questionText: v.string(),
        // Set when the question is resolved via saveEntryEdit (story 4)
        resolvedBy: v.optional(
          v.union(
            v.literal("use_evidence"),
            v.literal("keep_storyline")
          )
        ),
        // Storyline text when resolvedBy=use_evidence (the evidence-based alternative)
        alternativeText: v.optional(v.string()),
      })
    ),
    // Story 4: true on the copy of an entry a writer changed through
    // briefs.saveEntryEdit (the *edited* origin chip). Absent = derived.
    edited: v.optional(v.boolean()),
    // Generated Self-check output stays visible with the Brief but is not
    // part of the immutable input admitted at Summary sign-off.
    generatedOutput: v.optional(v.boolean()),
    createdAt: v.number(),
  })
    .index("by_briefId", ["briefId"])
    .index("by_briefId_and_generatedOutput", ["briefId", "generatedOutput"])
    .index("by_projectId", ["projectId"]),

  // Story 2 (CAP-7, AD-25): one row per Self-check / consistency decision for
  // one section of one generation (and, per candidate, its candidateRunId).
  // Written only by the ordered section-chain mutations in generations.ts;
  // read only through complianceNotes.listForGeneration.
  complianceNotes: defineTable({
    projectId: v.id("projects"),
    generationId: v.id("generations"),
    candidateRunId: v.optional(v.id("generationCandidateRuns")),
    ...complianceNoteDraftValidator.fields,
  })
    .index("by_generationId_and_section", ["generationId", "section"])
    .index("by_generationId_and_candidateRunId_and_section", [
      "generationId",
      "candidateRunId",
      "section",
    ])
    .index("by_projectId", ["projectId"]),

  // Story 3 (CAP-8, AD-26/27): the House Rule categories a settings document
  // legislates, from the PSOS-50 style classifier, cached so a document costs
  // one `generation:settings` call per (projectId, contentHash) for a given
  // classifier version and none after. A row with a different
  // `classifierVersion` is never served. Written only by
  // writerProfiles.recordSettingsAnalysis. Carries projectId directly (AD-19).
  settingsDocumentAnalyses: defineTable({
    projectId: v.id("projects"),
    contentHash: v.string(),
    classifierVersion: v.string(),
    addressedCategories: v.array(styleCategoryValidator),
    analyzedAt: v.number(),
  }).index("by_projectId_and_contentHash_and_classifierVersion", [
    "projectId",
    "contentHash",
    "classifierVersion",
  ]),
  // DW-119 review: the single owner of the stale-generation scan
  // (generations.failStaleGenerations). One row, keyed by a constant. `scan`
  // is a sequence number every continuation page carries as its fence;
  // `continuationJobId` is that scan's pending page, inspected by id on each
  // cron tick so a second chain never starts while one is live. Cleared when
  // the scan's last page runs.
  staleGenerationScans: defineTable({
    key: v.string(),
    scan: v.number(),
    cutoff: v.number(),
    continuationJobId: v.optional(v.id("_scheduled_functions")),
    startedAt: v.number(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Admin-tunable app settings, one row per key. Currently: "defaultModel" —
  // the generation model used when a writer doesn't pick one explicitly.
  // ─── Model catalog (owner decision 21, 2026-09-24) ─────────────────────────
  // Every model the app can run or evaluate, refreshed daily from OpenRouter
  // and seeded from shared/generationModels.ts CANDIDATE_MODELS. Benchmark
  // scores are Artificial Analysis data: internal use only, admin reads only.
  modelCatalog: defineTable({
    ...catalogFieldsValidator,
    status: catalogStatusValidator,
    source: v.union(v.literal("seed"), v.literal("openrouter")),
    endpointSupport: v.optional(endpointSupportValidator),
    firstSeenAt: v.number(),
    lastSeenAt: v.number(),
    missingSince: v.optional(v.number()),
    renamedFrom: v.optional(v.string()),
    // Set when an admin notice for this row's expiry or removal was raised,
    // so the daily job raises each notice once.
    expiryNoticeFor: v.optional(v.string()),
    goneNoticeAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_modelId", ["modelId"])
    .index("by_gateway_and_canonicalSlug", ["gateway", "canonicalSlug"])
    .index("by_status", ["status"]),

  // The current model per named role, plus the model it replaced (the
  // one-call rollback target). History lives in modelSwitchEvents.
  modelRoleAssignments: defineTable({
    role: modelRoleValidator,
    modelId: v.string(),
    previousModelId: v.optional(v.string()),
    assignedAt: v.number(),
    assignedBy: v.union(v.literal("system"), v.literal("user")),
    assignedByUserId: v.optional(v.id("users")),
    // Last admin notice about this role's production error rate, so a
    // failing model with automatic switching off is announced once a day.
    errorNoticeAt: v.optional(v.number()),
    // "role_split": copied from the role this one was split out of
    // (shared/modelCatalog ROLE_PREDECESSORS), not chosen for it. Cleared
    // by the role's first real switch.
    origin: v.optional(v.literal("role_split")),
    // Written once when a split role gets its first assignment: the
    // predecessor's switch events up to `until` stay part of this role's
    // history, so a rollback made before the split keeps that model out of
    // this role's evaluations. No switch ever changes it.
    inheritedHistory: v.optional(v.object({ role: modelRoleValidator, until: v.number() })),
    // 2026-10-22 widen (model tracks): the track an admin pointed this role
    // at. A row without it (every row written before the tracks) no longer
    // applies: the role follows its policy track (shared/modelCatalog.ts
    // ROLE_POLICIES). modelId then records the track's model at the time.
    track: v.optional(modelTrackValidator),
  }).index("by_role", ["role"]),

  // 2026-10-22 (model tracks): one row per track, the model the track runs
  // now. Absent rows run the track's 2026-10-22 model
  // (shared/modelTracks.ts TRACK_SEED_MODEL_IDS) until the first write.
  // `rolledBackFrom` lists every model the track moved back from (a few per
  // year at most); the daily job never moves the track to one again.
  modelTracks: defineTable({
    track: modelTrackValidator,
    modelId: v.string(),
    previousModelId: v.optional(v.string()),
    switchedAt: v.optional(v.number()),
    lastCheckedAt: v.optional(v.number()),
    // What the last daily check found, for the admin page.
    lastCheckNote: v.optional(v.string()),
    rolledBackFrom: v.array(v.string()),
    // Last admin log line about this track's error rate while automatic
    // updates were off, so it is written at most once a day.
    errorNoticeAt: v.optional(v.number()),
    // 2026-10-23 widen (review): true on a row first written for the
    // deploy-day move, which happened before the row existed, so the new
    // model's calls count over the whole last day rather than from
    // `switchedAt`. Cleared by the next move.
    deployMove: v.optional(v.boolean()),
  }).index("by_track", ["track"]),

  // 2026-10-22: the admin-only model log on /admin/models. Catalog
  // problems (a rename, an expiry, a missing endpoint, a held rollback) are
  // written here instead of the user-facing alerts board.
  modelAdminNotices: defineTable({
    message: v.string(),
    track: v.optional(modelTrackValidator),
    modelId: v.optional(v.string()),
    at: v.number(),
  }).index("by_at", ["at"]),

  // Append-only audit log of every role switch and track move, automatic or
  // manual. Track moves (2026-10-22 widen) carry `track` and no `role`.
  modelSwitchEvents: defineTable({
    role: v.optional(modelRoleValidator),
    track: v.optional(modelTrackValidator),
    fromModelId: v.optional(v.string()),
    toModelId: v.string(),
    kind: v.union(
      v.literal("promotion"),
      v.literal("rollback"),
      v.literal("manual"),
      v.literal("upgrade")
    ),
    reason: v.string(),
    evaluationId: v.optional(v.id("modelEvaluations")),
    evalResults: v.optional(
      v.object({
        candidate: evalSummaryValidator,
        incumbent: evalSummaryValidator,
        gates: v.array(gateResultValidator),
      })
    ),
    costComparison: v.optional(costComparisonValidator),
    errorRate: v.optional(
      v.object({ calls: v.number(), failures: v.number(), errorRate: v.number() })
    ),
    actor: v.union(v.literal("system"), v.literal("user")),
    actorUserId: v.optional(v.id("users")),
    at: v.number(),
  })
    .index("by_role_and_at", ["role", "at"])
    .index("by_at", ["at"])
    // Whether a role was ever rolled back from a model (up to a time), read
    // as one row however long the role's history is.
    .index("by_role_and_kind_and_fromModelId_and_at", ["role", "kind", "fromModelId", "at"])
    // A track's moves, newest first (2026-10-22).
    .index("by_track_and_at", ["track", "at"]),

  // One candidate evaluated for one role against the incumbent on the fixed
  // eval set. Pending rows are queued or running; the rest carry results.
  modelEvaluations: defineTable({
    role: modelRoleValidator,
    modelId: v.string(),
    incumbentModelId: v.string(),
    evalSetVersion: v.string(),
    status: v.union(
      v.literal("queued"),
      v.literal("running"),
      v.literal("passed"),
      v.literal("failed"),
      // A judge grade was missing on either side: never promotes.
      v.literal("incomplete"),
      v.literal("error")
    ),
    // The scheduled run, written in the same transaction as the row so a
    // queued evaluation is never left without one.
    scheduledJobId: v.optional(v.id("_scheduled_functions")),
    // Spend held against the monthly budget while it runs: the most its
    // full request envelope can cost. Released to evalCostUsd at the end.
    reservedCostUsd: v.optional(v.number()),
    // The part of evalCostUsd that is the reserved maximum of requests that
    // were sent but never reported a charge (lost response, timeout).
    unsettledCostUsd: v.optional(v.number()),
    // Set when the claim refused the run for the monthly budget: the
    // reservation it needed. Planning treats the candidate as costing at
    // least this, so it waits until the budget can cover it.
    requiredCostUsd: v.optional(v.number()),
    // When the row's spend counts against a monthly budget: created, then
    // claimed, then settled. Monthly accounting reads this, not createdAt.
    accountedAt: v.optional(v.number()),
    benchmarkScore: v.optional(v.number()),
    incumbentBenchmarkScore: v.optional(v.number()),
    estimatedCostUsd: v.number(),
    candidate: v.optional(evalSummaryValidator),
    incumbent: v.optional(evalSummaryValidator),
    gates: v.optional(v.array(gateResultValidator)),
    // Everything the evaluation spent: candidate, incumbent and judge.
    evalCostUsd: v.optional(v.number()),
    // What happened after the gates: "promoted", or why it was not.
    outcome: v.optional(v.string()),
    error: v.optional(v.string()),
    createdAt: v.number(),
    startedAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
  })
    .index("by_status", ["status"])
    .index("by_role_and_modelId", ["role", "modelId"])
    .index("by_createdAt", ["createdAt"])
    .index("by_accountedAt", ["accountedAt"]),

  // Exact per-model, per-hour request outcomes for the production
  // error-rate rollback: at most one terminal outcome per request, counted
  // apart from billing (a billed malformed response is one failure, never
  // also a success). Billing, auth, rate-limit and network failures are not
  // counted: they say nothing about the model. Nor is an answer cut off at
  // the output limit whose step still succeeds (providers.ts cutOffCounts).
  modelCallBuckets: defineTable({
    model: v.string(),
    hourStart: v.number(),
    shard: v.optional(v.number()),
    successes: v.number(),
    failures: v.number(),
    lastFailureCode: v.optional(v.string()),
    lastFailureCallSite: v.optional(v.string()),
  })
    .index("by_model_and_hourStart", ["model", "hourStart"])
    .index("by_model_and_hourStart_and_shard", ["model", "hourStart", "shard"]),

  // The same outcomes one row per request, kept two days, so the partial
  // hours at the edges of a window are counted to the exact millisecond.
  modelCallOutcomes: defineTable({
    model: v.string(),
    at: v.number(),
    outcome: v.union(v.literal("success"), v.literal("failure")),
  })
    .index("by_model_and_at", ["model", "at"])
    .index("by_at", ["at"]),

  // Owner decision 64 (2026-09-26): the deployment-wide "direct Anthropic is
  // out of credit" latch. At most one row (key "direct"); absent means calls
  // go direct. While it stands, Anthropic calls go straight to the
  // Anthropic-pinned OpenRouter transport; after the cool-down one call
  // (the probe, `probeStartedAt`) tries direct again, and a direct success
  // deletes the row. `noticeId` is the Alerts board notice raised once per
  // latch. Written only by convex/providerCredit.ts.
  anthropicCreditLatch: defineTable({
    key: v.literal("direct"),
    latchedAt: v.number(),
    probeStartedAt: v.optional(v.number()),
    noticeId: v.optional(v.id("errorReports")),
  }).index("by_key", ["key"]),

  appSettings: defineTable({
    key: v.string(),
    value: v.string(),
    updatedBy: v.id("users"),
    updatedAt: v.number(),
    // Optimistic-concurrency version, used only by the workspace rollout
    // master-switch key today. Optional: other settings rows never set it.
    version: v.optional(v.number()),
  }).index("by_key", ["key"]),

  // 2026-09-25 (transcript method): one row per run of the daily sweep of
  // stored files no row holds (`transcripts.sweepUnreferencedStorage`). In
  // "report" mode (the default) it only counts what it would delete; admins
  // read the latest run through `transcripts.getStorageSweepStatus`.
  // Who uploaded a file that no row holds yet (security wave 1, a2 P2-8).
  // Convex does not record an uploader, so the browser claims each
  // transcript original right after uploading it; only the claimant may
  // release it (transcripts.discardTranscriptOriginals) and nobody else may
  // attach it. `storageId` is a plain string on purpose: a claim is not a
  // hold, so the storage sweep and erasure ignore it. Claims older than
  // FRESH_UPLOAD_MS mean nothing and are pruned as new ones arrive.
  uploadClaims: defineTable({
    storageId: v.string(),
    userId: v.id("users"),
    claimedAt: v.number(),
  })
    .index("by_storageId", ["storageId"])
    .index("by_claimedAt", ["claimedAt"]),

  storageSweepRuns: defineTable({
    mode: v.union(v.literal("report"), v.literal("delete")),
    // Files created before this were looked at.
    before: v.number(),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    checked: v.number(),
    // Files no row holds (the ones "delete" removes).
    unreferenced: v.number(),
    unreferencedBytes: v.number(),
    oldestCreatedAt: v.optional(v.number()),
    newestCreatedAt: v.optional(v.number()),
    // A capped sample, as plain strings: a report of files no row holds,
    // deliberately not a storage reference (a v.id("_storage") here would
    // keep them alive).
    sampleFileIds: v.array(v.string()),
    deleted: v.number(),
  }).index("by_startedAt", ["startedAt"]),

  // ─── Round 2 in-app notifications (WS1 spec section 7) ─────────────────────
  // One row per recipient, written only through convex/lib/notify.ts. Kinds,
  // settings keys and copy live in shared/notifications.ts. Rows go with
  // their project (PROJECT_SCOPED_TABLES) and are pruned after 30 days.
  notifications: defineTable({
    userId: v.id("users"),
    kind: v.union(
      v.literal("ideas_ready"),
      v.literal("draft_ready"),
      v.literal("qa_finished"),
      v.literal("handoff"),
      v.literal("invite_accepted"),
      v.literal("client_comment")
    ),
    projectId: v.optional(v.id("projects")),
    generationId: v.optional(v.id("generations")),
    title: v.string(),
    body: v.optional(v.string()),
    href: v.string(),
    dedupeKey: v.string(),
    createdAt: v.number(),
    seenAt: v.optional(v.number()),
  })
    .index("by_userId_and_createdAt", ["userId", "createdAt"])
    .index("by_dedupeKey", ["dedupeKey"])
    .index("by_projectId", ["projectId"]),

  // Per-user notification switches. Absent (no row, or no field) means on.
  notificationSettings: defineTable({
    userId: v.id("users"),
    ideasReady: v.optional(v.boolean()),
    draftReady: v.optional(v.boolean()),
    qaFinished: v.optional(v.boolean()),
    handoff: v.optional(v.boolean()),
    inviteAccepted: v.optional(v.boolean()),
    clientComment: v.optional(v.boolean()),
  }).index("by_userId", ["userId"]),
});
