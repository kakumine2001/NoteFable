import { afterEach, describe, expect, it } from "vitest";
import type { Message } from "@/types/chat";
import {
  answerSave, beginAnswerHistory, clearAnswerSaves, finishAnswerSave, markAnswerPagesUnavailable,
  renameAnswerSave, restoreAnswerPage, SAVING_ANSWER, startAnswerSave,
} from "./answer-save-state";

const key = "s1\nm1";
function history(page?: string, id = "m1"): Message[] {
  return [{ id, role: "ASSISTANT", content: "Plan", ...(page ? { savedPageId: page } : {}) }];
}

afterEach(clearAnswerSaves);

describe("saved answer history", () => {
  it("uses a disk link only until the first successful history confirms absence", () => {
    const apply = beginAnswerHistory("s1");
    expect(answerSave(key, "cache")).toBe("cache");
    apply(history());
    expect(answerSave(key, "cache")).toBeUndefined();
    expect(answerSave("s2\nm1", "other-cache")).toBe("other-cache");
  });

  it("replaces a completed local save, including after the original is restored", () => {
    expect(answerSave(key, "initial-cache")).toBe("initial-cache");
    finishAnswerSave(startAnswerSave(key)!, "p1");
    expect(answerSave(key, "initial-cache")).toBe("p1");
    const slow = beginAnswerHistory("s1");
    beginAnswerHistory("s1")(history("p2"));
    restoreAnswerPage("p1");
    expect(slow(history("p1"))).toEqual(history("p2"));
    expect(answerSave(key, "p1")).toBe("p2");
    expect(startAnswerSave(key)).toBeNull();
  });

  it("honors explicit absence, a remote restore, and local page changes during a read", () => {
    finishAnswerSave(startAnswerSave(key)!, "p1");
    const slow = beginAnswerHistory("s1");
    beginAnswerHistory("s1")(history());
    expect(slow(history("p1"))).toEqual(history());
    expect(answerSave(key, "p1")).toBeUndefined();
    beginAnswerHistory("s1")(history("p1"));
    expect(answerSave(key)).toBe("p1");

    const beforeTrash = beginAnswerHistory("s1");
    markAnswerPagesUnavailable(["p1"]);
    expect(beforeTrash(history("p1"))).toEqual(history());
    expect(answerSave(key, "p1")).toBeUndefined();
    const beforeRestore = beginAnswerHistory("s1");
    restoreAnswerPage("p1");
    expect(beforeRestore(history())).toEqual(history("p1"));
    expect(answerSave(key)).toBe("p1");
  });

  it("protects a pending and then completed save across ID handoff without blocking other answers", () => {
    const saving = startAnswerSave("s1\ntemp")!;
    const beforeDone = beginAnswerHistory("s1");
    renameAnswerSave("s1\ntemp", key);
    expect(answerSave(key, "cached")).toBe(SAVING_ANSWER);
    finishAnswerSave(saving, "p1");
    const second = history("other", "m2");
    expect(beforeDone([...history(), ...second])).toEqual([...history("p1"), ...second]);
    expect(answerSave(key)).toBe("p1");
    expect(answerSave("s1\nm2")).toBe("other");
    beginAnswerHistory("s1")(history("p2"));
    expect(answerSave(key)).toBe("p2");
  });

  it("keeps the spinner over a new remote link, then exposes that link if saving fails", () => {
    const saving = startAnswerSave(key)!;
    const slow = beginAnswerHistory("s1");
    beginAnswerHistory("s1")(history("p2"));
    expect(answerSave(key, "p2")).toBe(SAVING_ANSWER);
    expect(startAnswerSave(key)).toBeNull();
    finishAnswerSave(saving);
    expect(slow(history())).toEqual(history("p2"));
    expect(answerSave(key, "p1")).toBe("p2");
  });

  it("ignores failed reads, unrelated sessions and previous identities", () => {
    const first = beginAnswerHistory("s1");
    beginAnswerHistory("s1"); // network error
    beginAnswerHistory("s2")(history("different"));
    first(history("p1"));
    expect(answerSave(key)).toBe("p1");
    const oldIdentity = beginAnswerHistory("s1");
    clearAnswerSaves();
    oldIdentity(history("p1"));
    expect(answerSave(key)).toBeUndefined();
  });
});
