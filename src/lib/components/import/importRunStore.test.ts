import { describe, expect, it } from "vitest";
import { doneKeys, fileKey, MemoryRunStore, stillToDo, type SavedFile, type SavedRun } from "./importRunStore";

const run: SavedRun = { id: "r1", batchId: "batch-1", startedAt: 1, updatedAt: 1, folderName: "Applications", plan: { roots: [] } };
const saved = (path: string, state: SavedFile["state"], reason?: SavedFile["reason"]): SavedFile => ({
  path,
  size: 10,
  lastModified: 5,
  state,
  ...(reason ? { reason } : {}),
});

describe("the kept run", () => {
  it("knows a file by path, size and last change, and what is still to send", () => {
    expect(fileKey({ path: "a", size: 1, lastModified: 2 })).not.toBe(fileKey({ path: "a", size: 1, lastModified: 3 }));
    expect(stillToDo(saved("a", "pending"))).toBe(true);
    expect(stillToDo(saved("a", "done"))).toBe(false);
    expect(stillToDo(saved("a", "skipped", "upload_failed"))).toBe(true);
    expect(stillToDo(saved("a", "skipped", "file_type"))).toBe(false);
    const keys = doneKeys([saved("Halden Foods/a.pdf", "done"), saved("Halden Foods/b.pdf", "pending")]);
    expect(keys.has(fileKey({ path: "Halden Foods/a.pdf", size: 10, lastModified: 5 }))).toBe(true);
    expect(keys.has(fileKey({ path: "Halden Foods/b.pdf", size: 10, lastModified: 5 }))).toBe(false);
  });

  it("keeps one run at a time, and updates files by path", async () => {
    const store = new MemoryRunStore();
    expect(await store.load()).toBeNull();
    await store.begin(run, [saved("a", "pending"), saved("b", "pending")]);
    await store.update({ updatedAt: 9 }, [saved("a", "done")]);
    const kept = await store.load();
    expect(kept?.run.updatedAt).toBe(9);
    expect(kept?.files.find((file) => file.path === "a")?.state).toBe("done");
    await store.begin({ ...run, id: "r2" }, [saved("c", "pending")]);
    expect((await store.load())?.files.map((file) => file.path)).toEqual(["c"]);
    await store.clear();
    expect(await store.load()).toBeNull();
  });
});
