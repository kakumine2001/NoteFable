import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NoteSaveQueue } from "@/lib/note-save-queue";
import { notifyOtherTabsIdentityChanged, resetWebIdentityForTests } from "@/lib/web-identity";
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
  resetWebIdentityForTests();
  vi.unstubAllGlobals();
});

function render({ locked = false } = {}) {
  act(() => root.render(<>
    <NotePageMenu page={{ ...page, locked }} busy={false} error=""
      onSettings={noop} onFavorite={noop} onDuplicate={noop} onAddSubpage={noop} onMove={noop} onTrash={noop} />
    <NotePageHeader content={queue.content} editable={!locked}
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

it("keeps Add icon and Add cover above the title and out of the page menu", () => {
  render();
  click("Page options");
  for (const label of ["Add icon", "Add cover"]) {
    expect(button(label)?.closest(".notes-header-controls")).toBeTruthy();
    expect(document.querySelector('[role="menu"]')?.textContent).not.toContain(label);
  }
  render({ locked: true });
  expect(document.querySelector(".notes-header-controls")).toBeNull();
});

it("rejects an invalid cover URL", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ cover: "https://example.org/cover.png" })));
  queue.edit({ ...queue.content, cover: image, coverPosition: 34 });
  render();
  click("Change cover");
  await upload();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Upload failed. Try again.");
  expect(queue.content).toMatchObject({ cover: image, coverPosition: 34 });
});

it.each(["gallery", "identity"])("discards late uploads after a change of %s", async (change) => {
  let finish!: (value: Response) => void;
  const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => new Promise<Response>((resolve) => { finish = resolve; }));
  vi.stubGlobal("fetch", request);
  queue.edit({ ...queue.content, cover: image, coverPosition: 34 });
  render();
  click("Change cover");
  await upload();
  if (change === "gallery") {
    click("Gallery");
    expect(request.mock.calls[0][1].signal?.aborted).toBe(true);
  } else {
    notifyOtherTabsIdentityChanged();
  }
  await act(async () => { finish(Response.json({ cover: image.replace(".png", ".jpg") })); });
  expect(queue.content).toMatchObject({ cover: image, coverPosition: 34 });
  expect(queue.currentRevision).toBe(1);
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
  queue.edit({ ...queue.content, cover: "gradient-mint" });
  render();
  click("Change cover");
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
  expect(queue.currentRevision).toBe(2);
});
