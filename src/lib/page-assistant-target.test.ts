import { describe, expect, it } from "vitest";
import { heldSendAction } from "@/lib/page-assistant-target";

// 預かった送信は、預けたときに画面に出ていた会話がそのまま確かめられたときだけ送る。
describe("heldSendAction", () => {
  it("waits while the conversation on screen is not confirmed yet", () => {
    expect(heldSendAction({ text: "hi", target: "s1" }, { target: "s1", confirmed: false })).toBe("wait");
  });

  it("sends once that same conversation is confirmed, including a new conversation", () => {
    expect(heldSendAction({ text: "hi", target: "s1" }, { target: "s1", confirmed: true })).toBe("send");
    expect(heldSendAction({ text: "hi", target: "" }, { target: "", confirmed: true })).toBe("send");
  });

  it("drops it when the screen switched to another conversation, confirmed or not", () => {
    expect(heldSendAction({ text: "hi", target: "s1" }, { target: "s2", confirmed: true })).toBe("drop");
    expect(heldSendAction({ text: "hi", target: "s1" }, { target: "s2", confirmed: false })).toBe("drop");
    expect(heldSendAction({ text: "hi", target: "s1" }, { target: "", confirmed: true })).toBe("drop");
    expect(heldSendAction({ text: "hi", target: "" }, { target: "s1", confirmed: true })).toBe("drop");
  });
});
