"use client";

import * as Picker from "emoji-picker-react/primitives";
import {
  Categories,
  EmojiStyle,
  SuggestionMode,
  Theme,
  type CategoryButtonRenderProps,
  type SkinToneButtonRenderProps,
} from "emoji-picker-react/primitives";
import emojiData from "emoji-picker-react/data/emojis-en";
import {
  Clock,
  Flag,
  Hash,
  Leaf,
  Lightbulb,
  Plane,
  Search,
  Shuffle,
  Smile,
  Trophy,
  Utensils,
  X,
} from "lucide-react";
import { useCallback, useMemo } from "react";
import { emojiAssetUrlFromUnified, skinToneHandAssetUrl } from "@/lib/emoji-assets";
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

const CATEGORY_ICONS = {
  [Categories.SUGGESTED]: <Clock size={16} strokeWidth={1.8} aria-hidden="true" />,
  [Categories.SMILEYS_PEOPLE]: <Smile size={16} strokeWidth={1.8} aria-hidden="true" />,
  [Categories.ANIMALS_NATURE]: <Leaf size={16} strokeWidth={1.8} aria-hidden="true" />,
  [Categories.FOOD_DRINK]: <Utensils size={16} strokeWidth={1.8} aria-hidden="true" />,
  [Categories.TRAVEL_PLACES]: <Plane size={16} strokeWidth={1.8} aria-hidden="true" />,
  [Categories.ACTIVITIES]: <Trophy size={16} strokeWidth={1.8} aria-hidden="true" />,
  [Categories.OBJECTS]: <Lightbulb size={16} strokeWidth={1.8} aria-hidden="true" />,
  [Categories.SYMBOLS]: <Hash size={16} strokeWidth={1.8} aria-hidden="true" />,
  [Categories.FLAGS]: <Flag size={16} strokeWidth={1.8} aria-hidden="true" />,
};

const randomEmojis = Object.values(emojiData.emojis).flat()
  .map((item) => String.fromCodePoint(...item.u.split("-").map((part) => parseInt(part, 16))))
  .filter(isEmojiIcon);

function getLocalEmojiUrl(unified: string): string {
  return emojiAssetUrlFromUnified(unified);
}

function PickerCategoryButton({ category, className, ...props }: CategoryButtonRenderProps) {
  return (
    <button
      {...props}
      title={category.name}
      className={className ? `${className} nf-emoji-cat-btn` : "nf-emoji-cat-btn"}
    />
  );
}

function PickerSkinToneButton({ tone, className, children, ...props }: SkinToneButtonRenderProps) {
  void children;
  return (
    <button
      {...props}
      className={className ? `${className} nf-emoji-tone-btn` : "nf-emoji-tone-btn"}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- ローカル配信の Twemoji SVG を直接使う */}
      <img
        src={skinToneHandAssetUrl(tone.skinTone)}
        alt=""
        draggable={false}
        className="nf-emoji-tone-img"
      />
    </button>
  );
}

const PICKER_COMPONENTS = {
  CategoryButton: PickerCategoryButton,
  SkinToneButton: PickerSkinToneButton,
};

function isCoarsePointerDevice(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
}

function EmojiToolbar({
  clearLabel,
  randomLabel,
  onRandom,
}: {
  clearLabel: string;
  randomLabel: string;
  onRandom: () => void;
}) {
  const { search } = Picker.useSearchState();
  const { clear } = Picker.useSearchActions();

  return (
    <div className="nf-emoji-toolbar">
      <div className="nf-emoji-search-box">
        <Search size={14} strokeWidth={1.9} className="nf-emoji-search-icon" aria-hidden="true" />
        <Picker.SearchInput className="nf-emoji-search-input" />
        {search.length > 0 && (
          <button
            type="button"
            className="nf-emoji-search-clear"
            aria-label={clearLabel}
            onClick={clear}
          >
            <X size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
      </div>
      <button
        type="button"
        className="nf-emoji-tool-btn"
        aria-label={randomLabel}
        title={randomLabel}
        onClick={onRandom}
      >
        <Shuffle size={15} strokeWidth={1.9} aria-hidden="true" />
      </button>
      <Picker.SkinTone className="nf-emoji-skin-tone" />
    </div>
  );
}

export default function FullEmojiPicker({
  removeLabel,
  hideRemove = false,
  onChange,
  onClose,
}: {
  current: string | null;
  removeLabel: string;
  hideRemove?: boolean;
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
  const autoFocusSearch = useMemo(() => !isCoarsePointerDevice(), []);
  const pickRandom = useCallback(() => {
    onChange(randomEmojis[Math.floor(Math.random() * randomEmojis.length)]);
  }, [onChange]);

  return (
    <div className="nf-emoji-picker-body">
      {!hideRemove && (
        <div className="nf-emoji-standalone-bar">
          <button
            type="button"
            className="nf-emoji-remove-btn"
            onClick={() => { onChange(null); onClose(); }}
          >
            {removeLabel}
          </button>
        </div>
      )}
      <Picker.Root
        className="nf-emoji-root"
        colorScheme={resolvedTheme === "dark" ? Theme.DARK : Theme.LIGHT}
        emojiStyle={EmojiStyle.TWITTER}
        getEmojiUrl={getLocalEmojiUrl}
        suggestedEmojisMode={SuggestionMode.RECENT}
        emojiData={resolvedEmojiData}
        categories={categories}
        categoryIcons={CATEGORY_ICONS}
        components={PICKER_COMPONENTS}
        labels={labels}
        lazyLoadEmojis
        autoFocusSearch={autoFocusSearch}
        onEmojiClick={(item) => { onChange(item.emoji); onClose(); }}
      >
        <EmojiToolbar
          clearLabel={labels.searchClear}
          randomLabel={t("Random")}
          onRandom={pickRandom}
        />
        <Picker.Viewport className="nf-emoji-viewport">
          <Picker.List />
          <Picker.Empty className="nf-emoji-empty" />
          <Picker.Loading className="nf-emoji-loading" />
          <Picker.LoadError className="nf-emoji-error" />
        </Picker.Viewport>
        <Picker.CategoryNav className="nf-emoji-category-nav" />
      </Picker.Root>
    </div>
  );
}
