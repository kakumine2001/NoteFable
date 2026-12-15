import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { PublicNoteUnavailable, PublicNoteView, PublicWhiteboardView } from "@/components/public-note-view";
import { PublicSlidesView } from "@/components/public-slides-view";
import { displayPageTitle } from "@/lib/page-title";
import { LOCALE_COOKIE, parsePreference, resolveLocale } from "@/lib/i18n/locale";
import { messagesFor } from "@/lib/i18n/messages";
import { createTranslator } from "@/lib/i18n/translate";
import { resolvePublicShare } from "@/lib/note-share-server";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ token: string; pageId: string }> };

async function requestLocale() {
  const [cookieStore, headerStore] = await Promise.all([cookies(), headers()]);
  return resolveLocale({
    preference: parsePreference(cookieStore.get(LOCALE_COOKIE)?.value),
    acceptLanguage: headerStore.get("accept-language"),
    country: headerStore.get("x-vercel-ip-country"),
  });
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { token, pageId } = await params;
  const resolved = await resolvePublicShare(token, pageId, undefined, { includeEmbeddedWhiteboards: false });
  const t = createTranslator(messagesFor(await requestLocale()));
  const title = resolved ? `${displayPageTitle(resolved.page.title, t, resolved.page.kind)} — NoteFable` : "NoteFable";
  return {
    title,
    robots: { index: false, follow: false },
  };
}

export default async function PublicSharedSubpage({ params }: Props) {
  const [{ token, pageId }, locale] = await Promise.all([params, requestLocale()]);
  const resolved = await resolvePublicShare(token, pageId);
  if (!resolved) return <PublicNoteUnavailable locale={locale} />;
  // ホワイトボードは拡大縮小・移動だけができる読み取り専用のビュー、スライドは放映のビュー（読み取り専用）、ノートは本文のビュー。
  if (resolved.page.kind === "whiteboard") return <PublicWhiteboardView data={resolved} locale={locale} />;
  if (resolved.page.kind === "slides") return <PublicSlidesView data={resolved} locale={locale} />;
  return <PublicNoteView data={resolved} locale={locale} />;
}
