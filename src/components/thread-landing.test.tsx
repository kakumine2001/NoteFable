import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { generateMetadata } from "@/app/[locale]/page";
import { I18nProvider } from "@/components/i18n-provider";
import { ModelsProvider } from "@/components/models-provider";
import { ThreadLanding } from "@/components/thread-landing";
import { CHARACTER_DEFINITIONS } from "@/lib/characters";
import { LANDING_HERO } from "@/lib/i18n/landing-meta";
import { LOCALES, LOCALE_TAGS, type Locale } from "@/lib/i18n/locale";
import { messagesFor } from "@/lib/i18n/messages";
import { createTranslator } from "@/lib/i18n/translate";
import { publicModels } from "@/lib/model-registry";
import { PRO_PRICE_JPY, PRO_TRIAL_DAYS, STORAGE_LIMITS, USAGE_LIMITS, formatStorageSize } from "@/lib/usage-plans";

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
  it("pins the three hero lines to English across all 17 locales while localizing every other section", () => {
    for (const locale of LOCALES) {
      const html = renderLanding(locale);
      const dict = messagesFor(locale);
      const t = createTranslator(dict);
      const tag = LOCALE_TAGS[locale];
      const fmtNum = (n: number) => new Intl.NumberFormat(tag).format(n);

      expect(html, `${locale}: eyebrow`).toContain(
        `<p class="tl-kicker" lang="en" dir="ltr">${escapeHtmlText(LANDING_HERO.eyebrow)}</p>`,
      );
      expect(html, `${locale}: headline + highlight`).toContain(
        `<h1 id="tl-title" lang="en" dir="ltr"><span class="tl-rise">${escapeHtmlText(LANDING_HERO.headlineLead)}</span> <span class="tl-rise"><span class="tl-mark">${escapeHtmlText(LANDING_HERO.headlineMark)}</span></span><br/><span class="tl-rise">${escapeHtmlText(LANDING_HERO.headlineTail)}</span></h1>`,
      );
      expect(html, `${locale}: lede`).toContain(
        `<p class="tl-lede" lang="en" dir="ltr">${escapeHtmlText(LANDING_HERO.lede)}</p>`,
      );

      // Interactive hero tabs, Workspace deep-dive, AI Bento, Pricing, Finale and Footer localize properly.
      expect(html, `${locale}: nav CTA`).toContain(escapeHtmlText(t("Open NoteFable")));
      expect(html, `${locale}: hero note`).toContain(escapeHtmlText(t("No account needed · Free to start · Sync across devices")));
      expect(html, `${locale}: split tab`).toContain(escapeHtmlText(t("Split view")));
      expect(html, `${locale}: whiteboard tab`).toContain(escapeHtmlText(t("Whiteboard")));
      expect(html, `${locale}: slides tab`).toContain(escapeHtmlText(t("Slides")));
      expect(html, `${locale}: workspace section`).toContain(escapeHtmlText(t("Write, map and present without switching apps.")));
      expect(html, `${locale}: whiteboard feature`).toContain(escapeHtmlText(t("Infinite whiteboards for visual thinking")));
      expect(html, `${locale}: AI bento`).toContain(escapeHtmlText(t("AI edits notes, whiteboards and slides")));
      expect(html, `${locale}: semantic search`).toContain(escapeHtmlText(t("Find it by keyword or meaning")));
      expect(html, `${locale}: pricing headline`).toContain(escapeHtmlText(t("Start free, upgrade only when you need more.")));
      expect(html, `${locale}: pro price`).toContain(escapeHtmlText(t("¥{price} / month", { price: fmtNum(PRO_PRICE_JPY) })));
      expect(html, `${locale}: pro trial badge`).toContain(
        escapeHtmlText(t("First {days} days free (new subscribers)", { days: PRO_TRIAL_DAYS })),
      );
      expect(html, `${locale}: pro messages`).toContain(
        escapeHtmlText(t("{chat} messages/month across all models", { chat: fmtNum(USAGE_LIMITS.pro.chat) })),
      );
      expect(html, `${locale}: pro storage`).toContain(
        escapeHtmlText(t("{storage} file storage for attachments, covers and media", { storage: formatStorageSize(STORAGE_LIMITS.pro, tag) })),
      );
      expect(html, `${locale}: finale`).toContain(escapeHtmlText(t("What is the question you keep coming back to?")));
      expect(html, `${locale}: footer`).toContain(escapeHtmlText(t("Privacy")));
    }
  });

  it("renders all 7 AI characters, dynamic server models, and accessible showcase tabs", () => {
    const html = renderLanding("en");

    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tabpanel"');
    for (const model of publicModels().models) {
      expect(html, `model ${model.id}`).toContain(escapeHtmlText(model.label));
    }
    for (const character of CHARACTER_DEFINITIONS) {
      expect(html, `character ${character.id}`).toContain(`data-character="${character.id}"`);
      expect(html, `character name ${character.name}`).toContain(escapeHtmlText(character.name));
    }
  });

  it("pins landing metadata <title> to English across all 17 locales while keeping meta description localized", async () => {
    for (const locale of LOCALES) {
      const t = createTranslator(messagesFor(locale));
      const meta = await generateMetadata({ params: Promise.resolve({ locale }) });
      expect(meta.title, `${locale}: metadata.title`).toBe("NoteFable — Ask it. Keep it. Find it again.");
      expect(meta.description, `${locale}: metadata.description`).toBe(
        t("A personal AI studio for thinking: chat with multiple models, write structured notes, sketch on infinite whiteboards, and build slide decks in one Workspace."),
      );
    }
  });
});
