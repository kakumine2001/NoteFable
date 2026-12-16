import { describe, expect, it, vi } from "vitest";
import type { NotePage } from "@/types/notes";
import { createEmbedApi, installEmbedApi, pageMeta, parseAiGenerateRequest, parseAppIcon, parsePageSettings, parseUpdatedPage, postToNative, readNativeAppIcon, readNativeLanguage, readNativeTheme, toEmbedSaveState, type NativeMessage } from "./native-bridge";
import { fetchWorkspacePageList, resetWorkspacePageListForTests } from "./workspace-page-list";

describe("native generation handoff", () => {
  it("binds a recovery draft to its opening without arming a submit", () => {
    const openId = "opening-1";
    const original = { action: "open", kind: "slides", groupId: "g", openId, prompt: "My topic", autoStart: true };
    expect(parseAiGenerateRequest(original)).toMatchObject(original);
    const fallback = { kind: "slides", prompt: "My topic" };
    expect(parseAiGenerateRequest(JSON.stringify({ action: "open", groupId: "g", openId, fallback }))).toMatchObject({
      action: "open", openId, groupId: "g", fallback, kind: null, prompt: null, autoStart: false,
    });
    expect(parseAiGenerateRequest({ action: "open", fallback })).toBeNull();
    expect(parseAiGenerateRequest({ action: "open", openId: "x", fallback })).toBeNull();
    expect(parseAiGenerateRequest({ action: "open", openId, fallback: { kind: "unsupported" } })).toBeNull();
    expect(parseAiGenerateRequest({ action: "open", openId, fallback, autoStart: true })).toBeNull();
    expect(parseAiGenerateRequest({ action: "open", openId, fallback: { prompt: "a".repeat(1999) + "😀" } }))
      .toMatchObject({ fallback: { prompt: "a".repeat(1999) } });
  });
});

describe("readNativeAppIcon", () => {
  const postMessage = () => {};

  it("reads preset characters and custom images chosen in the app", () => {
    expect(readNativeAppIcon({ NoteFableNative: { postMessage, appIcon: () => "character:foldie" } })).toBe("character:foldie");
    expect(readNativeAppIcon({ NoteFableNative: { postMessage, appIcon: () => "quill" } })).toBeNull();
    expect(readNativeAppIcon({ NoteFableNative: { postMessage, appIcon: () => "data:image/png;base64,AAAA" } })).toBe("data:image/png;base64,AAAA");
  });

  it("falls back to default Quill (null) for empty, legacy emoji, or unreadable values", () => {
    expect(readNativeAppIcon({ NoteFableNative: { postMessage, appIcon: () => "" } })).toBeNull();
    expect(readNativeAppIcon({ NoteFableNative: { postMessage, appIcon: () => "🦊" } })).toBeNull();
    expect(readNativeAppIcon({ NoteFableNative: { postMessage, appIcon: () => "not an icon" } })).toBeNull();
  });

  it("leaves the stored icon alone outside the app and in apps that do not pass one", () => {
    expect(readNativeAppIcon(undefined)).toBeUndefined();
    expect(readNativeAppIcon({})).toBeUndefined();
    expect(readNativeAppIcon({ NoteFableNative: { postMessage } })).toBeUndefined();
    expect(readNativeAppIcon({ NoteFableNative: { postMessage, appIcon: () => { throw new Error("gone"); } } })).toBeUndefined();
  });
});

describe("postToNative", () => {
  it("sends the message as a JSON string to the app", () => {
    const postMessage = vi.fn();
    const sent = postToNative({ type: "ready", page: { id: "p1", title: "Plan", icon: "📘" } }, { NoteFableNative: { postMessage } });
    expect(sent).toBe(true);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(postMessage.mock.calls[0][0])).toEqual({ type: "ready", page: { id: "p1", title: "Plan", icon: "📘" } });
  });

  it("does nothing outside the app", () => {
    expect(postToNative({ type: "missing" }, {})).toBe(false);
    expect(postToNative({ type: "missing" }, { NoteFableNative: {} })).toBe(false);
    expect(postToNative({ type: "missing" }, undefined)).toBe(false);
  });

  it("swallows errors thrown by the app interface", () => {
    const postMessage = vi.fn(() => { throw new Error("gone"); });
    expect(postToNative({ type: "trashed" }, { NoteFableNative: { postMessage } })).toBe(false);
  });
});

