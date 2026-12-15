import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/components/answer-actions", () => ({ ReportDialog: () => null }));
import { initialState, openPageId, PageProposalCard, resolveProposalState, type ProposalCardState } from "./page-proposal-card";
import { ProposalEmbedPreview } from "./proposal-embed-preview";
import { changeLabel } from "@/lib/page-ai/change-label";
import { createTranslator } from "@/lib/i18n/translate";
import { restoreNoteChatMessages } from "./page-assistant-panel";
import { fetchWorkspacePageList, resetWorkspacePageListForTests } from "@/lib/workspace-page-list";
import type { Message } from "@/types/chat";

const t = createTranslator({});
const state = (status: ProposalCardState["status"], extra: Partial<ProposalCardState> = {}): ProposalCardState => ({ status, error: "", ...extra });

describe("proposal card state", () => {
  it("lets the server's settled state win over an old local state, except an undo started here", () => {
    expect(resolveProposalState(state("discarded"), state("idle", { error: "x" }))).toEqual(state("discarded"));
    expect(resolveProposalState(state("undone"), state("applied"))).toEqual(state("undone"));
    // 別のタブで適用された：手元の失敗した適用（idle）は使わない。そうしないと「元に戻す」が効かない。
    expect(resolveProposalState(state("applied", { undoable: true }), state("idle", { error: "conflict" }))).toEqual(state("applied", { undoable: true }));
    expect(resolveProposalState(state("applied"), state("undoing"))).toEqual(state("undoing"));
    expect(resolveProposalState(state("applied"), state("undone"))).toEqual(state("undone"));
    expect(resolveProposalState(state("idle"), state("applying"))).toEqual(state("applying"));
    expect(resolveProposalState(state("idle"), undefined)).toEqual(state("idle"));
  });

  it("opens applied pages and undone edits, never a created page on its way to the Trash or the panel's own page", () => {
    const statuses: ProposalCardState["status"][] = ["idle", "applying", "discarding", "applied", "discarded", "undoing", "undone"];
    expect(statuses.map((status) => openPageId(state(status, { pageId: "pg" }), "proposal"))).toEqual([null, null, null, "pg", null, "pg", "pg"]);
    expect(statuses.map((status) => openPageId(state(status, { pageId: "pg" }), "create_proposal"))).toEqual([null, null, null, "pg", null, null, null]);
    expect(openPageId(state("applied"), "proposal")).toBeNull();
    expect(openPageId(state("applied", { pageId: "pg" }), "proposal", "pg")).toBeNull();
    expect(openPageId(state("applied", { pageId: "pg" }), "proposal", "other")).toBe("pg");
  });

  it("starts from the saved status and the page to open", () => {
    expect(initialState({ kind: "proposal", id: "p", pageId: "pg", pageTitle: "T", baseVersion: 1, changes: [], proposed: { title: "T", blocks: [] }, status: "applied", undoable: true }))
      .toEqual({ status: "applied", error: "", pageId: "pg", undoable: true });
    expect(initialState({ kind: "create_proposal", id: "p", title: "T", icon: null, content: "", proposed: { title: "T", icon: null, blocks: [] }, status: "undone", appliedPageId: "new" }))
      .toEqual({ status: "undone", error: "", pageId: "new", undoable: false });
  });

  it("labels changes by block, slide or elements", () => {
    expect(changeLabel({ op: "replace", block: 3 }, t, "note")).toBe("Replace · block 3");
    expect(changeLabel({ op: "insert_after", block: 0 }, t, "note")).toBe("Insert · start of note");
    expect(changeLabel({ op: "update", block: 0, target: { type: "slide", number: 2 } }, t, "slides")).toBe("Update · slide 2");
    expect(changeLabel({ op: "add", block: 0, target: { type: "elements", count: 3 } }, t, "whiteboard")).toBe("Add · 3 elements");
    expect(changeLabel({ op: "move", block: 0, target: { type: "elements", count: 1, name: "Idea" } }, t, "whiteboard")).toBe("Move · “Idea”");
    expect(changeLabel({ op: "reorder", block: 0 }, t, "slides")).toBe("Reorder");
    expect(changeLabel({ op: "nonsense" as never, block: 0 }, t, "slides")).toBe("Update");
  });
});

describe("restoring quick-action labels", () => {
  it("also restores the labels of actions an editor passed in", () => {
    const messages = [{ id: "m", role: "USER", content: "Tidy the layout of this board." } as Message];
    expect(restoreNoteChatMessages(messages, t)[0].content).toBe("Tidy the layout of this board.");
    expect(restoreNoteChatMessages(messages, t, [{ label: "Tidy up", prompt: "Tidy the layout of this board." }])[0].content).toBe("Tidy up");
  });

  it("restores built-in whiteboard selection quick-action labels while preserving quoted selection", () => {
    const messages = [
      { id: "m1", role: "USER", content: "> Item A\n\nSuggest how to group and organize the selected items, in their own language. Do not change the page unless asked." } as Message,
      { id: "m2", role: "USER", content: "> Item B\n\nSuggest concrete next steps based on the selected items, in their own language. Do not change the page unless asked." } as Message,
    ];
    const restored = restoreNoteChatMessages(messages, t);
    expect(restored[0].content).toBe("> Item A\n\nGroup & organize");
    expect(restored[1].content).toBe("> Item B\n\nSuggest next steps");
  });
});

