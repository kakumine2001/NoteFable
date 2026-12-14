import { describe, expect, it } from "vitest";
import { scrollEdgesOf } from "@/lib/use-scroll-edges";

describe("scrollEdgesOf", () => {
  it("reports no overflow when content fits", () => {
    expect(scrollEdgesOf(0, 300, 300)).toEqual({ start: false, end: false });
    expect(scrollEdgesOf(0, 301, 300)).toEqual({ start: false, end: false });
  });

  it("tracks start and end edges in LTR (positive scrollLeft)", () => {
    expect(scrollEdgesOf(0, 500, 300)).toEqual({ start: false, end: true });
    expect(scrollEdgesOf(100, 500, 300)).toEqual({ start: true, end: true });
    expect(scrollEdgesOf(200, 500, 300)).toEqual({ start: true, end: false });
  });

  it("tracks start and end edges in RTL (negative scrollLeft)", () => {
    expect(scrollEdgesOf(0, 500, 300)).toEqual({ start: false, end: true });
    expect(scrollEdgesOf(-100, 500, 300)).toEqual({ start: true, end: true });
    expect(scrollEdgesOf(-200, 500, 300)).toEqual({ start: true, end: false });
  });
});
