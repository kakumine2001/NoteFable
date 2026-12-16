import { msg } from "@/lib/i18n/translate";
import type { PageKind } from "@/lib/page-kinds";

// The persisted value stays language-independent. Localize only at display time.
export const UNTITLED_PAGE_TITLE = "Untitled";

type PageTitle = string | null | undefined;

export function isUntitledPageTitle(title: PageTitle): boolean {
  const trimmed = title?.trim();
  return !trimmed || trimmed === UNTITLED_PAGE_TITLE;
}

export function editablePageTitle(title: PageTitle): string {
  return isUntitledPageTitle(title) ? "" : title!;
}

export function untitledPageLabelKey(kind?: PageKind): string {
  if (kind === "whiteboard") return msg("New whiteboard");
  if (kind === "slides") return msg("New slide deck");
  return msg("New page");
}

export function displayPageTitle(title: PageTitle, t: (key: string) => string, kind?: PageKind): string {
  return isUntitledPageTitle(title) ? t(untitledPageLabelKey(kind)) : title!.trim();
}

// Model inputs use the English placeholder, never the storage sentinel.
export function modelPageTitle(page: { title: string; kind?: PageKind }): string {
  return displayPageTitle(page.title, msg, page.kind);
}

export function pageTitleClassName(base: string, title: PageTitle): string {
  return isUntitledPageTitle(title) ? `${base} is-untitled` : base;
}