describe("proposal action hook detaches shared workspace page list coalescing", () => {
  const settle = async (ticks = 6) => {
    for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  afterEach(() => {
    resetWorkspacePageListForTests();
    vi.unstubAllGlobals();
  });

  it.each([
    [undefined, "  Untitled  ", "Inside “Untitled”"],
    ["", "Project", "Inside “New page”"],
    ["Parent", "Project", "Inside “Parent”"],
    [undefined, "  ", undefined],
  ])("shows the same destination for parent %s and project %s in the card and embed", async (parentTitle, projectName, label) => {
    const dom = parseHTML("<!doctype html><html><body><div></div></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const placement = { parentTitle, projectName };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      kind: "create", pageKind: "whiteboard", title: "Plan", changes: [], ...placement,
    })));
    const card = dom.document.querySelector("div")!;
    const embed = dom.document.createElement("div");
    dom.document.body.appendChild(embed);
    const cardRoot = createRoot(card);
    const embedRoot = createRoot(embed);
    await act(async () => {
      cardRoot.render(createElement(PageProposalCard, { proposal: {
        kind: "create_proposal", id: "project", title: "Plan", content: "Body", icon: null,
        proposed: { title: "Plan", icon: null, blocks: [] }, ...placement,
      } }));
      embedRoot.render(createElement(ProposalEmbedPreview, { proposalId: "project" }));
    });
    expect(card.querySelector(".page-edit-op")?.textContent).toBe(label);
    expect(embed.querySelector(".proposal-embed-summary .page-edit-op")?.textContent).toBe(label);
    expect(!!embed.querySelector(".proposal-embed-summary")).toBe(!!label);
    await act(async () => { cardRoot.unmount(); embedRoot.unmount(); });
  });

  it("detaches in-flight page list reads on apply and undo (fulfilled or rejected) while leaving discard coalesced", async () => {
    for (const action of ["apply-ok", "apply-reject", "undo-ok", "undo-reject", "discard"] as const) {
      resetWorkspacePageListForTests();
      const dom = parseHTML("<!doctype html><html><body></body></html>");
      const postMessage = vi.fn();
      Object.assign(dom.window, { NoteFableNative: { postMessage } });
      vi.stubGlobal("window", dom.window);
      vi.stubGlobal("document", dom.document);
      vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
      vi.stubGlobal("Node", dom.window.Node);
      vi.stubGlobal("Event", dom.window.Event);
      vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

      const listResolvers: ((res: Response) => void)[] = [];
      const proposalId = `prop-${action}`;
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/pages" && method === "GET") {
          return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        }
        if (url === `/api/proposals/${proposalId}/apply` && method === "POST") {
          if (action === "apply-ok") {
            return Promise.resolve(Response.json({ page: { id: "p1", kind: "note", title: "Edited", icon: null, version: 2, updatedAt: "2026-12-01T00:01:00.000Z" } }));
          }
          return Promise.reject(new TypeError("Timeout"));
        }
        if (url === `/api/proposals/${proposalId}/undo` && method === "POST") {
          if (action === "undo-ok") {
            return Promise.resolve(Response.json({ ids: ["p-created"] }));
          }
          return Promise.reject(new TypeError("Timeout"));
        }
        if (url === `/api/proposals/${proposalId}/discard` && method === "POST") {
          return Promise.resolve(Response.json({ status: "discarded" }));
        }
        return Promise.reject(new Error(`unexpected ${method} ${url}`));
      }));

      const container = dom.document.createElement("div");
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const proposal = action.startsWith("undo")
        ? {
            kind: "create_proposal" as const,
            id: proposalId,
            title: "Created",
            icon: null,
            content: "Body",
            proposed: { title: "Created", icon: null, blocks: [] },
            status: "applied" as const,
            appliedPageId: "p-created",
            undoable: true,
          }
        : {
            kind: "proposal" as const,
            id: proposalId,
            pageId: "p1",
            pageTitle: "Doc",
            baseVersion: 1,
            changes: [],
            proposed: { title: "Edited", blocks: [] },
            status: "pending" as const,
          };

      await act(async () => {
        root.render(createElement(PageProposalCard, { proposal }));
        await settle();
      });

      const preCall = fetchWorkspacePageList();
      expect(listResolvers).toHaveLength(1);

      const selector = action.startsWith("apply")
        ? ".page-edit-apply"
        : action.startsWith("undo")
          ? ".page-edit-discard"
          : ".page-edit-discard";
      if (action.startsWith("undo")) {
        // Applied cards start minimized; expand to reveal Undo button.
        const toggle = container.querySelector(".page-edit-toggle")!;
        await act(async () => {
          toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
          await settle();
        });
      }
      const button = container.querySelector(selector)!;
      expect(button, `button for ${action}`).toBeTruthy();
      await act(async () => {
        button.dispatchEvent(new window.Event("click", { bubbles: true }));
        await settle();
      });

      expect(postMessage.mock.calls).toEqual(action.endsWith("-ok") ? [[JSON.stringify({ type: "pagesChanged" })]] : []);
      const postCall = fetchWorkspacePageList();
      if (action === "discard") {
        expect(listResolvers, "discard does not mutate pages and keeps coalescing").toHaveLength(1);
        const rows = [{ id: "p1", kind: "note", title: "Doc", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }];
        listResolvers[0](Response.json({ pages: rows }));
        await expect(preCall).resolves.toEqual({ status: "ok", pages: rows });
        await expect(postCall).resolves.toEqual({ status: "ok", pages: rows });
      } else {
        expect(listResolvers, `${action} must detach coalescing`).toHaveLength(2);
        const preRows = [{ id: "p1", kind: "note", title: "Doc", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }];
        const postRows = [{ id: "p1", kind: "note", title: "After", icon: null, version: 2, updatedAt: "2026-12-01T00:01:00.000Z" }];
        listResolvers[0](Response.json({ pages: preRows }));
        listResolvers[1](Response.json({ pages: postRows }));
        await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
        await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
      }
      await act(async () => { root.unmount(); });
    }
  });
});
