import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { userEvent } from "vitest/browser";
import SelectInput from "./SelectInput.svelte";

const items = [
  { value: "updated", label: "Recently edited" },
  { value: "created", label: "Recently created" },
];

describe("SelectInput accessible name", () => {
  it("uses the explicit ariaLabel when provided", async () => {
    await render(SelectInput, { items, value: "updated", ariaLabel: "Sort projects" });
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Sort projects"]')!;
    expect(input.classList.contains("field-control")).toBe(true);
    expect(getComputedStyle(input).borderTopWidth).toBe("0px");
  });

  it("falls back to the placeholder for existing callers", async () => {
    await render(SelectInput, { items, value: "", placeholder: "Stage" });
    expect(document.querySelector('input[aria-label="Stage"]')).not.toBeNull();
  });
});

describe("SelectInput adding a new option", () => {
  it("adds a typed name that matches no option with Enter, so the keyboard can add one", async () => {
    const onCreate = vi.fn();
    await render(SelectInput, { items, value: "", ariaLabel: "Company", onCreate });
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Company"]')!;
    input.focus();
    await userEvent.type(input, "Halden Foods");
    await userEvent.keyboard("{Enter}");
    expect(onCreate).toHaveBeenCalledWith("Halden Foods");
  });

  it("adds it from the Add button on a click (Enter or Space on the button), not only on a mouse press", async () => {
    const onCreate = vi.fn();
    await render(SelectInput, { items, value: "", ariaLabel: "Company", onCreate });
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Company"]')!;
    input.focus();
    await userEvent.type(input, "Northgate Labs");
    const add = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Northgate Labs"));
    expect(add).toBeDefined();
    add!.click();
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith("Northgate Labs");
  });

  it("leaves Enter to pick a matching option when one matches", async () => {
    const onCreate = vi.fn();
    await render(SelectInput, { items, value: "", ariaLabel: "Sort", onCreate });
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Sort"]')!;
    input.focus();
    await userEvent.type(input, "Recently");
    await userEvent.keyboard("{Enter}");
    expect(onCreate).not.toHaveBeenCalled();
  });
});
