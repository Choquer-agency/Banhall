import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import MemberRowMenu from "./MemberRowMenu.svelte";

function props(overrides: Record<string, unknown> = {}) {
  return {
    name: "Larry Moss",
    userId: "u-larry",
    role: "writer" as const,
    isSelf: false,
    onChangeRole: vi.fn(),
    onSetPassword: vi.fn(),
    onEditInitials: vi.fn(),
    onUnlinkWriter: null as null | (() => void),
    ...overrides,
  };
}

async function open() {
  await userEvent.click(document.querySelector<HTMLElement>("[data-member-menu]")!);
  await expect.poll(() => document.querySelector('[role="menu"]')).not.toBeNull();
}

describe("MemberRowMenu", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("changes a role from the submenu with a check on the current role", async () => {
    const p = props();
    await render(MemberRowMenu, p);
    await open();
    await page.getByRole("menuitem", { name: "Change role" }).hover();
    await expect.poll(() => document.querySelectorAll("[data-role-choice]").length).toBe(3);
    expect(document.querySelector('[data-role-choice="writer"]')?.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(document.querySelector<HTMLElement>('[data-role-choice="manager"]')!);
    expect(p.onChangeRole).toHaveBeenCalledWith("manager");
  });

  it("sets a temporary password and links to writing preferences", async () => {
    const p = props();
    await render(MemberRowMenu, p);
    await open();
    expect(document.querySelector<HTMLAnchorElement>('[data-menu-item="writing"]')?.getAttribute("href")).toBe(
      "/admin/users?user=u-larry",
    );
    await page.getByRole("menuitem", { name: "Set a temporary password" }).click();
    expect(p.onSetPassword).toHaveBeenCalledOnce();
  });

  it("never offers a temporary password for yourself", async () => {
    await render(MemberRowMenu, props({ isSelf: true }));
    await open();
    expect(document.querySelector('[data-menu-item="password"]')).toBeNull();
  });

  it("edits the initials, and unlinks a past writer only when one is linked (2026-11-16)", async () => {
    const p = props();
    await render(MemberRowMenu, p);
    await open();
    expect(document.querySelector('[data-menu-item="unlink-writer"]')).toBeNull();
    await page.getByRole("menuitem", { name: "Edit initials" }).click();
    expect(p.onEditInitials).toHaveBeenCalledOnce();

    document.body.innerHTML = "";
    const unlink = vi.fn();
    await render(MemberRowMenu, props({ linkedWriterLabel: "DW", onUnlinkWriter: unlink }));
    await open();
    await page.getByRole("menuitem", { name: "Unlink past writer DW" }).click();
    expect(unlink).toHaveBeenCalledOnce();
  });

  it("hides PD role default weights when the viewer cannot set weights", async () => {
    const onChangeStaffRole = vi.fn();
    await render(MemberRowMenu, props({ onChangeStaffRole, onSetWeight: null }));
    await open();
    await page.getByRole("menuitem", { name: "PD role" }).hover();
    await expect.poll(() => document.querySelectorAll("[data-staff-role-choice]").length).toBe(4);
    const plainAdminText = document.querySelector('[data-staff-role-choice="technical_manager"]')?.textContent ?? "";
    expect(plainAdminText).toContain("Technical Manager");
    expect(plainAdminText).not.toContain("0.8");
    expect(document.querySelector('[data-staff-role-choice="financial"]')?.textContent ?? "").not.toContain("No weight");
  });

  it("never shows role default weights because staff roles carry no default weight", async () => {
    const onChangeStaffRole = vi.fn();
    await render(MemberRowMenu, props({ onChangeStaffRole, onSetWeight: vi.fn() }));
    await open();
    await page.getByRole("menuitem", { name: "PD role" }).hover();
    await expect.poll(() => document.querySelectorAll("[data-staff-role-choice]").length).toBe(4);
    expect(document.querySelector('[data-staff-role-choice="technical_manager"]')?.textContent ?? "").toContain("Technical Manager");
    expect(document.querySelector('[data-staff-role-choice="technical_manager"]')?.textContent ?? "").not.toContain("0.8");
    expect(document.querySelector('[data-staff-role-choice="financial"]')?.textContent ?? "").not.toContain("No weight");
  });
});
