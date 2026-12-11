<!--
  Searchable single-select built on bits-ui Combobox. Use in forms ("md", 42px)
  and compact toolbars ("sm"). Closed state shows selected label; open state lets
  users type to filter long option lists.
-->
<script lang="ts">
  import { Combobox } from "bits-ui";

  let {
    value = $bindable(""),
    items,
    placeholder = "Select…",
    ariaLabel,
    id,
    size = "md",
    disabled = false,
    openOnFocus = true,
    class: className = "",
    onValueChange,
    onCreate,
  }: {
    value?: string;
    items: readonly { value: string; label: string }[];
    placeholder?: string;
    /** Accessible name for the input; defaults to the placeholder. */
    ariaLabel?: string;
    id?: string;
    size?: "md" | "sm";
    disabled?: boolean;
    openOnFocus?: boolean;
    class?: string;
    onValueChange?: (value: string) => void;
    /** When set, typing a value that matches no option offers an "Add …" row. */
    onCreate?: (label: string) => void;
  } = $props();

  let open = $state(false);
  let searchValue = $state("");
  let inputRef = $state<HTMLElement | null>(null);

  // The dropdown renders through a portal, outside any ancestor
  // [data-workspace-theme] scope. Re-declare the dark scope on the portaled
  // content when the trigger sits inside it (same pattern as UserMenu /
  // MyWorkCard) so the popup matches the trigger's theme.
  const portalTheme = $derived(
    inputRef?.closest('[data-workspace-theme="dark"]') ? "dark" : undefined
  );

  const selected = $derived(items.find((i) => i.value === value));
  const query = $derived(searchValue.trim().toLowerCase());
  const filteredItems = $derived(
    query
      ? items.filter(
          (item) =>
            item.label.toLowerCase().includes(query) ||
            item.value.toLowerCase().includes(query)
        )
      : items
  );

  /**
   * The "Add" row's own value: it is an option like the others, so the arrow
   * keys reach it even when the typed name is part of an existing option
   * ("Halden" with "Halden Foods" listed). Never kept as the value.
   */
  const CREATE_VALUE = "\u0000select-input-create";

  function handleValueChange(next: string) {
    if (next === CREATE_VALUE) {
      handleCreate();
      return;
    }
    value = next;
    searchValue = "";
    onValueChange?.(next);
  }

  // Offer "Add …" only when the typed text matches no existing label exactly.
  const canCreate = $derived(
    Boolean(
      onCreate &&
        searchValue.trim() &&
        !items.some((i) => i.label.toLowerCase() === searchValue.trim().toLowerCase())
    )
  );

  function handleCreate() {
    const label = searchValue.trim();
    if (!label) return;
    searchValue = "";
    open = false;
    onCreate?.(label);
  }

  // bits-ui's Combobox.Input is uncontrolled, so it renders the placeholder on
  // mount even when a value is selected. Sync the DOM value whenever closed so
  // the closed state always shows the selected label.
  $effect(() => {
    if (!open && inputRef instanceof HTMLInputElement) {
      inputRef.value = selected?.label ?? "";
    }
  });
</script>

<!-- The "Add" row's value is never written back: the root keeps showing the value chosen. -->
<Combobox.Root
  type="single"
  bind:value={
    () => value,
    (next) => {
      if (next !== CREATE_VALUE) value = next;
    }
  }
  bind:open
  {disabled}
  allowDeselect={false}
  onValueChange={handleValueChange}
  onOpenChangeComplete={(nextOpen) => {
    if (!nextOpen) searchValue = "";
  }}
>
  <div class={`relative ${className}`}>
    <Combobox.Input
      {id}
      bind:ref={inputRef}
      defaultValue={selected?.label ?? ""}
      placeholder={placeholder}
      aria-label={ariaLabel ?? placeholder}
      disabled={disabled}
      onfocus={(e) => {
        if (!openOnFocus) return;
        open = true;
        searchValue = "";
        e.currentTarget.select();
      }}
      onclick={(e) => {
        open = true;
        searchValue = "";
        e.currentTarget.select();
      }}
      oninput={(e) => {
        open = true;
        searchValue = e.currentTarget.value;
      }}
      onkeydown={(e) => {
        // Enter adds a typed name that matches no option, so the keyboard can add one too.
        if (e.key === "Enter" && canCreate && filteredItems.length === 0) {
          e.preventDefault();
          handleCreate();
        }
      }}
      class={`field-control w-full pr-8 text-left font-normal placeholder:text-gray-400 disabled:opacity-50 ${
        size === "md"
          ? "h-11 rounded-lg px-3.5 text-sm"
          : "h-11 rounded-md px-2 text-xs sm:h-7"
      } ${selected?.value ? "text-gray-900" : "text-gray-500"}`}
    />
    <Combobox.Trigger
      aria-label="Toggle options"
      class={`absolute right-2 top-1/2 flex -translate-y-1/2 items-center justify-center text-gray-400 ${
        size === "md" ? "h-7 w-7" : "h-5 w-5"
      }`}
    >
      <svg class="h-3.5 w-3.5 flex-none" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
        <path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" />
      </svg>
    </Combobox.Trigger>
  </div>
  <Combobox.Portal>
    <Combobox.Content
      sideOffset={4}
      data-workspace-theme={portalTheme}
      class="select-pop z-[150] max-h-72 w-[var(--bits-combobox-anchor-width)] min-w-[var(--bits-combobox-anchor-width)] max-w-[32rem] overflow-hidden rounded-md border border-gray-200 bg-surface shadow-lg"
    >
      <Combobox.Viewport class="max-h-72 overflow-y-auto">
        {#each filteredItems as item (item.value)}
          <Combobox.Item
            value={item.value}
            label={item.label}
            class={`flex cursor-pointer items-center px-2.5 py-1.5 font-normal transition-colors data-highlighted:bg-primary/10 data-highlighted:text-primary-selected data-selected:bg-primary/15 data-selected:font-medium data-selected:text-primary-selected motion-reduce:transition-none ${
              size === "md" ? "min-h-11 text-sm" : "min-h-11 text-xs sm:min-h-8"
            } ${item.value ? "text-gray-900" : "text-gray-500"}`}
          >
            {item.label}
          </Combobox.Item>
        {:else}
          {#if !canCreate}
            <p class="flex min-h-11 items-center px-2.5 py-2 text-xs text-gray-400">No matching options.</p>
          {/if}
        {/each}
        {#if canCreate}
          <!-- An option the arrow keys reach (Enter adds it); a press keeps focus in the input, a click (or a tap) adds it. -->
          <Combobox.Item value={CREATE_VALUE} label={`Add ${searchValue.trim()}`} onclick={handleCreate}>
            {#snippet child({ props })}
              <button
                type="button"
                {...props}
                class={`flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-1.5 text-left font-medium text-primary-selected transition-colors hover:bg-primary/10 data-highlighted:bg-primary/10 motion-reduce:transition-none ${
                  size === "md" ? "min-h-11 text-sm" : "min-h-11 text-xs sm:min-h-8"
                }`}
              >
                <span aria-hidden="true">+</span>
                Add “{searchValue.trim()}”
              </button>
            {/snippet}
          </Combobox.Item>
        {/if}
      </Combobox.Viewport>
    </Combobox.Content>
  </Combobox.Portal>
</Combobox.Root>
