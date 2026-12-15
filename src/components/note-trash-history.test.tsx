import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPageFromChat } from "./create-page-dialog";
import { NoteHistoryDialog, previewMarkdown, REVISION_REASON_LABELS, relativeTime } from "./note-history-dialog";
import { NoteShareDialog } from "./note-share-dialog";
import { NoteTrashDialog, trashTimeLabel } from "./note-trash-dialog";
import { getCachedNoteRevisions, invalidateCachedNoteRevisions, resetDialogCaches } from "@/lib/dialog-cache";
import { fetchWorkspacePageList, resetWorkspacePageListForTests } from "@/lib/workspace-page-list";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 9, 15, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

describe("trash row label", () => {
  it("shows whole days since deletion and the days left", () => {
    expect(trashTimeLabel({ deletedAt: iso(now - 3 * DAY - 1000), purgeAt: iso(now + 27 * DAY - 1000) }, now)).toBe("Deleted 3 days ago · 27 days left");
    expect(trashTimeLabel({ deletedAt: iso(now - DAY), purgeAt: iso(now + 29 * DAY) }, now)).toBe("Deleted 1 day ago · 29 days left");
  });

  it("says today for a fresh deletion, rounds days left up, and never claims zero days left", () => {
    expect(trashTimeLabel({ deletedAt: iso(now - 5000), purgeAt: iso(now + 30 * DAY - 5000) }, now)).toBe("Deleted today · 30 days left");
    expect(trashTimeLabel({ deletedAt: iso(now - 29 * DAY - 3_600_000), purgeAt: iso(now + DAY - 3_600_000) }, now)).toBe("Deleted 29 days ago · 1 day left");
    expect(trashTimeLabel({ deletedAt: iso(now - 29 * DAY - 1000), purgeAt: iso(now + 1000) }, now)).toContain("1 day left");
    expect(trashTimeLabel({ deletedAt: iso(now - 31 * DAY), purgeAt: iso(now - DAY) }, now)).toBe("Deleted 31 days ago · removing soon");
  });
});

describe("history labels", () => {
  it("describes how long ago a version was saved", () => {
    expect(relativeTime(iso(now - 10_000), now)).toBe("Just now");
    expect(relativeTime(iso(now - 5 * 60_000), now)).toBe("5 min ago");
    expect(relativeTime(iso(now - 59 * 60_000 - 30_000), now)).toBe("59 min ago");
    expect(relativeTime(iso(now - 60 * 60_000), now)).toBe("1 hour ago");
    expect(relativeTime(iso(now - 3 * 3_600_000), now)).toBe("3 hours ago");
    expect(relativeTime(iso(now - 30 * 3_600_000), now)).toBe("Yesterday");
    expect(relativeTime(iso(now - 3 * DAY), now)).toBe("3 days ago");
    expect(relativeTime(iso(now + 5000), now)).toBe("Just now");
    expect(relativeTime("not a date", now)).toBe("");
  });

  it("labels every reason", () => {
    expect(REVISION_REASON_LABELS).toEqual({ AUTO: "Auto-saved", AI_EDIT: "Before AI edit", RESTORE: "Before restore" });
  });
});

const text = (value: string) => ({ type: "text", text: value, styles: {} });
const block = (type: string, value: string, props = {}, children: unknown[] = []) => ({ id: value, type, props, content: [text(value)], children });

describe("history preview markdown", () => {
  it("separates paragraphs but keeps bullet items together", () => {
    expect(previewMarkdown([block("heading", "Title", { level: 1 }), block("paragraph", "one"), block("paragraph", "two"), block("bulletListItem", "a"), block("bulletListItem", "b"), block("paragraph", "after")]))
      .toBe("# Title\n\none\n\ntwo\n\n- a\n- b\n\nafter");
  });

  it("does not turn an indented paragraph into a code block, and leaves fenced code untouched", () => {
    const nested = block("bulletListItem", "parent", {}, [block("paragraph", "child", {}, [block("paragraph", "grandchild")])]);
    expect(previewMarkdown([nested])).toBe("- parent\n\nchild\n\ngrandchild");
    // 表の行は詰めたまま（空行が入ると表として描かれない）。続く 2 つの表は空行で分かれる。
    const cells = (...texts: string[]) => ({ cells: texts.map((text) => [{ type: "text", text, styles: {} }]) });
    const table = (id: string, ...rows: string[][]) => ({ id, type: "table", props: {}, content: { type: "tableContent", rows: rows.map((row) => cells(...row)) }, children: [] });
    expect(previewMarkdown([block("paragraph", "before"), table("t1", ["a", "b"], ["c", "d"]), table("t2", ["e"]), block("paragraph", "after")]))
      .toBe("before\n\n| a | b |\n| --- | --- |\n| c | d |\n\n| e |\n| --- |\n\nafter");
    const code = { id: "c", type: "codeBlock", props: { language: "python" }, content: [text("x = 1\n\ny = 2")], children: [] };
    expect(previewMarkdown([block("paragraph", "before"), code, block("paragraph", "after")])).toBe("before\n\n```python\nx = 1\n\ny = 2\n```\n\nafter");
  });

  it("keeps multi-line and nested $$ math blocks together without turning them into code blocks", () => {
    const math = { id: "m", type: "mathBlock", props: { latex: "a &= b \\\\\nc &= d" }, children: [] };
    const nested = block("bulletListItem", "item", {}, [math]);
    expect(previewMarkdown([block("paragraph", "before"), nested, block("paragraph", "after")]))
      .toBe("before\n\n- item\n\n$$\na &= b \\\\\nc &= d\n$$\n\nafter");
  });

  it("is empty for an empty note", () => {
    expect(previewMarkdown([])).toBe("");
    expect(previewMarkdown(null)).toBe("");
  });
});

