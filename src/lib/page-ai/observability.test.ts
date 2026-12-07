import { afterEach, describe, expect, it, vi } from "vitest";
import { logPageAiEvent, opIndexOf, stackFrames, withOpIndex } from "./observability";

describe("page AI observability", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes one JSON line per event", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    logPageAiEvent({ evt: "page_tool.rejected", tool: "propose_slides_edit", pageKind: "slides", op: "update_slide", opIndex: 2, code: "slides_edit", counts: { operations: 3 } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({ evt: "page_tool.rejected", tool: "propose_slides_edit", pageKind: "slides", op: "update_slide", opIndex: 2, code: "slides_edit", counts: { operations: 3 } });
  });

  it("remembers which operation threw, and not a failure after the last operation", () => {
    const thrown = (() => {
      try {
        withOpIndex((at) => {
          for (let index = 0; index < 3; index++) {
            at.opIndex = index;
            if (index === 1) throw new Error("bad op");
          }
          return null;
        });
      } catch (error) {
        return error;
      }
    })();
    expect(opIndexOf(thrown)).toBe(1);
    const late = (() => {
      try {
        withOpIndex((at) => {
          at.opIndex = 0;
          at.opIndex = -1;
          throw new Error("final check");
        });
      } catch (error) {
        return error;
      }
    })();
    expect(opIndexOf(late)).toBeUndefined();
    expect(opIndexOf("not an object")).toBeUndefined();
  });

  it("keeps stack frames but never the error message", () => {
    const error = new TypeError("secret page text");
    const frames = stackFrames(error);
    expect(frames?.length).toBeGreaterThan(0);
    expect(frames!.every((line) => line.startsWith("at "))).toBe(true);
    expect(frames!.join("\n")).not.toContain("secret page text");
    expect(stackFrames("nope")).toBeUndefined();
  });
});
