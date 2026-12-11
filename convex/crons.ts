import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { checkProductionErrorsRef, refreshCatalogRef } from "./lib/modelCatalogRefs";
import { intakeDraftRefs } from "./lib/intakeDraftRefs";
import { CHAT_TURN_STALE_MINUTES } from "./chatV2";

const crons = cronJobs();

// Decision 65: a failed, obsolete or cancelled Brief preparation's content
// is deleted 24 hours after it ended, in bounded batches.
// Decision 65, stage 2: private intake drafts expire 24 hours after their
// last edit (7 days at most); their content is purged within the hour.
crons.interval(
  "expire and purge intake drafts",
  { minutes: 15 },
  intakeDraftRefs.sweepIntakeDrafts,
  {}
);

// 2026-10-26 (Phase B4): files whose text changed get their search pieces.
crons.interval(
  "cut search pieces of changed files",
  { minutes: 1 },
  internal.searchPieces.sweepDueSearchPieces,
  {}
);

// 2026-10-26 (Phase B4): files with new text get labels.
crons.interval(
  "label changed files",
  { minutes: 1 },
  internal.fileLabels.sweepDueFileLabels,
  {}
);

// 2026-11-12 (Import page): a file is New for 24 hours after it arrives;
// its flag is cleared in bounded batches so the bands' New counts follow.
crons.interval(
  "clear New on imported files after 24 hours",
  { minutes: 15 },
  internal.ingestion.clearExpiredNew,
  {}
);

// 2026-12-10 (Import at real scale): a file whose read stopped without a
// result is sent back to be read once, then marked "reading stopped".
crons.interval(
  "retry or fail imported files whose read stopped",
  { minutes: 15 },
  internal.ingestion.reapStuckReads,
  {}
);

crons.interval(
  "purge stale Brief preparations",
  { hours: 1 },
  internal.briefPreparations.purgeStalePreparations,
  {}
);

crons.interval(
  "recover stale report generations",
  { minutes: 10 },
  internal.generations.failStaleGenerations,
  { olderThanMinutes: 30 }
);

// Stuck-state reapers: a hard action death (deploy restart, timeout, OOM)
// strands a "running" row with no catch block left to fail it, and the UI
// spins forever behind an is-running guard. Each sweep is a cheap indexed
// read when healthy.
crons.interval(
  "recover stale PD reviews",
  { minutes: 10 },
  internal.pdReviews.failStalePdReviews,
  { olderThanMinutes: 15 }
);
crons.interval(
  "recover stale post-QA passes",
  { minutes: 10 },
  internal.generations.failStalePostQa,
  { olderThanMinutes: 15 }
);
// A crashed chat reply holds its thread until this sweep (review r1 P3-3):
// every 2 minutes, for turns past the 540 s stream window plus 5 minutes.
// Phase C (W3, review R2 P2-1): a conversation delete whose purge stalled
// (a failed run is not retried) is started again.
crons.interval(
  "resume stalled conversation deletes",
  { minutes: 5 },
  internal.chatV2.resumeStalledThreadPurges,
  {}
);
crons.interval(
  "recover stale chat turns",
  { minutes: 2 },
  internal.chatV2.failStaleChatTurns,
  { olderThanMinutes: CHAT_TURN_STALE_MINUTES }
);

// Learning loop: nightly safety nets for the feedback digests. The main
// triggers are debounced scheduling from saveQaItemFeedback / scoreCandidate;
// the actions no-op when there is no new feedback since the active digest.
crons.cron(
  "refresh QA calibration digest",
  "0 8 * * *", // ~3am ET, outside working hours
  internal.ai.learning.generateQaCalibrationDigest
);
crons.cron(
  "refresh draft style digest",
  "15 8 * * *",
  internal.ai.learning.generateDraftStyleDigest
);
// 2026-10-27 (Phase E, E1a): writer memory. Suggestions for writers with new
// Step-by-step signals, and dismissed suggestions' text cleared after 90 days.
crons.cron(
  "suggest writer preferences",
  "30 8 * * *",
  internal.writerMemory.scheduleNightlyRuns,
  {}
);
crons.cron(
  "clear dismissed preference texts",
  "45 8 * * *",
  internal.writerMemory.clearDismissedTexts,
  {}
);
crons.cron(
  "withdraw preference suggestions of erased work",
  "50 8 * * *",
  internal.writerMemory.withdrawBrokenSuggestions,
  {}
);
crons.interval(
  "reconcile stalled oversight rebuilds",
  { minutes: 5 },
  internal.oversight.sweepStalled
);
// Retired 2026-11-21: My work backfill is complete; manual admin resume remains
// available via `myWorkBackfill.resume` without 5-minute idle cron polling.

