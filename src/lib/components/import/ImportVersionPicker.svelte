<!--
  The version menu under a file's Version cell (board ao5): the four stages
  in words ("W - work in progress", "R - in review", "T - final (to be submitted)",
  "S - final (submitted)"), then the numbers 0 to 9. It starts on the file's
  own stage. Picking a stage saves it at once with the file's number (0 when
  it has none) and keeps the menu open, so someone changing S0 to T0 sees it
  saved with one click and can still pick a number (live QA fixes, 2026-11-11).
  The tick follows the clicks while the menu is open, not saves reading back.
  Picking a number saves the stage shown with that number and closes the menu.
  A stage the server refuses goes back to the file's own. Final PDs, drafts
  and review copies only.
-->
<script lang="ts">
  import type { Snippet } from "svelte";
  import { Popover } from "bits-ui";
  import { CheckIcon } from "phosphor-svelte";
  import { VERSION_CODES, VERSION_NUMBERS, type VersionCode } from "./importEdit";
  import { CHOICE_ROW, POPOVER_CARD, SHEET_SMALL } from "./sheetLayout";

  let {
    code,
    number,
    trigger,
    onPick,
  }: {
    code: VersionCode | undefined;
    number: number | undefined;
    trigger: Snippet<[{ props: Record<string, unknown> }]>;
    /** Saves the version; true when it was saved. */
    onPick: (version: { code: VersionCode; number: number }) => Promise<boolean> | boolean | void;
  } = $props();

  let open = $state(false);
  let stage = $state<VersionCode>("T");
  // The stage last sent to be saved while this menu is open.
  let sent: VersionCode | undefined;
  // The file's own stage, each time the menu opens. A save reading back while
  // it is open never moves the tick: a quick second pick would be undone.
  let wasOpen = false;
  $effect.pre(() => {
    if (open && !wasOpen) {
      stage = code ?? "T";
      sent = undefined;
    }
    wasOpen = open;
  });

  async function pickStage(value: VersionCode) {
    stage = value;
    if (value === (sent ?? code)) return;
    sent = value;
    const saved = await onPick({ code: value, number: number ?? 0 });
    if (saved !== false) return;
    // Refused: forget it, and show the file's own stage again unless another was picked since.
    if (sent === value) sent = undefined;
    if (stage === value) stage = code ?? "T";
  }

  function pickNumber(value: number) {
    open = false;
    if (stage === code && value === number) return;
    void onPick({ code: stage, number: value });
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger>
    {#snippet child({ props })}
      {@render trigger({ props })}
    {/snippet}
  </Popover.Trigger>
  <Popover.Portal>
    <Popover.Content side="bottom" align="start" sideOffset={4} collisionPadding={12} class={`${POPOVER_CARD} w-[13.5rem] p-1.5`} data-import-version-menu>
      <p class={`px-2 pb-1 pt-1 ${SHEET_SMALL} text-ink-muted`}>Stage</p>
      <div role="group" aria-label="Stage" class="flex flex-col">
        {#each VERSION_CODES as entry (entry.code)}
          <button
            type="button"
            aria-pressed={stage === entry.code}
            data-import-version-code={entry.code}
            onclick={() => void pickStage(entry.code)}
            class={CHOICE_ROW}
          >
            <span class="min-w-0 flex-1">{entry.label}</span>
            {#if stage === entry.code}<CheckIcon size="0.875rem" aria-hidden="true" class="shrink-0 text-primary-selected" />{/if}
          </button>
        {/each}
      </div>
      <div class="mx-1 my-1.5 h-px bg-line-soft" aria-hidden="true"></div>
      <p class={`px-2 pb-1 ${SHEET_SMALL} text-ink-muted`}>Number</p>
      <div role="group" aria-label="Number" class="grid grid-cols-5 gap-0.5 px-1 pb-1">
        {#each VERSION_NUMBERS as value (value)}
          {@const now = stage === code && value === number}
          <button
            type="button"
            aria-label={`${stage}${value}`}
            aria-pressed={now}
            data-import-version-number={value}
            onclick={() => pickNumber(value)}
            class={`flex h-7 items-center justify-center rounded-md text-[0.8125rem] leading-[calc(18/13)] tabular-nums outline-none transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-fir motion-reduce:transition-none pointer-coarse:h-11 ${now ? "bg-primary-selected text-white" : "text-ink hover:bg-primary-wash"}`}
          >{value}</button>
        {/each}
      </div>
    </Popover.Content>
  </Popover.Portal>
</Popover.Root>
