import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NoteSaveQueue } from "@/lib/note-save-queue";
import type { NotePage } from "@/types/notes";
import { NotePageHeader } from "./note-page-header";
import { NotePageMenu } from "./note-page-menu";

vi.mock("next/dynamic", () => ({
  default: () => ({ onChange }: { onChange: (icon: string) => void }) => <button onClick={() => onChange("🍊")}>Orange</button>,
}));
vi.mock("./answer-actions", () => ({ AnswerMenu: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div> }));
vi.mock("./draw-diagram-dialog", () => ({ useDiagramJob: () => null }));
vi.mock("./slides-wizard", () => ({ useSlidesJobState: () => null }));
vi.mock("@/lib/lazy-dialogs", () => ({ preloadPageDialogs: vi.fn() }));

const page: NotePage = {
  id: "a", kind: "note", title: "Commute", icon: null, cover: null, coverPosition: null, blocks: [],
  groupId: null, version: 1, createdAt: "", updatedAt: "",
};
const image = "upload:page-covers/user/12345678-1234-1234-1234-123456789012.png";
const noop = () => {};
let root: Root;
let queue: NoteSaveQueue;

beforeEach(() => {
  const { window } = parseHTML("<html><body><main></main></body></html>");
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 664);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: noop, removeEventListener: noop }));
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.querySelector("main")!);
  queue = new NoteSaveQueue(page, async (content) => ({ ...page, ...content }), noop);
});

afterEach(() => {
  act(() => root.unmount());
  queue.dispose();
  vi.unstubAllGlobals();
});

function render({ split = false, inline = false, locked = false } = {}) {
  act(() => root.render(<>
    {!inline && <NotePageMenu page={{ ...page, locked }} queue={queue} split={split} busy={false} error=""
      onSettings={noop} onFavorite={noop} onDuplicate={noop} onAddSubpage={noop} onMove={noop} onTrash={noop} />}
    <NotePageHeader content={queue.content} editable={!locked} inlineCover={inline} inlineIcon={inline}
      titleRef={null} onTitleKeyDown={noop} onPatch={(patch) => queue.edit({ ...queue.content, ...patch })} />
  </>));
}

const button = (label: string) => Array.from(document.querySelectorAll("button")).find((el) =>
  el.textContent === label || el.getAttribute("aria-label") === label);
const click = (label: string) => act(() => button(label)!.click());
const dismiss = () => act(() => { document.body.dispatchEvent(new window.Event("mousedown", { bubbles: true })); });

async function upload() {
  click("Upload");
  const input = document.querySelector<HTMLInputElement>("input[type=file]")!;
  Object.defineProperty(input, "files", { value: [new File(["image"], "photo.png", { type: "image/png" })] });
  await act(async () => { input.dispatchEvent(new window.Event("change", { bubbles: true })); });
}

it("keeps web titles clear, opens the gallery without saving, and only adds a chosen cover to the latest content", () => {
  render();
  expect(document.querySelector(".notes-header-controls")).toBeNull();
  click("Page options");
  expect(button("Add icon")).toBeUndefined();
  click("Add cover");
  expect(document.querySelector(".notes-cover-grid")).toBeTruthy();
  dismiss();
  expect(queue.currentRevision).toBe(0);
  click("Page options");
  click("Add cover");
  queue.edit({ ...queue.content, title: "Later" });
  click("Mint");
  expect(queue.content).toMatchObject({ title: "Later", cover: "gradient-mint", coverPosition: null });
  render();
  click("Page options");
  expect(button("Add cover")).toBeUndefined();
  expect(button("Change cover")).toBeDefined();
});

it("offers icons in split view, without inserting a placeholder on dismissal, and respects locked pages", () => {
  render({ split: true });
  click("Page options");
  click("Add icon");
  dismiss();
  expect(queue.currentRevision).toBe(0);
  click("Page options");
  click("Add icon");
  click("Orange");
  render({ split: true });
  click("Change icon");
  dismiss();
  expect(queue.content.icon).toBe("🍊");
  click("Page options");
  expect(button("Add icon")).toBeUndefined();
  render({ split: true, locked: true });
  expect(button("Add cover")).toBeUndefined();
  expect(button("Change icon")?.disabled).toBe(true);
});

it.each(["Add icon", "Add cover"])("leaves an inline %s unset on dismiss or upload failure", async (label) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "Failed" }, { status: 500 })));
  render({ inline: true });
  click(label);
  dismiss();
  click(label);
  await upload();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Failed");
  dismiss();
  expect(queue.currentRevision).toBe(0);
});

it("ignores an upload finishing after dismissal and preserves an existing cover's focal point", async () => {
  let finish!: (value: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { finish = resolve; }));
  queue.edit({ ...queue.content, cover: image, coverPosition: 34 });
  render();
  click("Change cover");
  await upload();
  dismiss();
  await act(async () => { finish(Response.json({ cover: image.replace(".png", ".jpg") })); });
  click("Reposition");
  click("Cancel");
  expect(queue.content).toMatchObject({ cover: image, coverPosition: 34 });
  expect(queue.currentRevision).toBe(1);
});

it("adds an uploaded cover only on success and abandons a pending change when locked", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ cover: image })));
  render();
  click("Page options");
  click("Add cover");
  await upload();
  expect(queue.content).toMatchObject({ cover: image, coverPosition: 50 });
  render();
  click("Change cover");
  render({ locked: true });
  expect(button("Mint")).toBeUndefined();
  expect(button("Change cover")).toBeUndefined();
  expect(document.querySelector(".notes-cover-image")).toBeTruthy();
  render();
  expect(button("Mint")).toBeUndefined();
  expect(queue.currentRevision).toBe(1);
});