// Model catalog (owner decision 21, amended 2026-10-22 and 2026-10-23):
// refresh from OpenRouter and log expiring or removed models for admins
// every day; move each tier to its newest version, once it passes a
// readiness check, on Mondays only (08:45 UTC, 04:45 Toronto in summer and
// 03:45 in winter). Never switches a role to another vendor or tier. After
// the learning digests, still outside working hours.
crons.cron(
  "refresh model catalog",
  "45 8 * * 0,2-6",
  refreshCatalogRef,
  {}
);
crons.cron(
  "move model tiers to their newest version",
  "45 8 * * 1",
  refreshCatalogRef,
  { moveTiers: true }
);
// A tier's new model that fails too often in its first 7 days is moved
// back within the hour (2026-10-23), at a quarter past so it never runs
// beside the refresh.
crons.cron(
  "move a failing model tier back",
  "15 * * * *",
  checkProductionErrorsRef,
  {}
);

// Files no row holds once they are a day old (an upload whose save never
// ran): they hold interview text that project erasure can never find.
// Reports only until an admin sets storage.sweepUnreferenced to "delete".
crons.cron(
  "release unreferenced files",
  "30 9 * * *",
  internal.transcripts.sweepUnreferencedStorage,
  {}
);

// Error reports: bug reports older than 30 days are deleted, a bounded batch
// at a time (review r1 P2-2). Feature requests are kept.
crons.cron(
  "prune old error reports",
  "50 9 * * *",
  internal.errorReports.pruneOldErrorReports,
  {}
);

// Round 2 in-app notifications older than 30 days are deleted, 200 per
// transaction; the mutation reschedules itself while more remain.
crons.cron(
  "prune notifications",
  "10 10 * * *",
  internal.notifications.pruneOld,
  {}
);

// B1, second part (2026-10-27): a removed company file's stored text
// versions once no draft uses them (a draft using one may have been erased
// since the file was removed); one page a run, the next scheduled.
crons.cron(
  "sweep unused company file text versions",
  "20 10 * * *",
  internal.sourceTextSweep.sweepCompanyTextVersions,
  {}
);

// F2 (2026-10-27): a project copy whose runner stopped (its lease ran out)
// is taken up again, so no copy is left half done and no draft waits on it.
crons.interval(
  "resume stalled project copies",
  { minutes: 1 },
  internal.projectDuplication.resumeStalledProjectCopies,
  {}
);
// Company merge file moves run on their own 5-minute cadence instead of
// riding on the 1-minute project copy cron.
crons.interval(
  "resume stalled company file moves",
  { minutes: 5 },
  internal.clients.resumeStalledCompanyFileMoves,
  {}
);
// F2 review, round 3: the clones a stopped copy runner stored but never
// attached, in their own transactions (continuing while there is more).
crons.interval(
  "delete stray project copy clones",
  { minutes: 10 },
  internal.projectDuplication.reconcileProjectCopyClones,
  {}
);
// Stuck-state reapers for financial uploads and transcript fact extraction runs.
crons.interval(
  "recover stale financial uploads",
  { minutes: 10 },
  internal.financial.failStaleFinancialUploads,
  { olderThanMinutes: 15 }
);
crons.interval(
  "recover stale transcript fact runs",
  { minutes: 10 },
  internal.transcripts.failStaleTranscriptFactRuns,
  { olderThanMinutes: 15 }
);

// Daily bounded retention pruners for high-volume operational tables.
// Raw aiUsage rows are preserved until historical reports read complete rollups.
crons.cron(
  "prune old rerank outcomes",
  "40 10 * * *",
  internal.learningHealth.pruneOldRerankOutcomes,
  {}
);
crons.cron(
  "prune old report views",
  "50 10 * * *",
  internal.reportViews.pruneOldReportViews,
  {}
);

// 2026-11-18 (second): the Brain check lists the last three fiscal years
// first; which part a waiting PD is in is stored when it is written. Just
// after New Year (UTC) every waiting PD is written again, so last year's
// oldest recent year moves to the second part, ordered by writer weight.
crons.cron(
  "move the Brain check's recent years at New Year",
  "10 0 1 1 *",
  internal.ingestion.rerankBrainCheck,
  {}
);

export default crons;