describe("message shaping", () => {
  it("maps save-queue states to the bridge words", () => {
    expect(toEmbedSaveState("saved")).toBe("saved");
    expect(toEmbedSaveState("pending")).toBe("unsaved");
    expect(toEmbedSaveState("saving")).toBe("saving");
    expect(toEmbedSaveState("error")).toBe("error");
    expect(toEmbedSaveState("conflict")).toBe("conflict");
  });

  it("uses Untitled for a blank title and null for no icon", () => {
    expect(pageMeta({ title: "  ", icon: null })).toEqual({ title: "Untitled", icon: null });
    expect(pageMeta({ title: " Notes ", icon: "✏️" })).toEqual({ title: "Notes", icon: "✏️" });
  });
});

describe("embed api", () => {
  function setup(flush: () => Promise<boolean>, draftKept?: () => boolean) {
    const messages: NativeMessage[] = [];
    const openHistory = vi.fn();
    const pageUpdated = vi.fn();
    const api = createEmbedApi({ flush, draftKept, openHistory, pageUpdated, post: (message) => messages.push(message) });
    return { api, messages, openHistory, pageUpdated };
  }

  it("passes the pages the app wants prefetched, dropping malformed and repeated entries", () => {
    const prefetch = vi.fn();
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, prefetch, post: () => {} });
    expect(api.prefetch(JSON.stringify({ pages: [{ id: "a", kind: "whiteboard" }, { id: "a" }, { id: "b", kind: "nope" }, { id: "bad id" }, null] }))).toBe(true);
    expect(prefetch).toHaveBeenCalledWith([{ id: "a", kind: "whiteboard" }, { id: "b" }]);
    expect(api.prefetch({ pages: Array.from({ length: 20 }, (_, index) => ({ id: `p${index}` })) })).toBe(true);
    expect(prefetch.mock.calls[1][0]).toHaveLength(8);
    expect(api.prefetch("not json")).toBe(false);
    expect(api.prefetch({ pages: "a" })).toBe(false);
    expect(createEmbedApi({ flush: async () => true, openHistory: () => {}, post: () => {} }).prefetch({ pages: [] })).toBe(false);
  });

  it("replies with flushed and the request id when everything is saved", async () => {
    const { api, messages } = setup(async () => true);
    await expect(api.flush("r1")).resolves.toBe(true);
    expect(messages).toEqual([{ type: "flushed", requestId: "r1", ok: true }]);
  });

  it("reports ok:false when edits remain unsaved", async () => {
    const { api, messages } = setup(async () => false);
    await expect(api.flush("r2")).resolves.toBe(false);
    expect(messages).toEqual([{ type: "flushed", requestId: "r2", ok: false, kept: false }]);
  });

  it("says whether a failed save left a retryable draft behind", async () => {
    const { api, messages } = setup(async () => false, () => true);
    await api.flush("r4");
    expect(messages).toEqual([{ type: "flushed", requestId: "r4", ok: false, kept: true }]);
  });

  it("reports ok:false when saving throws", async () => {
    const { api, messages } = setup(() => Promise.reject(new Error("offline")));
    await expect(api.flush("r3")).resolves.toBe(false);
    expect(messages).toEqual([{ type: "flushed", requestId: "r3", ok: false, kept: false }]);
  });

  it("normalizes missing or non-string request ids", async () => {
    const { api, messages } = setup(async () => true);
    await api.flush();
    await api.flush(7);
    expect(messages.map((message) => message.type === "flushed" && message.requestId)).toEqual(["", "7"]);
  });

  it("opens the history", () => {
    const { api, openHistory } = setup(async () => true);
    api.openHistory();
    expect(openHistory).toHaveBeenCalledTimes(1);
  });

  const page = { id: "p1", title: "Plan", icon: null, cover: null, coverPosition: null, blocks: [], version: 4, groupId: null, createdAt: "", updatedAt: "" };

  it("forwards a page updated in the app (JSON string or object) to the page-updated path", () => {
    const { api, pageUpdated } = setup(async () => true);
    expect(api.pageUpdated(JSON.stringify(page))).toBe(true);
    expect(api.pageUpdated(page)).toBe(true);
    expect(pageUpdated).toHaveBeenNthCalledWith(1, page);
    expect(pageUpdated).toHaveBeenNthCalledWith(2, page);
  });

  it("forwards page settings changed in the app, normalizing unknown values", () => {
    const pageSettings = vi.fn();
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, pageSettings, post: () => {} });
    expect(api.pageSettings(JSON.stringify({ id: "p1", fullWidth: true, font: "mono", locked: true, favoritedAt: "2026-11-16T00:00:00.000Z" }))).toBe(true);
    expect(pageSettings).toHaveBeenLastCalledWith({ id: "p1", fullWidth: true, smallText: false, font: "mono", locked: true, favoritedAt: "2026-11-16T00:00:00.000Z" });
    expect(api.pageSettings({ id: "p1", font: "comic", smallText: "yes" })).toBe(true);
    expect(pageSettings).toHaveBeenLastCalledWith({ id: "p1", fullWidth: false, smallText: false, font: "default", locked: false, favoritedAt: null });
    expect(api.pageSettings({ font: "mono" })).toBe(false);
    expect(api.pageSettings("{bad")).toBe(false);
    expect(parsePageSettings(null)).toBeNull();
  });

  it("forwards preset characters and custom images chosen in the app, rejecting invalid values", () => {
    const appIcon = vi.fn();
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, appIcon, post: () => {} });
    expect(api.appIcon("character:piko")).toBe(true);
    expect(appIcon).toHaveBeenLastCalledWith("character:piko");
    expect(api.appIcon("quill")).toBe(true);
    expect(appIcon).toHaveBeenLastCalledWith(null);
    expect(api.appIcon("data:image/png;base64,AAAA")).toBe(true);
    expect(appIcon).toHaveBeenLastCalledWith("data:image/png;base64,AAAA");
    expect(api.appIcon(null)).toBe(true);
    expect(appIcon).toHaveBeenLastCalledWith(null);
    expect(api.appIcon("")).toBe(true);
    expect(appIcon).toHaveBeenLastCalledWith(null);
    expect(api.appIcon("logo")).toBe(false);
    expect(api.appIcon("🦊")).toBe(false);
    expect(api.appIcon("character:unknown")).toBe(false);
    expect(api.appIcon(3)).toBe(false);
    expect(api.appIcon(undefined)).toBe(false);
    expect(appIcon).toHaveBeenCalledTimes(5);
    expect(parseAppIcon("https://example.com/a.png")).toBeUndefined();
  });

  it("ignores malformed pages from the app", () => {
    const { api, pageUpdated } = setup(async () => true);
    expect(api.pageUpdated("{not json")).toBe(false);
    expect(api.pageUpdated(null)).toBe(false);
    expect(api.pageUpdated({ ...page, version: "4" })).toBe(false);
    expect(api.pageUpdated({ ...page, id: "" })).toBe(false);
    expect(api.pageUpdated({ ...page, blocks: undefined })).toBe(false);
    expect(pageUpdated).not.toHaveBeenCalled();
    expect(parseUpdatedPage(page)).toEqual(page);
  });

  it("dispatches notefable:page-updated by default", () => {
    const listener = vi.fn();
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    try {
      target.addEventListener("notefable:page-updated", listener);
      const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, post: () => {} });
      expect(api.pageUpdated(JSON.stringify(page))).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect((listener.mock.calls[0][0] as CustomEvent<NotePage>).detail).toEqual(page);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("installs on the window and removes only its own api", () => {
    const target: { notefableEmbed?: ReturnType<typeof createEmbedApi> } = {};
    const first = setup(async () => true).api;
    const removeFirst = installEmbedApi(first, target);
    expect(target.notefableEmbed).toBe(first);
    const second = setup(async () => true).api;
    const removeSecond = installEmbedApi(second, target);
    removeFirst();
    expect(target.notefableEmbed).toBe(second);
    removeSecond();
    expect(target.notefableEmbed).toBeUndefined();
  });
});

