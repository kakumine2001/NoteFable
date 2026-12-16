import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanInfo } from "@/lib/billing-client";

const state = vi.hoisted(() => ({ plan: null as PlanInfo | null }));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: vi.fn(),
  useId: () => "plan-title",
  useState: (initial: unknown) => {
    const value = typeof initial === "function" ? (initial as () => unknown)() : initial;
    if (value === null) return [state.plan, vi.fn()];
    return [value, vi.fn()];
  },
}));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({
    tag: "en",
    t: (key: string, params?: Record<string, string | number>) =>
      params ? key.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? "")) : key,
  }),
}));

import { PlanSettings } from "./plan-settings";

function collectText(node: unknown): string {
  const raw = (function walk(value: unknown): string {
    if (typeof value === "string" || typeof value === "number") return String(value);
    if (Array.isArray(value)) return value.map(walk).join(" ");
    if (value && typeof value === "object" && "props" in value) {
      const props = (value as { props?: Record<string, unknown> }).props;
      return props && "children" in props ? walk(props.children) : "";
    }
    return "";
  })(node);
  return raw.replace(/\s+/g, " ").trim();
}

describe("PlanSettings usage meters and copy", () => {
  beforeEach(() => {
    state.plan = null;
  });

  it("hides monthly image usage on Free plan and uses image generations wording", () => {
    state.plan = {
      plan: "free",
      provider: null,
      billing: true,
      priceJpy: 500,
      trialDays: 0,
      canManage: false,
      manageUrl: null,
      subscription: null,
      usage: {
        chat: { used: 3, limit: 40, period: "day", resetsAt: "2026-11-22T00:00:00Z" },
        image: { used: 4, limit: 20, period: "month", resetsAt: "2026-12-01T00:00:00Z", daily: { used: 1, limit: 5, resetsAt: "2026-11-22T00:00:00Z" } },
      },
    };
    const text = collectText(PlanSettings());
    expect(text).toContain("Messages today");
    expect(text).toContain("3 / 40");
    expect(text).toContain("Image generations today");
    expect(text).toContain("1 / 5");
    expect(text).not.toContain("Images generated this month");
    expect(text).not.toContain("4 / 20");
    expect(text).toContain("2,000 messages and 60 image generations a month, and 10 GB of storage. Cancel anytime.");
    // サーバーが使用量を返さない間（古い応答）は、容量の欄を出さない。
    expect(text).not.toContain("Storage");
  });

  it("shows monthly image usage on Free plan once the monthly cap is reached", () => {
    state.plan = {
      plan: "free",
      provider: null,
      billing: true,
      priceJpy: 500,
      trialDays: 0,
      canManage: false,
      manageUrl: null,
      subscription: null,
      usage: {
        chat: { used: 0, limit: 40, period: "day", resetsAt: "2026-11-22T00:00:00Z" },
        image: { used: 20, limit: 20, period: "month", resetsAt: "2026-12-01T00:00:00Z", daily: { used: 0, limit: 5, resetsAt: "2026-11-22T00:00:00Z" } },
      },
    };
    const text = collectText(PlanSettings());
    expect(text).toContain("Images generated this month 20 / 20");
    expect(text).toContain("Image generations today 0 / 5");
  });

  it("shows only monthly message and image counts on Pro, alongside storage", () => {
    state.plan = {
      plan: "pro",
      provider: "stripe",
      billing: true,
      priceJpy: 500,
      trialDays: 0,
      canManage: true,
      manageUrl: null,
      subscription: null,
      storage: { used: 48234496, limit: 10737418240 },
      usage: {
        chat: { used: 120, limit: 2000, period: "month", resetsAt: "2026-12-21T00:00:00Z" },
        image: { used: 12, limit: 60, period: "month", resetsAt: "2026-12-21T00:00:00Z", daily: { used: 2, limit: 10, resetsAt: "2026-11-22T00:00:00Z" } },
      },
    };
    const text = collectText(PlanSettings());
    expect(text).toContain("Messages this month");
    expect(text).toContain("Images generated this month");
    expect(text).toContain("12 / 60");
    expect(text).toContain("120 / 2000");
    expect(text).not.toContain("Image generations today");
    expect(text).not.toContain("2 / 10");
    expect(text).toContain("Storage");
  });

  it("shows how much storage is used, with a full bar at the limit", () => {
    state.plan = {
      plan: "free",
      provider: null,
      billing: false,
      priceJpy: 500,
      trialDays: 0,
      canManage: false,
      manageUrl: null,
      subscription: null,
      usage: {
        chat: { used: 0, limit: 40, period: "day", resetsAt: "2026-11-22T00:00:00Z" },
        image: { used: 0, limit: 20, period: "month", resetsAt: "2026-12-01T00:00:00Z", daily: { used: 0, limit: 5, resetsAt: "2026-11-22T00:00:00Z" } },
      },
      storage: { used: Math.round(12.5 * 1024 * 1024), limit: 500 * 1024 * 1024 },
    };
    const text = collectText(PlanSettings());
    expect(text).toContain("Storage 12 MB / 500 MB");
    expect(text).toContain("Files you delete free up space about a week later.");
    expect(storageBar(PlanSettings())).toEqual({ full: false, width: "2.5%" });

    // 上限ちょうど・超えたとき（生成画像は上限を少し超えることがある）は、満杯のバーで止める。
    state.plan.storage = { used: 500 * 1024 * 1024, limit: 500 * 1024 * 1024 };
    expect(collectText(PlanSettings())).toContain("Storage 500 MB / 500 MB");
    expect(storageBar(PlanSettings())).toEqual({ full: true, width: "100%" });
    state.plan.storage = { used: 510 * 1024 * 1024, limit: 500 * 1024 * 1024 };
    expect(storageBar(PlanSettings())).toEqual({ full: true, width: "100%" });
  });
});

// 「Storage」の行のバー（クラスと幅）。
function storageBar(node: unknown) {
  let found: { full: boolean; width: string } | null = null;
  (function walk(value: unknown, inStorage: boolean): void {
    if (Array.isArray(value)) return value.forEach((item) => walk(item, inStorage));
    if (!value || typeof value !== "object" || !("props" in value)) return;
    const props = (value as { props?: Record<string, unknown> }).props ?? {};
    const className = typeof props.className === "string" ? props.className : "";
    const here = inStorage || (className === "settings-plan-meter" && collectText(value).startsWith("Storage"));
    if (here && className.startsWith("settings-plan-bar")) {
      const fill = props.children as { props: { style: { width: string } } };
      found = { full: className.includes("is-full"), width: fill.props.style.width };
      return;
    }
    walk(props.children, here);
  })(node, false);
  return found;
}