describe("dialogs first render", () => {
  it("renders the trash dialog loading state with the retention period", () => {
    const html = renderToStaticMarkup(<NoteTrashDialog onClose={() => {}} />);
    expect(html).toContain('aria-labelledby="note-trash-title"');
    expect(html).toContain("Loading trash");
    expect(html).toContain("restored for 30 days");
    expect(html).toContain("Empty trash");
  });

  it("renders the history dialog loading state with a labelled close button", () => {
    const html = renderToStaticMarkup(<NoteHistoryDialog noteId="n1" getVersion={() => 1} flush={async () => true} onRestored={() => {}} onClose={() => {}} />);
    expect(html).toContain("Version history");
    expect(html).toContain("Loading history");
    expect(html).toContain('aria-label="Close version history"');
  });
});

describe("dialog mutation hooks detach shared workspace page list coalescing", () => {
  const settle = async (ticks = 6) => {
    for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  function setupDom() {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    (dom.window.HTMLElement.prototype as unknown as { showModal: () => void }).showModal = function showModal() {};
    const win = dom.window as unknown as Record<string, unknown>;
    win.matchMedia = () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} });
    win.history = { state: null, pushState: () => {}, replaceState: () => {}, back: () => {} };
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Event", dom.window.Event);
    vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    return { container, root };
  }

  afterEach(() => {
    resetWorkspacePageListForTests();
    resetDialogCaches();
    vi.unstubAllGlobals();
  });

  it("localizes trash row text, tooltip and actions by page type", async () => {
    const { container, root } = setupDom();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      pages: [{ id: "t1", kind: "slides", title: "Untitled", icon: null, deletedAt: iso(now), purgeAt: iso(now + 30 * DAY) }],
    })));
    await act(async () => { root.render(<NoteTrashDialog onClose={vi.fn()} />); });
    const title = container.querySelector(".note-th-row-title.is-untitled");
    expect(title?.textContent).toBe("New slide deck");
    expect(title?.getAttribute("title")).toBe("New slide deck");
    expect(container.querySelector('[aria-label="Restore “New slide deck”"]')).toBeTruthy();
    expect(container.innerHTML).not.toContain("Untitled");
    await act(async () => root.unmount());
  });

  it("detaches in-flight page list reads when NoteTrashDialog restore settles (fulfilled or rejected) while GET /api/pages/trash keeps coalescing", async () => {
    for (const outcome of ["ok", "reject"] as const) {
      resetWorkspacePageListForTests();
      resetDialogCaches();
      const { container, root } = setupDom();
      const listResolvers: ((res: Response) => void)[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/pages" && method === "GET") {
          return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        }
        if (url === "/api/pages/trash" && method === "GET") {
          return Promise.resolve(Response.json({
            pages: [{ id: "t1", kind: "note", title: "Trashed", icon: null, deletedAt: iso(now), purgeAt: iso(now + 30 * DAY) }],
          }));
        }
        if (url === "/api/pages/trash/t1" && method === "POST") {
          if (outcome === "ok") {
            return Promise.resolve(Response.json({
              page: { id: "t1", kind: "note", title: "Trashed", icon: null, version: 1, updatedAt: iso(now) },
              pages: [{ id: "t1", kind: "note", title: "Trashed", icon: null, version: 1, updatedAt: iso(now) }],
            }));
          }
          return Promise.reject(new TypeError("Timeout"));
        }
        return Promise.reject(new Error(`unexpected ${method} ${url}`));
      }));

      const preCall = fetchWorkspacePageList();
      await act(async () => {
        root.render(<NoteTrashDialog onClose={() => {}} />);
        await settle();
      });

      // GET /api/pages/trash must NOT detach coalescing.
      const coalesced = fetchWorkspacePageList();
      expect(listResolvers, `${outcome} GET /api/pages/trash must not detach`).toHaveLength(1);

      const restoreButton = container.querySelector('button[aria-label*="Restore"]') as unknown as { dispatchEvent: (e: Event) => boolean };
      expect(restoreButton).toBeTruthy();
      await act(async () => {
        restoreButton.dispatchEvent(new window.Event("click", { bubbles: true }));
        await settle();
      });

      const postCall = fetchWorkspacePageList();
      expect(listResolvers, `${outcome} restore must start a fresh GET /api/pages`).toHaveLength(2);

      const preRows = [{ id: "p1", kind: "note", title: "Before", icon: null, version: 1, updatedAt: iso(now) }];
      const postRows = [...preRows, { id: "t1", kind: "note", title: "Trashed", icon: null, version: 1, updatedAt: iso(now) }];
      listResolvers[0](Response.json({ pages: preRows }));
      listResolvers[1](Response.json({ pages: postRows }));
      await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
      await expect(coalesced).resolves.toEqual({ status: "ok", pages: preRows });
      await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
      await act(async () => { root.unmount(); await settle(); });
    }
  });

  it("detaches in-flight page list reads when NoteHistoryDialog restore settles (fulfilled or rejected) while GET revisions keeps coalescing", async () => {
    for (const outcome of ["ok", "reject"] as const) {
      resetWorkspacePageListForTests();
      resetDialogCaches();
      const { container, root } = setupDom();
      const listResolvers: ((res: Response) => void)[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/pages" && method === "GET") {
          return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        }
        if (url === "/api/pages/n1/revisions" && method === "GET") {
          return Promise.resolve(Response.json({
            revisions: [{ id: "r1", title: "Old title", reason: "AUTO", createdAt: iso(now) }],
          }));
        }
        if (url === "/api/pages/n1/revisions/r1" && method === "GET") {
          return Promise.resolve(Response.json({
            revision: { id: "r1", title: "Old title", reason: "AUTO", createdAt: iso(now), blocks: [] },
          }));
        }
        if (url === "/api/pages/n1/revisions/r1/restore" && method === "POST") {
          if (outcome === "ok") {
            return Promise.resolve(Response.json({
              page: { id: "n1", kind: "note", title: "Old title", icon: null, cover: null, coverPosition: null, blocks: [], version: 2, updatedAt: iso(now), createdAt: iso(now) },
            }));
          }
          return Promise.reject(new TypeError("Timeout"));
        }
        return Promise.reject(new Error(`unexpected ${method} ${url}`));
      }));

      const preCall = fetchWorkspacePageList();
      await act(async () => {
        root.render(<NoteHistoryDialog noteId="n1" getVersion={() => 1} flush={async () => true} onRestored={() => {}} onClose={() => {}} />);
        await settle();
      });

      const coalesced = fetchWorkspacePageList();
      expect(listResolvers, `${outcome} GET revisions must not detach`).toHaveLength(1);

      const restoreButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("Restore this version"));
      expect(restoreButton).toBeTruthy();
      await act(async () => {
        restoreButton!.dispatchEvent(new window.Event("click", { bubbles: true }));
        await settle();
      });

      const postCall = fetchWorkspacePageList();
      expect(listResolvers, `${outcome} history restore must start a fresh GET /api/pages`).toHaveLength(2);

      const preRows = [{ id: "n1", kind: "note", title: "Current", icon: null, version: 1, updatedAt: iso(now) }];
      const postRows = [{ id: "n1", kind: "note", title: "Old title", icon: null, version: 2, updatedAt: iso(now) }];
      listResolvers[0](Response.json({ pages: preRows }));
      listResolvers[1](Response.json({ pages: postRows }));
      await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
      await expect(coalesced).resolves.toEqual({ status: "ok", pages: preRows });
      await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
      await act(async () => { root.unmount(); await settle(); });
    }
  });

  it("does not repopulate the revisions cache when a mutation invalidates revisions while GET /revisions is in flight", async () => {
    resetDialogCaches();
    const { root } = setupDom();
    let resolveList!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages/n1/revisions" && method === "GET") {
        return new Promise<Response>((resolve) => { resolveList = resolve; });
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    await act(async () => {
      root.render(<NoteHistoryDialog noteId="n1" getVersion={() => 1} flush={async () => true} onRestored={() => {}} onClose={() => {}} />);
      await settle();
    });

    // While GET /revisions is still in flight, another edit / restore invalidates the revisions cache.
    invalidateCachedNoteRevisions("n1");
    await act(async () => {
      resolveList(Response.json({
        revisions: [{ id: "r1", title: "Stale Snapshot", reason: "AUTO", version: 1, createdAt: iso(now) }],
      }));
      await settle();
    });

    expect(getCachedNoteRevisions("n1")).toBeNull();
    await act(async () => { root.unmount(); await settle(); });
  });

  it("detaches in-flight page list reads when NoteShareDialog PUT /api/pages/:id/share settles (fulfilled or rejected)", async () => {
    for (const outcome of ["ok", "reject"] as const) {
      resetWorkspacePageListForTests();
      resetDialogCaches();
      const { container, root } = setupDom();
      const listResolvers: ((res: Response) => void)[] = [];
      const shareState = {
        enabled: false,
        active: false,
        expired: false,
        url: null,
        expiresAt: null,
        includeSubpages: true,
        excludeFromParent: false,
        hasParent: false,
        inherited: null,
      };
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/pages" && method === "GET") {
          return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        }
        if (url === "/api/pages/n1/share" && method === "GET") {
          return Promise.resolve(Response.json({ share: shareState }));
        }
        if (url === "/api/pages/n1/share" && method === "PUT") {
          if (outcome === "ok") {
            return Promise.resolve(Response.json({
              share: { ...shareState, enabled: true, active: true, url: "https://notefable.com/s/tok" },
              page: { id: "n1", kind: "note", title: "Doc", icon: null, version: 1, shareEnabled: true, shareExpiresAt: null, updatedAt: iso(now) },
            }));
          }
          return Promise.reject(new TypeError("Timeout"));
        }
        return Promise.reject(new Error(`unexpected ${method} ${url}`));
      }));

      const preCall = fetchWorkspacePageList();
      await act(async () => {
        root.render(<NoteShareDialog pageId="n1" onClose={() => {}} />);
        await settle();
      });

      const publishButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Publish");
      expect(publishButton).toBeTruthy();
      await act(async () => {
        publishButton!.dispatchEvent(new window.Event("click", { bubbles: true }));
        await settle();
      });

      const postCall = fetchWorkspacePageList();
      expect(listResolvers, `${outcome} PUT share must start a fresh GET /api/pages`).toHaveLength(2);

      const preRows = [{ id: "n1", kind: "note", title: "Doc", icon: null, version: 1, shareEnabled: false, updatedAt: iso(now) }];
      const postRows = [{ id: "n1", kind: "note", title: "Doc", icon: null, version: 1, shareEnabled: true, updatedAt: iso(now) }];
      listResolvers[0](Response.json({ pages: preRows }));
      listResolvers[1](Response.json({ pages: postRows }));
      await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
      await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
      await act(async () => { root.unmount(); await settle(); });
    }
  });

  it("detaches in-flight page list reads when createPageFromChat settles (fulfilled or rejected)", async () => {
    for (const outcome of ["ok", "reject"] as const) {
      resetWorkspacePageListForTests();
      const listResolvers: ((res: Response) => void)[] = [];
      vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true });
      vi.stubGlobal("CustomEvent", class { constructor(public type: string, public init?: { detail?: unknown }) {} });
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/pages" && method === "GET") {
          return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        }
        if (url === `/api/sessions/sess-${outcome}/page` && method === "POST") {
          if (outcome === "ok") {
            return Promise.resolve(Response.json({ page: { id: "p-chat", kind: "note", title: "Summary", icon: null, version: 1, updatedAt: iso(now) } }, { status: 201 }));
          }
          return Promise.reject(new TypeError("Timeout"));
        }
        return Promise.reject(new Error(`unexpected ${method} ${url}`));
      }));

      const preCall = fetchWorkspacePageList();
      await createPageFromChat(`sess-${outcome}`, "luna");
      const postCall = fetchWorkspacePageList();
      expect(listResolvers, `${outcome} createPageFromChat must detach coalescing`).toHaveLength(2);

      const preRows = [{ id: "p1", kind: "note", title: "Before", icon: null, version: 1, updatedAt: iso(now) }];
      const postRows = [...preRows, { id: "p-chat", kind: "note", title: "Summary", icon: null, version: 1, updatedAt: iso(now) }];
      listResolvers[0](Response.json({ pages: preRows }));
      listResolvers[1](Response.json({ pages: postRows }));
      await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
      await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
    }
  });
});