describe("native language changes", () => {
  it("accepts enabled effective languages without flushing or replacing a note", async () => {
    const language = vi.fn().mockResolvedValue(true);
    const flush = vi.fn();
    const api = createEmbedApi({ language, flush, openHistory: vi.fn(), post: vi.fn() });
    await expect(api.language("zh-Hant")).resolves.toBe(true);
    expect(language).toHaveBeenCalledWith("zh-Hant");
    await expect(api.language("ko")).resolves.toBe(true);
    expect(language).toHaveBeenCalledWith("ko");
    await expect(api.language("ar")).resolves.toBe(true);
    expect(language).toHaveBeenCalledWith("ar");
    expect(flush).not.toHaveBeenCalled();
    await expect(api.language("nl")).resolves.toBe(false);
    await expect(api.language(null)).resolves.toBe(false);
    expect(language).toHaveBeenCalledTimes(3);
  });
  it("reports a failed language change so the editor can retain its previous dictionary", async () => {
    const api = createEmbedApi({ language: vi.fn().mockRejectedValue(new Error("offline")), flush: vi.fn(), openHistory: vi.fn(), post: vi.fn() });
    await expect(api.language("ja")).resolves.toBe(false);
  });
});


describe("readNativeLanguage", () => {
  it("reads enabled native languages and ignores absent, invalid or throwing bridges", () => {
    const postMessage = () => {};
    expect(readNativeLanguage({ NoteFableNative: { postMessage, language: () => "zh-Hant" } })).toBe("zh-Hant");
    expect(readNativeLanguage({ NoteFableNative: { postMessage, language: () => "ko" } })).toBe("ko");
    expect(readNativeLanguage({ NoteFableNative: { postMessage, language: () => "ar" } })).toBe("ar");
    expect(readNativeLanguage({ NoteFableNative: { postMessage, language: () => "nl" } })).toBeNull();
    expect(readNativeLanguage({ NoteFableNative: { postMessage } })).toBeNull();
    expect(readNativeLanguage({ NoteFableNative: { postMessage, language: () => { throw new Error("gone"); } } })).toBeNull();
  });
});

