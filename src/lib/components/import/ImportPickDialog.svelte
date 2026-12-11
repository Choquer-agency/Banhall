<!--
  What a pick is, asked once before anything is sent (2026-12-10, import at
  scale; importPick.ts reads the pick).

  - A folder of companies (the Applications folder): its company folders,
    each with a tick. The client template, potential clients and archives
    start unticked. So does a folder that looks like a fiscal year folder
    (it is listed with a plain note, never hidden). Unticked folders are not
    sent; they are listed under "Not taken in" as "Its company folder was
    not ticked".
  - A fiscal year folder ("2026 - Jul 31"), a stage folder ("Submitted") or
    loose files: "Which company is this folder from?", a company picker that
    also takes a new company's name, the fiscal year where no folder or file
    name gives it, and for loose files an optional category. "Sort them
    later" sends them without a company, to be sorted on To review.
  - A folder Banhall cannot place (no fiscal year folders in it and not a
    company it knows, such as "Financial Info" or "Project 01"): the same
    question, with the folder's own name on the list as a new company but
    not picked: a new company's folder is two clicks, and no other folder is
    made a company without someone choosing it. No "Sort them later" here:
    sent as it is, the folder's own name would be taken as the company.

  Cancel sends nothing.
-->
<script lang="ts">
  import { untrack } from "svelte";
  import { useQuery } from "convex-svelte";
  import { useAuth } from "@mmailaender/convex-better-auth-svelte/svelte";
  import { api } from "../../../../convex/_generated/api";
  import FormDialog from "$lib/components/ui/FormDialog.svelte";
  import Checkbox from "$lib/components/ui/Checkbox.svelte";
  import SelectInput from "$lib/components/ui/SelectInput.svelte";
  import { formCancel, formError, formField, formFieldAction, formLabel, formPrimary, formSelect } from "$lib/components/ui/formDialog";
  import { dashboardCompanyKey } from "../../../../shared/dashboardProjection";
  import { CATEGORY_LABELS, formatCount, plural } from "./importFormat";
  import type { ImportCategory } from "./importContract";
  import {
    checklistNote,
    closestCompany,
    companyQuestion,
    folderNameOf,
    needsChecklist,
    needsCompany,
    offersSortLater,
    tickedByDefault,
    yearLabelOk,
    type ChecklistAnswer,
    type CompanyAnswer,
    type PickRoot,
  } from "./importPick";

  let {
    open = $bindable(false),
    roots,
    onDone,
  }: {
    open?: boolean;
    /** The pick, read; the dialog shows only what it needs asked. */
    roots: PickRoot[];
    /** The answers: the ticked company folders, and the company (null for "Sort them later"). */
    onDone: (answers: { checklist: ChecklistAnswer | null; answer: CompanyAnswer | null }) => void;
  } = $props();

  const auth = useAuth();
  const clientsQ = useQuery(api.ingestion.searchCanonicalClients, () => (open && auth.isAuthenticated ? { text: "" } : "skip"));

  const containers = $derived(roots.filter((root) => root.kind === "container"));
  const askChecklist = $derived(needsChecklist(roots));
  const askCompany = $derived(needsCompany(roots));
  const sortLater = $derived(offersSortLater(roots));
  const question = $derived(askCompany ? companyQuestion(roots) : null);
  const hasLoose = $derived(roots.some((root) => root.kind === "loose"));

  /** Ticked company folders, per folder of companies. */
  let ticked = $state<Record<string, string[]>>({});
  let company = $state("");
  let year = $state("");
  let category = $state("");
  let created = $state<string[]>([]);
  let tried = $state(false);
  // Plain, not $state: a proxied copy would never equal the roots again.
  let seeded: PickRoot[] | null = null;

  const companyNames = $derived([...(clientsQ.data ?? []).map((client) => client.displayName), ...created]);
  const companyItems = $derived(
    [...new Set(companyNames)].sort((a, b) => a.localeCompare(b)).map((name) => ({ value: name, label: name }))
  );

  // A new pick starts from its own first answers.
  $effect(() => {
    if (!open || seeded === roots) return;
    seeded = roots;
    ticked = Object.fromEntries(containers.map((root) => [root.name, (root.companies ?? []).filter(tickedByDefault)]));
    year = question?.year ?? "";
    category = "";
    created = [];
    tried = false;
    company = "";
  });
  /** Puts a name on the company list as a new company, once. */
  function offer(name: string) {
    untrack(() => {
      if (!companyNames.includes(name)) created = [...created, name];
    });
  }
  /** Folders Banhall could not place in this pick, whatever else was picked with them. */
  const unplaced = $derived(roots.filter((root) => root.kind === "unknown").length);
  // A folder Banhall could not place offers its own name as a new company,
  // as it is (never matched to a company with a similar name: "Technical" is
  // not "Technical Solutions"), whether or not the company list loads, but
  // never picks it: "Financial Info" must not become a company with one click.
  $effect(() => {
    const folderName = question?.folderName;
    if (open && folderName) offer(folderName);
  });
  // The guess from the PD names, matched only to a company Banhall has once
  // the list has loaded (never to a name offered here). Several folders asked
  // about at once may be different companies, so nothing is picked for them.
  $effect(() => {
    const guess = question?.guess;
    const folderName = question?.folderName ?? null;
    if (!open || company || clientsQ.data === undefined || !guess) return;
    const match = closestCompany(guess, (clientsQ.data ?? []).map((client) => client.displayName));
    if (!match) offer(guess);
    const ownFolder = !match && folderName !== null && dashboardCompanyKey(guess) === dashboardCompanyKey(folderName);
    if (unplaced <= 1 && !ownFolder) company = match ?? guess;
  });

  const fileCount = $derived(roots.reduce((sum, root) => sum + root.files.length, 0));
  const tickedCount = $derived(Object.values(ticked).reduce((sum, names) => sum + names.length, 0));
  const companyTotal = $derived(containers.reduce((sum, root) => sum + (root.companies?.length ?? 0), 0));
  const yearProblem = $derived.by(() => {
    if (!question?.askYear) return null;
    const text = year.trim();
    if (!text) return question.yearRequired ? "Give the fiscal year, for example 2026 - Jul 31." : null;
    return yearLabelOk(text) ? null : "Write the fiscal year with its year, for example 2026 - Jul 31.";
  });
  // A name that cleans to nothing as a folder ("..") would be dropped without a word (importPick.ts planPick).
  const companyProblem = $derived(askCompany && !folderNameOf(company) ? "Pick a company, or type a new company's name." : null);

  const title = $derived(
    askCompany
      ? question?.what === "loose"
        ? "Which company are these files from?"
        : unplaced > 1
          ? "Which company are these folders from?"
          : "Which company is this folder from?"
      : "Which company folders should go in?"
  );
  const description = $derived(
    askCompany
      ? question?.what === "loose"
        ? `${plural(fileCount, "file")} in no company folder.`
        : unplaced > 1
          ? "Banhall cannot tell which company these folders belong to."
          : question?.what === "folder" && question.folderName
            ? `Banhall cannot tell which company "${question.folderName}" belongs to. If it is a new company's own folder, pick "${question.folderName}".`
            : `The folder you picked sits inside a company's folder (${roots.find((root) => root.kind === "year" || root.kind === "stage")?.name ?? ""}).`
      : `${formatCount(tickedCount)} of ${plural(companyTotal, "company folder")} ticked.`
  );

  const CATEGORY_CHOICES: ImportCategory[] = ["final_pd", "draft", "review_copy", "transcript", "supporting", "company_file"];
  const categoryItems = [
    { value: "", label: "Let Banhall decide" },
    ...CATEGORY_CHOICES.map((value) => ({ value, label: CATEGORY_LABELS[value] })),
  ];

  function checklist(): ChecklistAnswer | null {
    if (!askChecklist) return null;
    return new Map(containers.map((root) => [root.name, new Set(ticked[root.name] ?? [])]));
  }

  function setTicked(rootName: string, name: string, on: boolean) {
    const current = new Set(ticked[rootName] ?? []);
    if (on) current.add(name);
    else current.delete(name);
    ticked = { ...ticked, [rootName]: [...current] };
  }

  function finish(withCompany: boolean) {
    tried = true;
    if (withCompany && (companyProblem || yearProblem)) return;
    // A folder Banhall could not place is never sent with no company.
    if (!withCompany && askCompany && !sortLater) return;
    const answer: CompanyAnswer | null =
      withCompany && askCompany
        ? {
            companyName: company.trim(),
            fiscalYearLabel: question?.askYear ? year.trim() || null : null,
            category: hasLoose && category ? (category as ImportCategory) : null,
          }
        : null;
    open = false;
    onDone({ checklist: checklist(), answer });
  }
