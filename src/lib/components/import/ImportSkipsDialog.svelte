<!--
  "Not taken in" (2026-12-10, import at scale): every file a run left out,
  could not send, or Banhall refused, each with its reason in plain words
  (importSkips.ts). Opened from the status line ("12 files not taken in.
  See which"), where it lists this tab's own run, and from a History row,
  where it lists that batch's from the server (ingestion.importSkips).

  A file in Deleted has "Put back" (ingestion.restoreItems). "Try again"
  sends again the files this tab still holds that could not be read, sent
  or were refused; a file added in another tab or an earlier visit has to
  be added again. The list downloads as a CSV.
-->
<script lang="ts">
  import { useMutation, usePaginatedQuery } from "convex-svelte";
  import { useAuth } from "@mmailaender/convex-better-auth-svelte/svelte";
  import { toast } from "svelte-sonner";
  import { api } from "../../../../convex/_generated/api";
  import type { Id } from "../../../../convex/_generated/dataModel";
  import FormDialog from "$lib/components/ui/FormDialog.svelte";
  import { formCancel, formPrimary } from "$lib/components/ui/formDialog";
  import { userErrorMessage } from "$lib/errors";
  import { IMPORT_TOAST } from "./importActions";
  import { skippedText } from "./importEdit";
  import { importSkipsRef } from "./importContract";
  import { canRetry, downloadSkipsCsv, skipReasonText, skipSizeText, type SkipEntry } from "./importSkips";
  import { plural } from "./importFormat";
  import { SHEET_SMALL, SHEET_TEXT, SHOW_MORE } from "./sheetLayout";

  let {
    open = $bindable(false),
    entries = null,
    batchId = null,
    canTryAgain = false,
    onTryAgain,
  }: {
    open?: boolean;
    /** This tab's own list; when null, the batch's list is read from the server. */
    entries?: readonly SkipEntry[] | null;
    batchId?: Id<"importBatches"> | null;
    /** This tab holds files that Try again can send. */
    canTryAgain?: boolean;
    onTryAgain?: () => void;
  } = $props();

  const PAGE = 50;
  const auth = useAuth();
  const serverQ = usePaginatedQuery(
    importSkipsRef,
    () => (open && entries === null && batchId && auth.isAuthenticated ? { batchId } : "skip"),
    { initialNumItems: PAGE }
  );
  const rows = $derived<SkipEntry[]>(
    entries
      ? [...entries]
      : serverQ.results.map((row) => ({
          path: row.path,
          ...(typeof row.size === "number" ? { size: row.size } : {}),
          reason: row.reason,
          ...(row.detail ? { detail: row.detail } : {}),
          ...(row.itemId ? { itemId: row.itemId } : {}),
        }))
  );
  const loading = $derived(entries === null && serverQ.status === "LoadingFirstPage" && !serverQ.error);
  /** The batch's list could not be read: no count (it would say "0 files" over the error). */
  const loadFailed = $derived(entries === null && Boolean(serverQ.error));
  const retryable = $derived(rows.some((row) => canRetry(row.reason)));

  const restoreItems = useMutation(api.ingestion.restoreItems);
  let putBack = $state<Set<string>>(new Set());
  // Each opening starts afresh: a file put back before may be in Deleted again by now.
  $effect(() => {
    if (!open) putBack = new Set();
  });

  async function restore(itemId: Id<"ingestionItems">) {
    try {
      const result = await restoreItems({ ids: [itemId] });
      // Only a file the server put back says so; one it left (gone, or no longer on Deleted) keeps its button.
      if (result.changedIds.includes(itemId)) {
        putBack = new Set([...putBack, itemId]);
        return;
      }
      toast.error(skippedText(result.skipped, "deleted") || "The file could not be put back.", IMPORT_TOAST);
    } catch (error) {
      toast.error(userErrorMessage(error, "The file could not be put back."), IMPORT_TOAST);
    }
  }

  function folderOf(path: string): string {
    const slash = path.lastIndexOf("/");
    return slash === -1 ? "" : path.slice(0, slash);
  }
</script>

{#snippet footer()}
  <button type="button" data-import-skips-csv disabled={rows.length === 0} onclick={() => downloadSkipsCsv(rows)} class={formCancel}>Download as CSV</button>
  {#if canTryAgain && retryable && onTryAgain}
    <button
      type="button"
      data-import-skips-retry
      onclick={() => {
        open = false;
        onTryAgain();
      }}
      class={formPrimary}
    >Try again</button>
  {:else}
    <button type="button" onclick={() => (open = false)} class={formPrimary}>Done</button>
  {/if}
{/snippet}

<FormDialog
  bind:open
  title="Files not taken in"
  description={loading || loadFailed ? undefined : `${plural(rows.length, "file")}${entries === null && serverQ.status === "CanLoadMore" ? " so far" : ""}, each with the reason.`}
  width={720}
  testId="import-skips-dialog"
  {footer}
>
  {#if loading}
    <p role="status" class={`${SHEET_TEXT} text-ink-secondary`}>Loading the list...</p>
  {:else if loadFailed}
    <p role="alert" class={`${SHEET_TEXT} text-ink-secondary`}>The list could not be loaded.</p>
  {:else if rows.length === 0}
    <p class={`${SHEET_TEXT} text-ink-secondary`}>Every file was taken in.</p>
  {:else}
    <ul class="flex flex-col" data-import-skips-list>
      {#each rows as row, index (`${row.path}-${index}`)}
        {@const folder = folderOf(row.path)}
        <li data-import-skip={row.reason} class="flex items-start gap-4 border-t border-line-soft py-2.5 first:border-t-0">
          <div class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class={`truncate ${SHEET_TEXT} text-ink`} title={row.path}>{row.path.split("/").pop()}</span>
            {#if folder}
              <span class={`truncate ${SHEET_SMALL} text-ink-muted`} title={folder}>{folder}</span>
            {/if}
            <span class={`${SHEET_SMALL} text-ink-secondary`} data-import-skip-reason>{skipReasonText(row)}</span>
          </div>
          <span class={`shrink-0 pt-px tabular-nums ${SHEET_SMALL} text-ink-muted`}>{skipSizeText(row.size)}</span>
          {#if row.reason === "in_deleted" && row.itemId}
            {#if putBack.has(row.itemId)}
              <span class={`shrink-0 ${SHEET_SMALL} text-ink-muted`}>Put back</span>
            {:else}
              <button type="button" data-import-skip-put-back class={`shrink-0 ${SHOW_MORE}`} onclick={() => void restore(row.itemId!)}>Put back</button>
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
    {#if entries === null && (serverQ.status === "CanLoadMore" || serverQ.status === "LoadingMore")}
      <div class="border-t border-line-soft pt-2.5">
        <button type="button" class={SHOW_MORE} disabled={serverQ.status === "LoadingMore"} onclick={() => serverQ.loadMore(PAGE)}>
          {serverQ.status === "LoadingMore" ? "Loading..." : `Show ${PAGE} more`}
        </button>
      </div>
    {/if}
  {/if}
</FormDialog>