describe("native theme bridge", () => {
  it("reads valid native theme preferences and updates theme via embed api", () => {
    const postMessage = () => {};
    expect(readNativeTheme({ NoteFableNative: { postMessage, theme: () => "dark" } })).toBe("dark");
    expect(readNativeTheme({ NoteFableNative: { postMessage, theme: () => "light" } })).toBe("light");
    expect(readNativeTheme({ NoteFableNative: { postMessage, theme: () => "system" } })).toBe("system");
    expect(readNativeTheme({ NoteFableNative: { postMessage, theme: () => "invalid" } })).toBeNull();
    expect(readNativeTheme({ NoteFableNative: { postMessage } })).toBeNull();

    const theme = vi.fn();
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, post: () => {}, theme });
    expect(api.theme("dark")).toBe(true);
    expect(api.theme("light")).toBe(true);
    expect(api.theme("system")).toBe(true);
    expect(api.theme("unknown")).toBe(false);
    expect(api.theme(null)).toBe(false);
    expect(theme).toHaveBeenCalledTimes(3);
  });
});

describe("embed reveal", () => {
  it("moves to a search hit in the open page and refuses malformed ids", () => {
    const reveal = vi.fn();
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, reveal, post: () => {} });
    expect(api.reveal("block_1-A")).toBe(true);
    expect(reveal).toHaveBeenCalledWith("block_1-A");
    expect(api.reveal("")).toBe(false);
    expect(api.reveal("a b")).toBe(false);
    expect(api.reveal(42)).toBe(false);
    expect(api.reveal("x".repeat(121))).toBe(false);
    expect(reveal).toHaveBeenCalledTimes(1);
  });
});

describe("native voice input", () => {
  it("requires explicit support even when an old client already has AI consent", async () => {
    const { nativeCanUseVoiceInput } = await import("./native-bridge");
    const old = { postMessage: () => {}, aiConsent: () => true };
    expect(nativeCanUseVoiceInput({ NoteFableNative: old })).toBe(false);
    expect(nativeCanUseVoiceInput({ NoteFableNative: { ...old, canUseVoiceInput: () => true } })).toBe(true);
    expect(nativeCanUseVoiceInput({ NoteFableNative: { ...old, canUseVoiceInput: () => { throw new Error(); } } })).toBe(false);
  });
});

describe("file save capability", () => {
  it("is reported only by apps that declare it", async () => {
    const { inNativeApp, nativeCanSaveFile } = await import("./native-bridge");
    const postMessage = () => {};
    expect(nativeCanSaveFile({ NoteFableNative: { postMessage, canSaveFile: () => true } })).toBe(true);
    expect(nativeCanSaveFile({ NoteFableNative: { postMessage } })).toBe(false);
    expect(nativeCanSaveFile({ NoteFableNative: { postMessage, canSaveFile: () => { throw new Error("gone"); } } })).toBe(false);
    expect(inNativeApp({ NoteFableNative: { postMessage } })).toBe(true);
    expect(inNativeApp({})).toBe(false);
  });
});

describe("refresh backlinks", () => {
  it("tells the open note to re-read its backlinks", async () => {
    const { createEmbedApi } = await import("./native-bridge");
    const refreshBacklinks = vi.fn();
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, post: () => {}, refreshBacklinks });
    expect(api.refreshBacklinks()).toBe(true);
    expect(refreshBacklinks).toHaveBeenCalledTimes(1);
  });
});

