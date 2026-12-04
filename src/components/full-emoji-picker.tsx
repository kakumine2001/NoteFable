"use client";

import EmojiPicker, { Categories, EmojiStyle, SuggestionMode, Theme } from "emoji-picker-react";
import emojiData from "emoji-picker-react/data/emojis-en";
import { Shuffle } from "lucide-react";
import { useMemo } from "react";
import { isEmojiIcon } from "@/lib/emoji-icon";
import { useI18n } from "@/components/i18n-provider";
import type { Locale } from "@/lib/i18n/locale";
import { msg } from "@/lib/i18n/translate";
import { useTheme } from "@/lib/theme";

// 選んだ言語の検索用データだけを追加で読み込む。別言語を初期バンドルに含めない。
// emoji-picker-react がデータを持たない言語（id / ar / tr）は UI 文言を翻訳したまま英語キーワードにフォールバックする。
// 先読み済みの言語データは同期オブジェクトとしてそのまま渡し、開いた瞬間の「Loading emoji…」待ちを無くす。
type EmojiDataset = typeof emojiData;
type EmojiDatasetLoader = () => Promise<{ default: EmojiDataset }>;

const loadedEmojiData = new Map<Locale, EmojiDataset>([["en", emojiData]]);
const pendingEmojiData = new Map<Locale, Promise<{ default: EmojiDataset }>>();

function cachedEmojiLoader(locale: Locale, load: EmojiDatasetLoader): EmojiDatasetLoader {
  return () => {
    const hit = loadedEmojiData.get(locale);
    if (hit) return Promise.resolve({ default: hit });
    let inflight = pendingEmojiData.get(locale);
    if (!inflight) {
      inflight = load()
        .then((mod) => {
          loadedEmojiData.set(locale, mod.default);
          pendingEmojiData.delete(locale);
          return mod;
        })
        .catch((error) => {
          pendingEmojiData.delete(locale);
          throw error;
        });
      pendingEmojiData.set(locale, inflight);
    }
    return inflight;
  };
}

const EMOJI_DATA: Partial<Record<Locale, EmojiDataset | EmojiDatasetLoader>> = {
  en: emojiData,
  zh: cachedEmojiLoader("zh", () => import("emoji-picker-react/data/emojis-zh")),
  "zh-Hant": cachedEmojiLoader("zh-Hant", () => import("emoji-picker-react/data/emojis-zh-hant")),
  ja: cachedEmojiLoader("ja", () => import("emoji-picker-react/data/emojis-ja")),
  ko: cachedEmojiLoader("ko", () => import("emoji-picker-react/data/emojis-ko")),
  es: cachedEmojiLoader("es", () => import("emoji-picker-react/data/emojis-es")),
  fr: cachedEmojiLoader("fr", () => import("emoji-picker-react/data/emojis-fr")),
  de: cachedEmojiLoader("de", () => import("emoji-picker-react/data/emojis-de")),
  "pt-BR": cachedEmojiLoader("pt-BR", () => import("emoji-picker-react/data/emojis-pt")),
  it: cachedEmojiLoader("it", () => import("emoji-picker-react/data/emojis-it")),
  vi: cachedEmojiLoader("vi", () => import("emoji-picker-react/data/emojis-vi")),
  th: cachedEmojiLoader("th", () => import("emoji-picker-react/data/emojis-th")),
  hi: cachedEmojiLoader("hi", () => import("emoji-picker-react/data/emojis-hi")),
  ru: cachedEmojiLoader("ru", () => import("emoji-picker-react/data/emojis-ru")),
};

export async function preloadEmojiLocaleData(locale: Locale): Promise<void> {
  if (loadedEmojiData.has(locale)) return;
  const entry = EMOJI_DATA[locale];
  if (typeof entry !== "function") return;
  try {
    await entry();
  } catch {
    // 先読み失敗時は次に開いたときに通常どおり読み込む。
  }
}

const EMOJI_CATEGORIES = [
  { category: Categories.SUGGESTED, name: msg("Recently used") },
  { category: Categories.SMILEYS_PEOPLE, name: msg("Smileys & people") },
  { category: Categories.ANIMALS_NATURE, name: msg("Animals & nature") },
  { category: Categories.FOOD_DRINK, name: msg("Food & drink") },
  { category: Categories.TRAVEL_PLACES, name: msg("Travel & places") },
  { category: Categories.ACTIVITIES, name: msg("Activities") },
  { category: Categories.OBJECTS, name: msg("Objects") },
  { category: Categories.SYMBOLS, name: msg("Symbols") },
  { category: Categories.FLAGS, name: msg("Flags") },
];

const randomEmojis = Object.values(emojiData.emojis).flat()
  .map((item) => String.fromCodePoint(...item.u.split("-").map((part) => parseInt(part, 16))))
  .filter(isEmojiIcon);

export default function FullEmojiPicker({ current, removeLabel, onChange, onClose }: {
  current: string | null;
  removeLabel: string;
  onChange: (icon: string | null) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const { resolved: resolvedTheme } = useTheme();
  // 毎回新しい設定を渡すと選択器が設定の変化とみなすので、言語（t）が変わるときだけ作り直す。
  const categories = useMemo(() => EMOJI_CATEGORIES.map((category) => ({ ...category, name: t(category.name) })), [t]);
  const labels = useMemo(() => ({
    searchPlaceholder: t("Search emoji…"),
    searchLabel: t("Search for an emoji"),
    searchClear: t("Clear search"),
    searchResultsNone: t("No emoji found"),
    searchResultsOne: t("1 emoji found. Use the up and down arrow keys to navigate."),
    searchResultsMany: t("{count} emoji found. Use the up and down arrow keys to navigate.", { count: "%n" }),
    categoryNavigation: t("Emoji categories"),
    reactions: t("Reactions"),
    expandReactions: t("Show all emoji"),
    loading: t("Loading emoji…"),
    loadingError: t("Could not load emoji."),
    retryLoading: t("Try again"),
    skinToneNeutral: t("Default skin tone"),
    skinToneLight: t("Light skin tone"),
    skinToneMediumLight: t("Medium-light skin tone"),
    skinToneMedium: t("Medium skin tone"),
    skinToneMediumDark: t("Medium-dark skin tone"),
    skinToneDark: t("Dark skin tone"),
  }), [t]);
  const resolvedEmojiData = useMemo(() => loadedEmojiData.get(locale) ?? EMOJI_DATA[locale] ?? emojiData, [locale]);
  return <div className="full-emoji-picker">
    <div className="notes-picker-bar">
      <span>{t("Emoji")}{current && <span className="emoji-picker-current" aria-label={t("Current emoji")}> {current}</span>}</span>
      <div className="flex gap-1">
        <button type="button" onClick={() => onChange(randomEmojis[Math.floor(Math.random() * randomEmojis.length)])}><Shuffle size={13} />{t("Random")}</button>
        <button type="button" onClick={() => { onChange(null); onClose(); }}>{removeLabel}</button>
      </div>
    </div>
    <EmojiPicker width="100%" height="var(--emoji-picker-height)" theme={resolvedTheme === "dark" ? Theme.DARK : Theme.LIGHT}
      emojiStyle={EmojiStyle.NATIVE} suggestedEmojisMode={SuggestionMode.RECENT}
      previewConfig={{ showPreview: false }} emojiData={resolvedEmojiData}
      categories={categories}
      labels={labels}
      onEmojiClick={(item) => { onChange(item.emoji); onClose(); }} />
  </div>;
}
