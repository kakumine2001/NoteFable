import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { generateMetadata } from "@/app/[locale]/page";
import { I18nProvider } from "@/components/i18n-provider";
import { ModelsProvider } from "@/components/models-provider";
import { ThreadLanding } from "@/components/thread-landing";
import { LOCALES, type Locale } from "@/lib/i18n/locale";
import { messagesFor } from "@/lib/i18n/messages";
import { createTranslator } from "@/lib/i18n/translate";
import { publicModels } from "@/lib/model-registry";

function renderLanding(locale: Locale) {
  return renderToStaticMarkup(
    <I18nProvider locale={locale} messages={messagesFor(locale)}>
      <ModelsProvider models={publicModels()}>
        <ThreadLanding />
      </ModelsProvider>
    </I18nProvider>,
  );
}

function escapeHtmlText(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
}

describe("ThreadLanding", () => {
  it("localizes the hero, highlights the keyword, and keeps the sample note in the scrolling journey in all 17 locales", () => {
    for (const locale of LOCALES) {
      const html = renderLanding(locale);
      const dict = messagesFor(locale);
      const t = createTranslator(dict);

      const parts = t("to **notes**.").split("**");
      expect(parts, locale).toHaveLength(3);
      const [before, keyword, after] = parts.map(escapeHtmlText);
      expect(keyword, locale).toBeTruthy();
      expect(html).toContain(`<h1 id="tl-title">${escapeHtmlText(t("From chat"))}<br/>${before}<span class="tl-mark">${keyword}</span>${after}</h1>`);
      expect(html).toContain(escapeHtmlText(t("Turn AI answers into notes. Keep writing, sketch a diagram, or make slides.")));
      expect(html).not.toContain('href="#tl-keep"');
      expect(html).toContain('id="tl-keep"');
      expect(html).toContain('class="tl-illustration"');
      expect(html).not.toContain("tl-composer");
      expect(html, `${locale}: browser CTA`).toContain(escapeHtmlText(t("Start in browser")));
      expect(html.match(/href="\/app"/g)).toHaveLength(1);
      expect(html.indexOf('href="/app"')).toBeLessThan(html.indexOf('id="tl-keep"'));
      expect(html.match(/class="tl-stores"/g)).toHaveLength(1);
      expect(html.indexOf('class="tl-stores"')).toBeGreaterThan(html.indexOf('<footer'));
      expect(html, `${locale}: revise station title`).toContain(escapeHtmlText(t("Let the AI edit your pages with you.")));
      expect(html, `${locale}: revise proposal card`).toContain(escapeHtmlText(t("{op} · start of note", { op: t("Insert") })));
      expect(html, `${locale}: whiteboard station title`).toContain(escapeHtmlText(t("Map ideas out on a whiteboard.")));
      expect(html, `${locale}: slides station title`).toContain(escapeHtmlText(t("Turn notes into slides ready to present.")));
      expect(html, `${locale}: find station title`).toContain(escapeHtmlText(t("Find it again, however you typed it.")));
      expect(html, `${locale}: share fact title`).toContain(escapeHtmlText(t("Share any page with a link")));
      expect(html, `${locale}: no finale`).not.toContain("tl-finale");
      expect(html, `${locale}: footer`).toContain(escapeHtmlText(t("Privacy")));
    }
  });

  it("localizes the landing title and description across all 17 locales", async () => {
    for (const locale of LOCALES) {
      const t = createTranslator(messagesFor(locale));
      const meta = await generateMetadata({ params: Promise.resolve({ locale }) });
      expect(meta.title, `${locale}: metadata.title`).toBe(`NoteFable — ${t("AI chat, notes, slides and whiteboards")}`);
      expect(meta.description, `${locale}: metadata.description`).toBe(
        t("AI chat with notes, slides and whiteboards in one place: ask a question, keep the answer as a note in your Workspace, and find it all again later."),
      );
    }
  });
});