describe("open chat capability", () => {
  it("is reported only by apps that declare it, and posts openChat with the message", async () => {
    const { nativeCanOpenChat, postToNative } = await import("./native-bridge");
    const sent: string[] = [];
    const postMessage = (json: string) => { sent.push(json); };
    expect(nativeCanOpenChat({ NoteFableNative: { postMessage, canOpenChat: () => true } })).toBe(true);
    expect(nativeCanOpenChat({ NoteFableNative: { postMessage } })).toBe(false);
    expect(nativeCanOpenChat({ NoteFableNative: { postMessage, canOpenChat: () => { throw new Error("gone"); } } })).toBe(false);
    expect(nativeCanOpenChat({})).toBe(false);
    expect(postToNative({ type: "openChat", id: "c1", messageId: "m1" }, { NoteFableNative: { postMessage } })).toBe(true);
    expect(JSON.parse(sent[0])).toEqual({ type: "openChat", id: "c1", messageId: "m1" });
  });
});

describe("usage limit capability", () => {
  it("reports canShowUsageLimit only when declared and posts usageLimit payload", async () => {
    const { nativeCanShowUsageLimit } = await import("./native-bridge");
    const postMessage = vi.fn();
    expect(nativeCanShowUsageLimit({ NoteFableNative: { postMessage, canShowUsageLimit: () => true } })).toBe(true);
    expect(nativeCanShowUsageLimit({ NoteFableNative: { postMessage } })).toBe(false);
    expect(nativeCanShowUsageLimit({ NoteFableNative: { postMessage, canShowUsageLimit: () => { throw new Error("gone"); } } })).toBe(false);
    expect(postToNative({ type: "usageLimit", tier: "guest", kind: "chat", pageId: "page_1" }, { NoteFableNative: { postMessage } })).toBe(true);
    expect(JSON.parse(postMessage.mock.calls[0][0])).toEqual({ type: "usageLimit", tier: "guest", kind: "chat", pageId: "page_1" });
  });
});

describe("embed persistent page switching bridge", () => {
  it("parses openPage requests, handles close, and forwards pageTrashed ids", () => {
    const openPage = vi.fn();
    const close = vi.fn();
    const pageTrashed = vi.fn();
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, openPage, close, pageTrashed, post: () => {} });

    expect(api.openPage("page_1")).toBe(true);
    expect(openPage).toHaveBeenLastCalledWith({ id: "page_1", reveal: null, model: null, reasoning: null });

    expect(api.openPage(JSON.stringify({ id: "page_2", reveal: "blk-9", model: "gpt-5", reasoning: "high" }))).toBe(true);
    expect(openPage).toHaveBeenLastCalledWith({ id: "page_2", reveal: "blk-9", model: "gpt-5", reasoning: "high" });

    // Malformed reveal is dropped while valid id still opens; malformed id is rejected.
    expect(api.openPage({ id: "page_3", reveal: "bad id!" })).toBe(true);
    expect(openPage).toHaveBeenLastCalledWith({ id: "page_3", reveal: null, model: null, reasoning: null });
    expect(api.openPage({ id: "bad id" })).toBe(false);
    expect(api.openPage("{broken")).toBe(false);
    expect(api.openPage("")).toBe(false);

    expect(api.close()).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);

    expect(api.pageTrashed(JSON.stringify(["p1", "p2", "bad id"]))).toBe(true);
    expect(pageTrashed).toHaveBeenCalledWith(["p1", "p2"]);
    expect(api.pageTrashed("[]")).toBe(false);
    expect(api.pageTrashed("not-json")).toBe(false);

    // Without callbacks installed, openPage and close report false so native falls back cleanly.
    const minimal = createEmbedApi({ flush: async () => true, openHistory: () => {}, post: () => {} });
    expect(minimal.openPage("page_1")).toBe(false);
    expect(minimal.close()).toBe(false);
  });
});

