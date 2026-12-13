import { afterEach, describe, expect, it } from "vitest";
import { cancelProjectsOverviewFocus, requestProjectsOverviewFocus, takeProjectsOverviewFocus } from "@/lib/projects-overview-focus";

// 開いていたプロジェクトを消したあと、プロジェクト一覧が 1 回だけフォーカスを受け取る頼み。
describe("projects overview focus request", () => {
  afterEach(() => cancelProjectsOverviewFocus());

  it("is not set until requested, and is used up by the first take", () => {
    expect(takeProjectsOverviewFocus(1_000)).toBe(false);
    requestProjectsOverviewFocus(1_000);
    expect(takeProjectsOverviewFocus(1_500)).toBe(true);
    expect(takeProjectsOverviewFocus(1_600)).toBe(false);
  });

  it("can be withdrawn when the overview is not shown after all", () => {
    requestProjectsOverviewFocus(1_000);
    cancelProjectsOverviewFocus();
    expect(takeProjectsOverviewFocus(1_100)).toBe(false);
  });

  it("goes stale so a much later visit to the overview does not take focus", () => {
    requestProjectsOverviewFocus(1_000);
    expect(takeProjectsOverviewFocus(11_000)).toBe(false);
    requestProjectsOverviewFocus(1_000);
    expect(takeProjectsOverviewFocus(10_999)).toBe(true);
  });
});