</script>

{#snippet footer()}
  <button type="button" data-import-pick-cancel onclick={() => (open = false)} class={formCancel}>Cancel</button>
  {#if sortLater}
    <button type="button" data-import-pick-later onclick={() => finish(false)} class={formCancel}>Sort them later</button>
  {/if}
  <button type="button" data-import-pick-done disabled={askChecklist && tickedCount === 0 && !askCompany} onclick={() => finish(true)} class={formPrimary}>
    Add the files
  </button>
{/snippet}

<FormDialog bind:open {title} {description} width={560} testId="import-pick-dialog" {footer}>
  <div class="flex flex-col gap-5">
    {#if askCompany && question}
      <div class="flex flex-col gap-3.5" data-import-pick-company>
        <div class="flex flex-col gap-1.5">
          <span class={formLabel} id="import-pick-company-label">Company</span>
          <SelectInput
            bind:value={company}
            items={companyItems}
            placeholder="Find or add a company"
            ariaLabel="Company"
            class={formSelect}
            onCreate={(name) => {
              const clean = name.trim();
              if (!clean) return;
              if (!created.includes(clean)) created = [...created, clean];
              company = clean;
            }}
          />
          {#if tried && companyProblem}
            <p role="alert" class={formError}>{companyProblem}</p>
          {/if}
        </div>
        {#if question.askYear}
          <div class="flex flex-col gap-1.5">
            <label for="import-pick-year" class={formLabel}>Fiscal year{question.yearRequired ? "" : " (if the file names do not say)"}</label>
            <input
              id="import-pick-year"
              bind:value={year}
              autocomplete="off"
              placeholder="2026 - Jul 31"
              data-import-pick-year
              class={`field-control ${formField}`}
            />
            {#if tried && yearProblem}
              <p role="alert" class={formError}>{yearProblem}</p>
            {/if}
          </div>
        {/if}
        {#if hasLoose}
          <div class="flex flex-col gap-1.5">
            <span class={formLabel}>Category (optional)</span>
            <SelectInput bind:value={category} items={categoryItems} placeholder="Let Banhall decide" ariaLabel="Category" class={formSelect} />
          </div>
        {/if}
      </div>
    {/if}

    {#each containers as root (root.name)}
      {@const names = root.companies ?? []}
      <div class="flex flex-col gap-2" data-import-pick-checklist={root.name}>
        <div class="flex items-center justify-between gap-3">
          <span class={formLabel}>Company folders in {root.name}</span>
          <span class="flex items-center gap-3">
            <button type="button" class={formFieldAction} onclick={() => (ticked = { ...ticked, [root.name]: [...names] })}>Tick all</button>
            <button type="button" class={formFieldAction} onclick={() => (ticked = { ...ticked, [root.name]: [] })}>Clear</button>
          </span>
        </div>
        <div class="max-h-[18rem] overflow-y-auto rounded-lg border border-line-soft px-3 py-2">
          <ul class="flex flex-col gap-1.5">
            {#each names as name (name)}
              {@const note = checklistNote(name)}
              <li>
                <Checkbox
                  checked={(ticked[root.name] ?? []).includes(name)}
                  onCheckedChange={(on) => setTicked(root.name, name, on === true)}
                  data-import-pick-company-folder={name}
                >
                  {#snippet label()}
                    {name}{#if note}<span data-import-pick-folder-note class="ml-1.5 text-[0.8125rem] leading-[calc(18/13)] text-ink-muted">{note}</span>{/if}
                  {/snippet}
                </Checkbox>
              </li>
            {/each}
          </ul>
        </div>
      </div>
    {/each}
  </div>
</FormDialog>