describe("slides wizard bridge", () => {
  it("accepts only known sources with well-formed ids", async () => {
    const { parseSlidesWizardRequest } = await import("./native-bridge");
    expect(parseSlidesWizardRequest({ action: "back" })).toEqual({ action: "back" });
    expect(parseSlidesWizardRequest(JSON.stringify({ action: "open", source: { type: "new" }, model: " luna ", reasoning: "" })))
      .toEqual({ action: "open", source: { type: "new", groupId: null, parentId: null }, model: "luna", reasoning: null });
    expect(parseSlidesWizardRequest({ action: "open", source: { type: "new", groupId: "g1", parentId: null } })).toMatchObject({ source: { groupId: "g1", parentId: null } });
    expect(parseSlidesWizardRequest({ action: "open", source: { type: "note", pageId: "n1", extra: 1 } })).toMatchObject({ source: { type: "note", pageId: "n1" } });
    expect(parseSlidesWizardRequest({ action: "open", source: { type: "chat", sessionId: "s1" } })).toMatchObject({ source: { type: "chat", sessionId: "s1" } });
    for (const value of [
      null, "back", "{broken", { action: "close" }, { action: "open" }, { action: "open", source: { type: "topic" } },
      { action: "open", source: { type: "note" } }, { action: "open", source: { type: "chat", sessionId: "bad id" } },
      { action: "open", source: { type: "new", parentId: "bad id" } }, { action: "open", source: { type: "new", groupId: 3 } },
    ]) {
      expect(parseSlidesWizardRequest(value)).toBeNull();
    }
  });

  it("passes commands to the page and reports whether they did anything", () => {
    const slidesWizard = vi.fn((command: { action: string }) => command.action === "open");
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, slidesWizard, post: () => {} });
    expect(api.slidesWizard({ action: "open", source: { type: "note", pageId: "n1" } })).toBe(true);
    expect(api.slidesWizard({ action: "back" })).toBe(false);
    expect(api.slidesWizard({ action: "other" })).toBe(false);
    expect(slidesWizard).toHaveBeenCalledTimes(2);
    expect(createEmbedApi({ flush: async () => true, openHistory: () => {}, post: () => {} }).slidesWizard({ action: "back" })).toBe(false);
  });

  it("reports canShowSlidesWizard only when declared", async () => {
    const { nativeCanShowSlidesWizard } = await import("./native-bridge");
    const postMessage = vi.fn();
    expect(nativeCanShowSlidesWizard({ NoteFableNative: { postMessage, canShowSlidesWizard: () => true } })).toBe(true);
    expect(nativeCanShowSlidesWizard({ NoteFableNative: { postMessage } })).toBe(false);
    expect(nativeCanShowSlidesWizard({ NoteFableNative: { postMessage, canShowSlidesWizard: () => { throw new Error("gone"); } } })).toBe(false);
    expect(nativeCanShowSlidesWizard({})).toBe(false);
    expect(postToNative({ type: "slidesWizard", state: "closed", busy: true }, { NoteFableNative: { postMessage } })).toBe(true);
    expect(JSON.parse(postMessage.mock.calls[0][0])).toEqual({ type: "slidesWizard", state: "closed", busy: true });
  });
});

describe("pptx import bridge", () => {
  it("parses valid open/back commands and rejects malformed ids", async () => {
    const { parsePptxImportRequest } = await import("./native-bridge");
    expect(parsePptxImportRequest({ action: "back" })).toEqual({ action: "back" });
    expect(parsePptxImportRequest(JSON.stringify({ action: "open" }))).toEqual({ action: "open", groupId: null, parentId: null });
    expect(parsePptxImportRequest({ action: "open", groupId: "grp_1", parentId: null })).toEqual({ action: "open", groupId: "grp_1", parentId: null });
    expect(parsePptxImportRequest({ action: "open", parentId: "pg-1" })).toEqual({ action: "open", groupId: null, parentId: "pg-1" });
    for (const bad of [null, "back", "{broken", { action: "close" }, { action: "open", groupId: "bad id" }, { action: "open", parentId: 123 }]) {
      expect(parsePptxImportRequest(bad)).toBeNull();
    }
  });

  it("forwards commands through embed api and gates native capability", async () => {
    const { nativeCanShowPptxImport } = await import("./native-bridge");
    const pptxImport = vi.fn((command: { action: string }) => command.action === "open");
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, pptxImport, post: () => {} });
    expect(api.pptxImport({ action: "open", groupId: "g1" })).toBe(true);
    expect(api.pptxImport({ action: "back" })).toBe(false);
    expect(api.pptxImport({ action: "nope" })).toBe(false);
    expect(pptxImport).toHaveBeenCalledTimes(2);

    const postMessage = vi.fn();
    expect(nativeCanShowPptxImport({ NoteFableNative: { postMessage, canShowPptxImport: () => true } })).toBe(true);
    expect(nativeCanShowPptxImport({ NoteFableNative: { postMessage } })).toBe(false);
    expect(postToNative({ type: "pptxImport", state: "open" }, { NoteFableNative: { postMessage } })).toBe(true);
    expect(JSON.parse(postMessage.mock.calls[0][0])).toEqual({ type: "pptxImport", state: "open" });
  });
});

describe("proposal preview bridge", () => {
  it("parses open requests and rejects malformed ids", async () => {
    const { parseProposalPreviewRequest } = await import("./native-bridge");
    expect(parseProposalPreviewRequest({ action: "open", id: "prop_1" })).toEqual({ id: "prop_1" });
    expect(parseProposalPreviewRequest(JSON.stringify({ action: "open", id: "prop-2" }))).toEqual({ id: "prop-2" });
    for (const bad of [null, "open", "{broken", { action: "close", id: "prop_1" }, { action: "open" }, { action: "open", id: 7 }, { action: "open", id: "bad id" }, { action: "open", id: "../x" }]) {
      expect(parseProposalPreviewRequest(bad)).toBeNull();
    }
  });

  it("forwards valid requests and refuses without a handler", () => {
    const proposalPreview = vi.fn((id: string) => id === "prop_1");
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, proposalPreview, post: () => {} });
    expect(api.proposalPreview({ action: "open", id: "prop_1" })).toBe(true);
    expect(api.proposalPreview({ action: "open", id: "prop_2" })).toBe(false);
    expect(api.proposalPreview({ action: "open", id: "bad id" })).toBe(false);
    expect(proposalPreview).toHaveBeenCalledTimes(2);
    expect(createEmbedApi({ flush: async () => true, openHistory: () => {}, post: () => {} }).proposalPreview({ action: "open", id: "prop_1" })).toBe(false);
  });
});

describe("pageIcon bridge", () => {
  it("parses valid emojis, uploaded icon keys, and null/empty removals", async () => {
    const { parsePageIcon } = await import("./native-bridge");
    expect(parsePageIcon(null)).toBeNull();
    expect(parsePageIcon("")).toBeNull();
    expect(parsePageIcon("🔥")).toBe("🔥");
    expect(parsePageIcon("upload:page-covers/user1/00000000-0000-0000-0000-000000000001.png")).toBe("upload:page-covers/user1/00000000-0000-0000-0000-000000000001.png");
    for (const bad of ["hello", "🔥🔥", "https://example.com/a.png", "upload:../etc/passwd", 123, {}]) {
      expect(parsePageIcon(bad)).toBeUndefined();
    }
  });

  it("forwards valid pageIcon values and returns false when absent or rejected", () => {
    const pageIcon = vi.fn((icon: string | null, pageId?: string) => icon !== "🚫" && (!pageId || pageId === "pg_1"));
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, pageIcon, post: () => {} });
    expect(api.pageIcon("📘", "pg_1")).toBe(true);
    expect(api.pageIcon("📘", "pg_other")).toBe(false);
    expect(api.pageIcon("📘", "bad id")).toBe(false);
    expect(api.pageIcon(null)).toBe(true);
    expect(api.pageIcon("")).toBe(true);
    expect(api.pageIcon("🚫")).toBe(false);
    expect(api.pageIcon("not-an-emoji")).toBe(false);
    expect(pageIcon).toHaveBeenCalledTimes(5);
    expect(pageIcon).toHaveBeenNthCalledWith(1, "📘", "pg_1");
    expect(pageIcon).toHaveBeenNthCalledWith(2, "📘", "pg_other");
    expect(pageIcon).toHaveBeenNthCalledWith(3, null);
    expect(pageIcon).toHaveBeenNthCalledWith(4, null);

    const noHandler = createEmbedApi({ flush: async () => true, openHistory: () => {}, post: () => {} });
    expect(noHandler.pageIcon("📘")).toBe(false);
  });
});

describe("nativeCanEditPageMeta", () => {
  it("reports true only when the native host declares canEditPageMeta", async () => {
    const { nativeCanEditPageMeta } = await import("./native-bridge");
    const postMessage = vi.fn();
    expect(nativeCanEditPageMeta({ NoteFableNative: { postMessage, canEditPageMeta: () => true } })).toBe(true);
    expect(nativeCanEditPageMeta({ NoteFableNative: { postMessage, canEditPageMeta: () => false } })).toBe(false);
    expect(nativeCanEditPageMeta({ NoteFableNative: { postMessage } })).toBe(false);
    expect(nativeCanEditPageMeta({ NoteFableNative: { postMessage, canEditPageMeta: () => { throw new Error("boom"); } } })).toBe(false);
    expect(nativeCanEditPageMeta({})).toBe(false);
  });
});

describe("native third-party AI consent bridge", () => {
  it("reads capability, initial state, embed updates, handler registration, and AI API path matching", async () => {
    const {
      ensureNativeAiConsent,
      isThirdPartyAiApiPath,
      nativeCanRequestAiConsent,
      readNativeAiConsent,
      registerNativeAiConsentHandler,
    } = await import("./native-bridge");
    const postMessage = vi.fn();
    expect(nativeCanRequestAiConsent({ NoteFableNative: { postMessage, canRequestAiConsent: () => true } })).toBe(true);
    expect(nativeCanRequestAiConsent({ NoteFableNative: { postMessage } })).toBe(false);
    expect(readNativeAiConsent({ NoteFableNative: { postMessage, aiConsent: () => false } })).toBe(false);
    expect(readNativeAiConsent({ NoteFableNative: { postMessage, aiConsent: () => true } })).toBe(true);
    expect(readNativeAiConsent({ NoteFableNative: { postMessage } })).toBeUndefined();

    const aiConsent = vi.fn();
    const api = createEmbedApi({ flush: async () => true, openHistory: () => {}, aiConsent, post: () => {} });
    expect(api.aiConsent(true)).toBe(true);
    expect(api.aiConsent(false)).toBe(true);
    expect(api.aiConsent("yes")).toBe(false);
    expect(aiConsent).toHaveBeenCalledTimes(2);

    expect(await ensureNativeAiConsent()).toBe(true);
    const unregister = registerNativeAiConsentHandler(async () => false);
    expect(await ensureNativeAiConsent()).toBe(false);
    unregister();
    expect(await ensureNativeAiConsent()).toBe(true);

    expect(isThirdPartyAiApiPath("/api/chat")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/images")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/transcribe")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/transcribe/live")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/pages/generate")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/pages/diagram")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/pages/images")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/pages/slides/outline")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/pages/slides/deck")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/sessions/abc123/page")).toBe(true);
    expect(isThirdPartyAiApiPath("/api/pages")).toBe(false);
    expect(isThirdPartyAiApiPath("/api/search")).toBe(false);
  });

  it("detaches in-flight workspace page list reads on native bridge mutation and navigation hooks", async () => {
    const samplePage = {
      id: "p1",
      kind: "note" as const,
      title: "Updated",
      icon: null,
      cover: null,
      coverPosition: null,
      blocks: [],
      version: 2,
      updatedAt: "2026-12-01T00:00:00.000Z",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const api = createEmbedApi({
      flush: async () => true,
      openHistory: () => {},
      pageUpdated: () => {},
      pageSettings: () => {},
      pageTrashed: () => {},
      refreshBacklinks: () => {},
      openPage: () => {},
      close: () => {},
      slidesWizard: () => true,
      aiGenerate: () => true,
      pptxImport: () => true,
      post: () => {},
    });
    const triggers: [string, () => void][] = [
      ["pageUpdated", () => { expect(api.pageUpdated(samplePage)).toBe(true); }],
      ["pageSettings", () => { expect(api.pageSettings({ id: "p1", favoritedAt: "2026-12-01T00:00:00.000Z" })).toBe(true); }],
      ["pageTrashed", () => { expect(api.pageTrashed(["p1"])).toBe(true); }],
      ["refreshBacklinks", () => { expect(api.refreshBacklinks()).toBe(true); }],
      ["openPage", () => { expect(api.openPage("p2")).toBe(true); }],
      ["close", () => { expect(api.close()).toBe(true); }],
      ["slidesWizard open", () => { expect(api.slidesWizard({ action: "open", source: { type: "new" } })).toBe(true); }],
      ["aiGenerate open", () => { expect(api.aiGenerate({ action: "open", kind: "note" })).toBe(true); }],
      ["pptxImport open", () => { expect(api.pptxImport({ action: "open" })).toBe(true); }],
    ];

    try {
      for (const [label, trigger] of triggers) {
        resetWorkspacePageListForTests();
        const resolvers: ((res: Response) => void)[] = [];
        vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { resolvers.push(resolve); })));

        const preCall = fetchWorkspacePageList();
        expect(resolvers).toHaveLength(1);
        trigger();
        const postCall = fetchWorkspacePageList();
        expect(resolvers, `${label} must detach in-flight coalescing`).toHaveLength(2);

        const before = [{ id: "p1", kind: "note", title: "Before", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }];
        const after = [{ id: "p1", kind: "note", title: "After", icon: null, version: 2, updatedAt: "2026-12-01T00:01:00.000Z" }];
        resolvers[0](Response.json({ pages: before }));
        resolvers[1](Response.json({ pages: after }));
        await expect(preCall).resolves.toEqual({ status: "ok", pages: before });
        await expect(postCall).resolves.toEqual({ status: "ok", pages: after });
      }
    } finally {
      resetWorkspacePageListForTests();
      vi.unstubAllGlobals();
    }
  });
});
