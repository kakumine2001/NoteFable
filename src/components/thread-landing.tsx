"use client";

import {
  ArrowRight,
  ArrowUp,
  AtSign,
  BookOpen,
  Check,
  Columns2,
  FilePenLine,
  FileText,
  Folder,
  Globe,
  Highlighter,
  Image as ImageIcon,
  Languages,
  Layers,
  Link2,
  MessageSquareText,
  MousePointer2,
  Paperclip,
  PenTool,
  Play,
  Plus,
  Presentation,
  RotateCcw,
  Search,
  Shapes,
  ShieldCheck,
  Sigma,
  SlidersHorizontal,
  Smartphone,
  Square,
  StickyNote,
  Type,
} from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { CharacterGraphic } from "@/components/character-avatar";
import { useI18n } from "@/components/i18n-provider";
import { LanguageMenu } from "@/components/language-menu";
import { useModels } from "@/components/models-provider";
import { saveLocaleIfSignedIn } from "@/lib/account-store";
import {
  CHARACTER_DEFINITIONS,
  DEFAULT_CHARACTER_ID,
  type CharacterId,
  type CharacterState,
} from "@/lib/characters";
import { LANDING_HERO, landingTitle } from "@/lib/i18n/landing-meta";
import { LOCALES, type Locale, type LocalePreference } from "@/lib/i18n/locale";
import { INTRO_HREF, landingPath } from "@/lib/i18n/routing";
import {
  PRO_PRICE_JPY,
  PRO_TRIAL_DAYS,
  STORAGE_LIMITS,
  USAGE_DAILY_LIMITS,
  USAGE_LIMITS,
  formatStorageSize,
} from "@/lib/usage-plans";
import { afterSheetHistory } from "@/lib/use-back-to-close";

type ShowcaseMode = "split" | "notes" | "whiteboard" | "slides";
type CompanionPose = Extract<CharacterState, "idle" | "thinking" | "responding" | "completed">;

const SHOWCASE_ORDER: readonly ShowcaseMode[] = ["split", "notes", "whiteboard", "slides"];
const COMPANION_POSES: readonly CompanionPose[] = ["idle", "thinking", "responding", "completed"];

// Same prompt cycling across English, Chinese, and Japanese inside the live chat preview.
const QUESTIONS = [
  "Why is the sunset red if the sky is blue?",
  "为什么天空是蓝的，晚霞却是红的？",
  "空は青いのに、夕焼けはなぜ赤い？",
  "Turn this note into an editable mind map.",
];

function TypedQuestion() {
  const [text, setText] = useState(QUESTIONS[0]);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let index = 0;
    let chars = Array.from(QUESTIONS[0]);
    let shown = chars.length;
    let erasing = true;
    let timer = window.setTimeout(step, 2600);

    function step() {
      let delay: number;
      if (erasing) {
        shown = Math.max(0, shown - 2);
        delay = 16;
        if (shown === 0) {
          index = (index + 1) % QUESTIONS.length;
          chars = Array.from(QUESTIONS[index]);
          erasing = false;
          delay = 360;
        }
      } else {
        shown += 1;
        delay = chars[shown - 1].charCodeAt(0) > 0x2e7f ? 82 : 34;
        if (shown === chars.length) {
          erasing = true;
          delay = 2600;
        }
      }
      setText(chars.slice(0, shown).join(""));
      timer = window.setTimeout(step, delay);
    }

    return () => window.clearTimeout(timer);
  }, []);

  return (
    <>
      {text}
      <i className="tl-caret" aria-hidden="true" />
    </>
  );
}

function searchExcerpt(text: string, term: string) {
  return text.split("{term}").flatMap((part, index) =>
    index ? [<mark key={index}>{term}</mark>, part] : [part],
  );
}

// 紹介ページの言語メニューで選んだとき: 言語ごとの URL（/ja など）で見ているなら、アドレスもその言語の URL にする
// （共有・再読み込みで選んだ言語が出るように。/ のままなら Cookie で選ばれる）。
// Save to the account when signed in; report failures before changing the URL.
async function onLandingLocale(preference: LocalePreference, locale: Locale, isCurrent: () => boolean) {
  const error = await saveLocaleIfSignedIn(preference);
  if (error || !isCurrent()) return error;
  const path = window.location.pathname;
  if (path !== "/" && LOCALES.some((option) => path === landingPath(option))) {
    // メニューは閉じるときに、戻るキー用に積んだ履歴を戻す。戻り終えてから元の履歴の URL を書き換える。
    afterSheetHistory(() => {
      if (!isCurrent()) return;
      const url = new URL(window.location.href);
      url.pathname = preference === "auto" ? "/" : landingPath(locale);
      if (preference === "auto") url.searchParams.set("intro", "");
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    });
  }
  return "";
}

function HeroShowcase({
  mode,
  onChangeMode,
  defaultModelLabel,
}: {
  mode: ShowcaseMode;
  onChangeMode: (next: ShowcaseMode) => void;
  defaultModelLabel: string;
}) {
  const { t, dir } = useI18n();
  const baseId = useId();
  const tabRefs = useRef<Partial<Record<ShowcaseMode, HTMLButtonElement | null>>>({});

  const tabs: ReadonlyArray<{ id: ShowcaseMode; label: string; kindClass: string; icon: typeof Columns2 }> = [
    { id: "split", label: t("Split view"), kindClass: "is-split", icon: Columns2 },
    { id: "notes", label: t("Notes"), kindClass: "is-note", icon: FileText },
    { id: "whiteboard", label: t("Whiteboard"), kindClass: "is-whiteboard", icon: Shapes },
    { id: "slides", label: t("Slides"), kindClass: "is-slides", icon: Presentation },
  ];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: ShowcaseMode) => {
    const idx = SHOWCASE_ORDER.indexOf(current);
    const stepForward = dir === "rtl" ? "ArrowLeft" : "ArrowRight";
    const stepBackward = dir === "rtl" ? "ArrowRight" : "ArrowLeft";
    let nextIdx: number | null = null;
    if (event.key === stepForward) nextIdx = (idx + 1) % SHOWCASE_ORDER.length;
    else if (event.key === stepBackward) nextIdx = (idx - 1 + SHOWCASE_ORDER.length) % SHOWCASE_ORDER.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = SHOWCASE_ORDER.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    const nextMode = SHOWCASE_ORDER[nextIdx];
    onChangeMode(nextMode);
    tabRefs.current[nextMode]?.focus();
  };

  const activeTitle =
    mode === "whiteboard"
      ? t("Optical scattering map")
      : mode === "slides"
        ? t("Sunset presentation")
        : t("Why sunsets are red");

  return (
    <div className="nf-stage" data-mode={mode}>
      <div className="nf-stage-tabs" role="tablist" aria-label={t("Product preview")}>
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = mode === tab.id;
          return (
            <button
              key={tab.id}
              ref={(node) => { tabRefs.current[tab.id] = node; }}
              id={`${baseId}-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={`${baseId}-panel`}
              tabIndex={active ? 0 : -1}
              className={`nf-stage-tab ${tab.kindClass}${active ? " is-active" : ""}`}
              onClick={() => onChangeMode(tab.id)}
              onKeyDown={(event) => handleTabKeyDown(event, tab.id)}
            >
              <Icon size={15} aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      <div className="nf-window" role="region" aria-label={t("Live canvas preview")}>
        <div className="nf-window-bar">
          <div className="nf-window-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </div>
          <div className="nf-window-crumb">
            <span>{t("Physics 101")}</span>
            <span className="nf-crumb-sep" aria-hidden="true">/</span>
            <strong>{activeTitle}</strong>
          </div>
          <div className="nf-window-bar-end">
            <span className="nf-status-pill">
              <i aria-hidden="true" />
              {t("Saved")}
            </span>
          </div>
        </div>

        <div className="nf-window-body">
          <aside className="nf-mini-sidebar" aria-hidden="true">
            <div className="nf-mini-segment">
              <span className={mode === "split" ? "is-active" : undefined}>{t("Chat")}</span>
              <span className={mode !== "split" ? "is-active" : undefined}>{t("Workspace")}</span>
            </div>

            <div className="nf-mini-group-label">{t("Projects")}</div>
            <div className="nf-mini-project-title">
              <Folder size={13} />
              <span>{t("Physics 101")}</span>
            </div>

            <div className="nf-mini-tree">
              <button
                type="button"
                tabIndex={-1}
                className={`nf-mini-item${mode === "split" ? " is-active" : ""}`}
                onClick={() => onChangeMode("split")}
              >
                <MessageSquareText size={13} />
                <span>{t("Sunset colours")}</span>
              </button>
              <button
                type="button"
                tabIndex={-1}
                className={`nf-mini-item is-note${mode === "notes" ? " is-active" : ""}`}
                onClick={() => onChangeMode("notes")}
              >
                <FileText size={13} />
                <span>{t("Why sunsets are red")}</span>
              </button>
              <button
                type="button"
                tabIndex={-1}
                className={`nf-mini-item is-whiteboard${mode === "whiteboard" ? " is-active" : ""}`}
                onClick={() => onChangeMode("whiteboard")}
              >
                <Shapes size={13} />
                <span>{t("Optical scattering map")}</span>
              </button>
              <button
                type="button"
                tabIndex={-1}
                className={`nf-mini-item is-slides${mode === "slides" ? " is-active" : ""}`}
                onClick={() => onChangeMode("slides")}
              >
                <Presentation size={13} />
                <span>{t("Sunset presentation")}</span>
              </button>
            </div>
          </aside>

          <div
            id={`${baseId}-panel`}
            role="tabpanel"
            aria-labelledby={`${baseId}-tab-${mode}`}
            className="nf-window-stage"
          >
            {mode === "split" && (
              <div className="nf-demo-split">
                <div className="nf-demo-chat-pane">
                  <div className="nf-demo-chat-feed">
                    <div className="nf-demo-user-row">
                      <span className="nf-demo-attach" dir="ltr">
                        <Paperclip size={12} aria-hidden="true" />
                        optics-ch3.pdf
                      </span>
                      <p className="nf-demo-bubble">{t("Why is the sunset red if the sky is blue?")}</p>
                    </div>

                    <div className="nf-demo-ai-row">
                      <div className="nf-demo-ai-head">
                        <CharacterGraphic characterId={DEFAULT_CHARACTER_ID} size={18} />
                        <span className="nf-demo-source-pill">
                          <Globe size={11} aria-hidden="true" />
                          {t("Searched the web · 3 sources")}
                        </span>
                      </div>
                      <p className="nf-demo-ai-text">
                        {t("Both come from {term}. Air scatters short blue wavelengths the most, so at noon blue reaches you from every direction. At sunset the light crosses far more air, the blue is scattered away, and red is what is left.", { term: t("Rayleigh scattering") })}
                      </p>

                      <div className="nf-demo-proposal">
                        <span className="nf-card-meta">
                          <FilePenLine size={12} aria-hidden="true" />
                          {t("Proposed edit to “{title}”", { title: t("Why sunsets are red") })}
                        </span>
                        <div className="nf-demo-proposal-diff">
                          <span className="nf-proposal-op">{t("{op} · start of note", { op: t("Insert") })}</span>
                          <p>{t("In short: at sunset the light crosses more air, the blue is scattered away, and red is left.")}</p>
                        </div>
                        <div className="nf-demo-proposal-btns">
                          <span className="nf-btn-apply">
                            <Check size={12} aria-hidden="true" />
                            {t("Apply")}
                          </span>
                          <span className="nf-btn-ghost">{t("Discard")}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <Link
                    href="/app"
                    prefetch={false}
                    className="nf-demo-composer"
                    aria-label={t("Open NoteFable and ask a question")}
                  >
                    <span className="nf-demo-composer-text" aria-hidden="true">
                      <TypedQuestion />
                    </span>
                    <span className="nf-demo-composer-bar" aria-hidden="true">
                      <span className="nf-mini-plus"><Plus size={14} /></span>
                      {defaultModelLabel && <span className="nf-demo-model-tag">{defaultModelLabel}</span>}
                      <span className="nf-mini-send"><ArrowUp size={14} /></span>
                    </span>
                  </Link>
                </div>

                <div className="nf-split-handle" aria-hidden="true">
                  <span />
                </div>

                <div className="nf-demo-note-pane">
                  <div className="nf-demo-note-top">
                    <span className="nf-demo-note-emoji" aria-hidden="true">🌅</span>
                    <strong>{t("Why sunsets are red")}</strong>
                  </div>
                  <div className="nf-demo-selection-wrap">
                    <span className="nf-ask-pill">
                      <CharacterGraphic characterId={DEFAULT_CHARACTER_ID} size={13} />
                      {t("Ask NoteFable")}
                    </span>
                    <p className="nf-demo-selected-line">
                      {t("Scattering ∝ 1/λ⁴, so blue scatters 5–6× more than red")}
                    </p>
                  </div>
                  <div className="nf-demo-math-box" dir="ltr">
                    <span>I ∝ 1 / λ⁴</span>
                  </div>
                  <ul className="nf-demo-bullets">
                    <li>{t("Noon: short path, blue from everywhere")}</li>
                    <li>{t("Sunset: long path, blue removed, red remains")}</li>
                  </ul>
                </div>
              </div>
            )}

            {mode === "notes" && (
              <div className="nf-demo-note-full">
                <div className="nf-demo-note-cover" aria-hidden="true" />
                <div className="nf-demo-note-layout">
                  <div className="nf-demo-note-doc">
                    <div className="nf-demo-note-header">
                      <span className="nf-demo-note-emoji is-lg" aria-hidden="true">🌅</span>
                      <h3>{t("Why sunsets are red")}</h3>
                    </div>

                    <div className="nf-demo-callout">
                      <span aria-hidden="true">💡</span>
                      <p>{t("In short: at sunset the light crosses more air, the blue is scattered away, and red is left.")}</p>
                    </div>

                    <div className="nf-demo-doc-row">
                      <div className="nf-demo-math-box is-wide" dir="ltr">
                        <span>I(λ) ∝ 1 / λ⁴</span>
                      </div>
                      <span className="nf-mention-chip">
                        <Shapes size={12} aria-hidden="true" />
                        <span>@{t("Optical scattering map")}</span>
                      </span>
                    </div>

                    <div className="nf-demo-embed-wb">
                      <div className="nf-demo-embed-head">
                        <span className="nf-kind-pill is-whiteboard">
                          <Shapes size={11} aria-hidden="true" />
                          {t("Live whiteboard")}
                        </span>
                        <span className="nf-card-meta">{t("Optical scattering map")}</span>
                      </div>
                      <div className="nf-embed-flow">
                        <span>{t("Sunlight")}</span>
                        <ArrowRight size={13} className="rtl-mirror" aria-hidden="true" />
                        <span>{t("Air scatters blue")}</span>
                        <ArrowRight size={13} className="rtl-mirror" aria-hidden="true" />
                        <span className="is-accent">{t("Red remains")}</span>
                      </div>
                    </div>
                  </div>

                  <div className="nf-demo-toc" aria-hidden="true">
                    <span className="is-active" />
                    <span />
                    <span className="is-short" />
                    <span />
                  </div>
                </div>
              </div>
            )}

            {mode === "whiteboard" && (
              <div className="nf-demo-wb">
                <div className="nf-wb-canvas">
                  <div className="nf-wb-mindmap">
                    <div className="nf-mm-root">{t("Rayleigh scattering")}</div>
                    <svg className="nf-mm-lines" viewBox="0 0 80 156" fill="none" aria-hidden="true">
                      <path d="M0 78 C 36 78, 42 22, 80 22" stroke="var(--kind-note)" strokeWidth="2" />
                      <path d="M0 78 C 36 78, 42 78, 80 78" stroke="var(--kind-whiteboard)" strokeWidth="2" />
                      <path d="M0 78 C 36 78, 42 134, 80 134" stroke="var(--kind-slides)" strokeWidth="2" />
                    </svg>
                    <div className="nf-mm-children">
                      <span className="nf-mm-node is-blue">{t("Wavelength 1/λ⁴")}</span>
                      <span className="nf-mm-node is-purple">
                        {t("Noon sky")}
                        <b className="nf-mm-count" dir="ltr">+3</b>
                      </span>
                      <span className="nf-mm-node is-amber">{t("Sunset glow")}</span>
                    </div>
                  </div>

                  <div className="nf-wb-side-cluster">
                    <div className="nf-wb-pdf-frame">
                      <div className="nf-wb-frame-bar">
                        <span dir="ltr">optics-ch3.pdf · p.12</span>
                        <span className="nf-wb-frame-tag">{t("Annotated PDF")}</span>
                      </div>
                      <div className="nf-wb-pdf-lines" aria-hidden="true">
                        <span />
                        <span className="is-highlighted" />
                        <span className="is-short" />
                      </div>
                    </div>

                    <div className="nf-wb-bottom-cards">
                      <div className="nf-wb-formula-card" dir="ltr">
                        <Sigma size={12} aria-hidden="true" />
                        <span>I ∝ 1 / λ⁴</span>
                      </div>
                      <div className="nf-wb-sticky">
                        <StickyNote size={12} aria-hidden="true" />
                        <span>{t("Turn this into 5 slides")}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="nf-wb-dock-row">
                  <div className="nf-wb-dock" aria-hidden="true">
                    <span className="is-active"><MousePointer2 size={14} /></span>
                    <span><PenTool size={14} /></span>
                    <span><Highlighter size={14} /></span>
                    <span><Square size={14} /></span>
                    <span><StickyNote size={14} /></span>
                    <span><Type size={14} /></span>
                    <span><Sigma size={14} /></span>
                    <span><ImageIcon size={14} /></span>
                  </div>
                  <div className="nf-wb-ai-badges">
                    <span>{t("Draw as diagram")}</span>
                    <span>{t("Turn into image")}</span>
                  </div>
                </div>
              </div>
            )}

            {mode === "slides" && (
              <div className="nf-demo-slides">
                <div className="nf-slides-toolbar">
                  <div className="nf-slides-view-pills">
                    <span className="is-active">{t("Slide view")}</span>
                    <span>{t("Grid view")}</span>
                  </div>
                  <div className="nf-slides-actions">
                    <span>{t("Theme")}</span>
                    <span className="is-present">
                      <Play size={11} aria-hidden="true" />
                      {t("Present")}
                    </span>
                    <span>{t("Export PDF / PPTX")}</span>
                  </div>
                </div>

                <div className="nf-slides-main">
                  <div className="nf-slides-rail" aria-hidden="true">
                    <span className="nf-slides-section">{t("Section 1 · Optics")}</span>
                    <div className="nf-slide-thumb is-active">
                      <b dir="ltr">1</b>
                      <div className="nf-thumb-mini is-dark">
                        <span className="nf-thumb-title" />
                        <span className="nf-thumb-bar" />
                      </div>
                    </div>
                    <div className="nf-slide-thumb">
                      <b dir="ltr">2</b>
                      <div className="nf-thumb-mini">
                        <span className="nf-thumb-title" />
                        <span className="nf-thumb-cols"><i /><i /></span>
                      </div>
                    </div>
                    <div className="nf-slide-thumb">
                      <b dir="ltr">3</b>
                      <div className="nf-thumb-mini">
                        <span className="nf-thumb-title" />
                        <span className="nf-thumb-bar is-short" />
                      </div>
                    </div>
                  </div>

                  <div className="nf-slides-canvas-wrap">
                    <div className="nf-slide-stage">
                      <div className="nf-slide-stage-copy">
                        <span className="nf-slide-kicker">{t("Rayleigh scattering")}</span>
                        <h4>{t("Why sunsets are red")}</h4>
                        <ul>
                          <li>{t("Noon: short path, blue from everywhere")}</li>
                          <li>{t("Sunset: long path, blue removed, red remains")}</li>
                        </ul>
                      </div>
                      <div className="nf-slide-stage-visual">
                        <span className="nf-slide-wb-tag">
                          <Shapes size={10} aria-hidden="true" />
                          {t("Whiteboard")}
                        </span>
                        <svg viewBox="0 0 180 112" fill="none" className="nf-optics-svg" aria-hidden="true">
                          <circle cx="28" cy="56" r="14" fill="#fbbf24" />
                          <path d="M56 16 C 98 32, 98 80, 56 96" stroke="rgba(147, 197, 253, 0.35)" strokeWidth="14" strokeLinecap="round" />
                          <path d="M44 56 L 154 56" stroke="#f97316" strokeWidth="2.5" strokeDasharray="4 3" />
                          <path d="M84 56 L 106 30" stroke="#60a5fa" strokeWidth="2" strokeLinecap="round" />
                          <path d="M96 56 L 116 82" stroke="#60a5fa" strokeWidth="2" strokeLinecap="round" />
                          <circle cx="158" cy="56" r="5" fill="#fb7185" />
                        </svg>
                      </div>
                    </div>

                    <div className="nf-slides-notes-bar">
                      <strong>{t("Speaker notes")}</strong>
                      <span>{t("Mention why blue light scatters 5–6× more strongly than red.")}</span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ThreadLanding() {
  const { t, tag } = useI18n();
  useEffect(() => { document.title = landingTitle(); }, [t]);

  const { options: modelOptions, defaultModel } = useModels();
  const defaultModelLabel = modelOptions.find((model) => model.id === defaultModel)?.label ?? modelOptions[0]?.label ?? "";

  const [showcaseMode, setShowcaseMode] = useState<ShowcaseMode>("split");
  const [selectedCharacter, setSelectedCharacter] = useState<CharacterId>(DEFAULT_CHARACTER_ID);
  const [companionPose, setCompanionPose] = useState<CompanionPose>("idle");

  const activeCharacter = CHARACTER_DEFINITIONS.find((c) => c.id === selectedCharacter) ?? CHARACTER_DEFINITIONS[0];

  const fmtNum = (value: number) => new Intl.NumberFormat(tag).format(value);
  const guestStorage = formatStorageSize(STORAGE_LIMITS.guest, tag);
  const memberStorage = formatStorageSize(STORAGE_LIMITS.member, tag);
  const proStorage = formatStorageSize(STORAGE_LIMITS.pro, tag);

  const formatImageQuota = (monthly: number, daily: number | undefined) =>
    daily !== undefined
      ? t("{image} images/month (up to {daily}/day)", { image: fmtNum(monthly), daily: fmtNum(daily) })
      : t("{image} images/month", { image: fmtNum(monthly) });

  const guestImageQuota = formatImageQuota(USAGE_LIMITS.guest.image, USAGE_DAILY_LIMITS.guest.image);
  const memberImageQuota = formatImageQuota(USAGE_LIMITS.member.image, USAGE_DAILY_LIMITS.member.image);
  const proDailyImage = USAGE_DAILY_LIMITS.pro.image;
  const proImageLine =
    proDailyImage !== undefined
      ? t("{image} AI images/month (up to {daily}/day)", { image: fmtNum(USAGE_LIMITS.pro.image), daily: fmtNum(proDailyImage) })
      : t("{image} AI images/month", { image: fmtNum(USAGE_LIMITS.pro.image) });

  const poseLabels: Record<CompanionPose, string> = {
    idle: t("Idle"),
    thinking: t("Thinking"),
    responding: t("Responding"),
    completed: t("Done"),
  };

  const connectedItems = [
    {
      icon: Layers,
      title: t("Embed whiteboards anywhere"),
      body: t("Drop a live whiteboard into a note, or insert a whiteboard frame into slides with one-click refresh."),
    },
    {
      icon: AtSign,
      title: t("Pages that know each other"),
      body: t("Mention any page with @, follow backlinks, and place live page cards right on your whiteboards."),
    },
    {
      icon: Play,
      title: t("Present any note in one click"),
      body: t("Turn an ordinary note into full-screen slides on the spot, then save it as a slide deck whenever you want."),
    },
    {
      icon: Link2,
      title: t("Publish when you want to share"),
      body: t("Share a clean read-only link for any note, whiteboard or slide deck, with optional expiration."),
    },
  ];

  const trustItems = [
    {
      icon: ShieldCheck,
      title: t("Private & ad-free"),
      body: t("Your chats and unpublished pages stay private to you, backed by edit history and 30-day Trash."),
    },
    {
      icon: Languages,
      title: t("17 languages & dark mode"),
      body: t("Built for 17 interface languages including right-to-left Arabic, with system, light and dark themes."),
    },
    {
      icon: Smartphone,
      title: t("Works across devices"),
      body: t("Start right away in your browser, or sign in to keep your chats and Workspace in sync wherever you work."),
    },
  ];

  return (
    <div className="tl-page">
      <a className="tl-skip" href="#tl-main">{t("Skip to content")}</a>

      <header className="nf-nav-shell">
        <div className="tl-nav tl-wrap">
          <Link className="tl-brand" href={INTRO_HREF} aria-label={t("NoteFable home")}>
            <CharacterGraphic characterId={DEFAULT_CHARACTER_ID} size={26} />
            <span>NoteFable</span>
          </Link>

          <nav className="nf-nav-links" aria-label={t("Main navigation")}>
            <a href="#workspace">{t("Workspace")}</a>
            <a href="#ai">{t("AI")}</a>
            <a href="#pricing">{t("Pricing")}</a>
          </nav>

          <Link className="tl-nav-cta" href="/app" prefetch={false}>
            {t("Open NoteFable")}{" "}
            <ArrowRight size={15} aria-hidden="true" />
          </Link>
        </div>
      </header>

      <main id="tl-main">
        {/* Hero + Interactive 4-Surface Studio Showcase */}
        <section
          className="tl-hero"
          aria-labelledby="tl-title"
          onPointerMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            event.currentTarget.style.setProperty("--mx", `${event.clientX - rect.left}px`);
            event.currentTarget.style.setProperty("--my", `${event.clientY - rect.top}px`);
          }}
        >
          <div className="tl-hero-glow" aria-hidden="true" />
          <div className="tl-wrap nf-hero-inner">
            <p className="tl-kicker" lang="en" dir="ltr">{LANDING_HERO.eyebrow}</p>
            <h1 id="tl-title" lang="en" dir="ltr">
              <span className="tl-rise">{LANDING_HERO.headlineLead}</span>{" "}
              <span className="tl-rise"><span className="tl-mark">{LANDING_HERO.headlineMark}</span></span>
              <br />
              <span className="tl-rise">{LANDING_HERO.headlineTail}</span>
            </h1>
            <p className="tl-lede" lang="en" dir="ltr">{LANDING_HERO.lede}</p>

            <div className="nf-hero-actions">
              <Link className="nf-hero-cta" href="/app" prefetch={false}>
                {t("Open NoteFable")}{" "}
                <ArrowRight size={17} aria-hidden="true" />
              </Link>
              <p className="tl-hero-note">{t("No account needed · Free to start · Sync across devices")}</p>
            </div>

            <ul className="nf-hero-models" aria-label={t("Available models")}>
              {modelOptions.map((model) => (
                <li key={model.id} data-current={model.id === defaultModel || undefined}>
                  {model.label}
                </li>
              ))}
            </ul>

            <HeroShowcase
              mode={showcaseMode}
              onChangeMode={setShowcaseMode}
              defaultModelLabel={defaultModelLabel}
            />
          </div>
        </section>

        {/* Workspace Deep-Dive: Whiteboards, Notes, Slides & Connections */}
        <section id="workspace" className="nf-section tl-wrap" aria-labelledby="nf-workspace-title">
          <div className="nf-section-head">
            <span className="nf-eyebrow">{t("Workspace")}</span>
            <h2 id="nf-workspace-title">{t("Write, map and present without switching apps.")}</h2>
            <p>{t("Notes, whiteboards and slides live side by side in your Workspace — linked, embeddable and always in sync.")}</p>
          </div>

          <article className="nf-ws-featured">
            <div className="nf-ws-featured-copy">
              <span className="nf-kind-pill is-whiteboard">
                <Shapes size={13} aria-hidden="true" />
                {t("Whiteboards")}
              </span>
              <h3>{t("Infinite whiteboards for visual thinking")}</h3>
              <p>
                {t("Sketch freely with pressure-sensitive pen and highlighter, build auto-layout mind maps and study templates, mark up PDFs page by page, or let AI draw any answer or note as an editable diagram — and turn rough sketches into polished images.")}
              </p>
              <ul className="nf-cap-chips">
                <li>{t("Mind map")}</li>
                <li>{t("Cornell notes")}</li>
                <li>{t("Timeline")}</li>
                <li>{t("Venn diagram")}</li>
                <li>{t("Comparison table")}</li>
                <li>{t("Import PDF")}</li>
                <li>{t("Draw as diagram")}</li>
                <li>{t("Turn sketch into image")}</li>
                <li>{t("Export PNG / SVG / PDF")}</li>
              </ul>
            </div>

            <div className="nf-ws-featured-visual" aria-hidden="true">
              <div className="nf-sketch-compare">
                <div className="nf-sketch-panel">
                  <span className="nf-sketch-label">{t("Rough sketch")}</span>
                  <svg viewBox="0 0 180 124" fill="none" className="nf-sketch-svg">
                    <path d="M16 96 C 48 64, 72 68, 96 86 C 122 64, 146 66, 168 96" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeDasharray="3 2" />
                    <circle cx="94" cy="46" r="15" stroke="currentColor" strokeWidth="2.2" strokeDasharray="4 2" />
                    <path d="M94 20 L 94 12 M 120 46 L 130 46 M 68 46 L 58 46 M 112 28 L 119 21 M 76 28 L 69 21" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                    <path d="M24 106 L 156 106" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.55" />
                  </svg>
                </div>

                <div className="nf-sketch-arrow">
                  <ArrowRight size={18} className="rtl-mirror" />
                </div>

                <div className="nf-sketch-panel is-rendered">
                  <span className="nf-sketch-label is-accent">{t("Polished AI visual")}</span>
                  <svg viewBox="0 0 180 124" fill="none" className="nf-rendered-svg">
                    <defs>
                      <linearGradient id="nf-sunset-sky" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#1e3a8a" />
                        <stop offset="52%" stopColor="#f97316" />
                        <stop offset="100%" stopColor="#fde047" />
                      </linearGradient>
                    </defs>
                    <rect width="180" height="124" rx="10" fill="url(#nf-sunset-sky)" />
                    <circle cx="92" cy="64" r="18" fill="#fef08a" opacity="0.95" />
                    <path d="M0 94 C 34 68, 66 74, 96 88 C 124 72, 150 70, 180 90 L 180 124 L 0 124 Z" fill="#1e1b4b" />
                    <path d="M0 104 C 44 92, 92 98, 134 106 C 156 102, 168 100, 180 104 L 180 124 L 0 124 Z" fill="#0f172a" />
                    <rect x="66" y="109" width="52" height="3" rx="1.5" fill="#fb923c" opacity="0.7" />
                    <rect x="76" y="115" width="32" height="2.5" rx="1.25" fill="#fde047" opacity="0.55" />
                  </svg>
                </div>
              </div>
              <div className="nf-sketch-footer">
                <span><PenTool size={12} /> {t("Turn into image")}</span>
                <span><Shapes size={12} /> {t("Draw as diagram")}</span>
                <span><FrameIcon /> {t("Frame")}</span>
              </div>
            </div>
          </article>

          <div className="nf-ws-pair">
            <article className="nf-ws-card">
              <span className="nf-kind-pill is-note">
                <FileText size={13} aria-hidden="true" />
                {t("Notes")}
              </span>
              <h3>{t("Notes built for real thinking")}</h3>
              <p>
                {t("A clean block editor with headings, toggles, callouts, tables, syntax-highlighted code, math equations, multi-column layouts, @ mentions, backlinks, live whiteboard embeds and Markdown import/export.")}
              </p>
              <div className="nf-ws-mini-ui nf-mini-note-ui" aria-hidden="true">
                <div className="nf-mini-cols">
                  <div className="nf-mini-block">
                    <span className="nf-mini-kicker">{t("Equation")}</span>
                    <code dir="ltr">I ∝ 1 / λ⁴</code>
                  </div>
                  <div className="nf-mini-block">
                    <span className="nf-mini-kicker">{t("Backlinks")}</span>
                    <span>@{t("Optical scattering map")}</span>
                  </div>
                </div>
                <div className="nf-mini-pills">
                  <span>{t("Table of contents")}</span>
                  <span>{t("Embed whiteboard")}</span>
                  <span>{t("Import Markdown")}</span>
                  <span>{t("Export Markdown")}</span>
                  <span>{t("Present")}</span>
                </div>
              </div>
            </article>

            <article className="nf-ws-card">
              <span className="nf-kind-pill is-slides">
                <Presentation size={13} aria-hidden="true" />
                {t("Slides")}
              </span>
              <h3>{t("Slides from a topic, note or chat")}</h3>
              <p>
                {t("Start from a prompt, up to 5 notes or a conversation, refine the outline first, and build a full deck with optional AI illustrations, 8 layouts, 8 themes, PowerPoint import, presenter view and PDF or PPTX export.")}
              </p>
              <div className="nf-ws-mini-ui nf-mini-slides-ui" aria-hidden="true">
                <ol className="nf-slides-steps">
                  <li>{t("1. Outline")}</li>
                  <li><ArrowRight size={12} className="rtl-mirror" /></li>
                  <li className="is-accent">{t("2. Styled deck")}</li>
                  <li><ArrowRight size={12} className="rtl-mirror" /></li>
                  <li>{t("3. Present or export")}</li>
                </ol>
                <div className="nf-mini-pills">
                  <span>{t("Generate slides")}</span>
                  <span>{t("Restyle deck")}</span>
                  <span>{t("Import PowerPoint")}</span>
                  <span>{t("Presenter view")}</span>
                  <span>{t("Export PowerPoint (PPTX)")}</span>
                </div>
              </div>
            </article>
          </div>

          <div className="nf-connect-grid">
            {connectedItems.map((item) => {
              const Icon = item.icon;
              return (
                <div className="nf-connect-item" key={item.title}>
                  <span className="nf-connect-icon" aria-hidden="true">
                    <Icon size={17} />
                  </span>
                  <h3>{item.title}</h3>
                  <p>{item.body}</p>
                </div>
              );
            })}
          </div>
        </section>

        {/* AI Partners & Workflow Bento Grid */}
        <section id="ai" className="nf-section tl-wrap" aria-labelledby="nf-ai-title">
          <div className="nf-section-head">
            <span className="nf-eyebrow">{t("AI")}</span>
            <h2 id="nf-ai-title">{t("AI that works across every page — on your terms.")}</h2>
            <p>{t("Switch models freely, ask about anything you select, and review every edit before it lands.")}</p>
          </div>

          <div className="nf-bento">
            <article className="nf-bento-card nf-span-7">
              <div className="nf-bento-copy">
                <h3>{t("AI edits notes, whiteboards and slides")}</h3>
                <p>
                  {t("Ask in chat or inside any page. AI reads your content and proposes structured edits or new pages with visual previews. Approve once, enable Auto-apply, or undo in a single click.")}
                </p>
              </div>
              <div className="nf-proposal-showcase">
                <div className="nf-proposal-top">
                  <span className="nf-card-meta">
                    <FilePenLine size={13} aria-hidden="true" />
                    {t("Proposed edit to “{title}”", { title: t("Why sunsets are red") })}
                  </span>
                  <span className="nf-auto-toggle">
                    <i aria-hidden="true" />
                    {t("Auto-apply")}
                  </span>
                </div>
                <div className="nf-before-after">
                  <div className="nf-diff-col">
                    <span>{t("Before")}</span>
                    <p>{t("Noon: short path, blue from everywhere")}</p>
                  </div>
                  <div className="nf-diff-col is-after">
                    <span>{t("After")}</span>
                    <p>{t("In short: at sunset the light crosses more air, the blue is scattered away, and red is left.")}</p>
                  </div>
                </div>
                <div className="nf-demo-proposal-btns">
                  <span className="nf-btn-apply">
                    <Check size={12} aria-hidden="true" />
                    {t("Apply")}
                  </span>
                  <span className="nf-btn-ghost">{t("Discard")}</span>
                  <span className="nf-btn-ghost nf-btn-undo">
                    <RotateCcw size={12} aria-hidden="true" />
                    {t("Undo")}
                  </span>
                </div>
              </div>
            </article>

            <article className="nf-bento-card nf-span-5">
              <div className="nf-bento-copy">
                <h3>{t("Multiple models, adjustable depth")}</h3>
                <p>
                  {t("Pick the model and reasoning effort that fit the task, search the web with live sources, attach PDFs or photos, and generate or edit images right in chat or your Workspace.")}
                </p>
              </div>
              <div className="nf-models-showcase">
                <ul className="tl-models" aria-label={t("Available models")}>
                  {modelOptions.map((model) => (
                    <li key={model.id} data-current={model.id === defaultModel || undefined}>
                      {model.label}
                    </li>
                  ))}
                </ul>
                <div className="nf-effort-bar" aria-hidden="true">
                  <div className="nf-effort-head">
                    <span><SlidersHorizontal size={12} /> {t("Reasoning effort")}</span>
                    <strong>{t("High")}</strong>
                  </div>
                  <div className="nf-effort-track">
                    <span className="nf-effort-fill" />
                    <span className="nf-effort-thumb" />
                  </div>
                  <div className="nf-effort-ticks">
                    <span>{t("Low")}</span>
                    <span>{t("Medium")}</span>
                    <span>{t("High")}</span>
                    <span>{t("Max")}</span>
                  </div>
                </div>
                <div className="nf-mini-pills">
                  <span><Globe size={12} aria-hidden="true" /> {t("Web search")}</span>
                  <span><ImageIcon size={12} aria-hidden="true" /> {t("Create an image")}</span>
                </div>
              </div>
            </article>

            <article className="nf-bento-card nf-span-6">
              <div className="nf-bento-copy">
                <h3>{t("Give related chats one home.")}</h3>
                <p>{t("Group chats into a project, give it standing instructions, and attach the pages it should always have in mind.")}</p>
              </div>
              <div className="tl-card tl-card-project nf-embedded-card">
                <h4><Folder size={15} aria-hidden="true" />{" "}{t("Physics 101")}</h4>
                <dl>
                  <dt>{t("Instructions")}</dt>
                  <dd className="tl-project-quote">{t("Explain with everyday examples. Quiz me at the end.")}</dd>
                  <dt>{t("Reference pages")}</dt>
                  <dd>
                    <span><BookOpen size={12} aria-hidden="true" />{" "}{t("Why sunsets are red")}</span>
                    <span><Shapes size={12} aria-hidden="true" />{" "}{t("Optical scattering map")}</span>
                    <span><Presentation size={12} aria-hidden="true" />{" "}{t("Sunset presentation")}</span>
                  </dd>
                </dl>
              </div>
            </article>

            <article className="nf-bento-card nf-span-6">
              <div className="nf-bento-copy">
                <h3>{t("Find it by keyword or meaning")}</h3>
                <p>
                  {t("Search chats, notes, whiteboards, slides and attached PDFs at once. Full-width letters, kana and case all match — and semantic search finds pages even when you phrase things differently.")}
                </p>
              </div>
              <div className="tl-card tl-card-search nf-embedded-card">
                <div className="tl-search-box">
                  <Search size={14} aria-hidden="true" />
                  <span dir="ltr">ｒａｙｌｅｉｇｈ</span>
                  <kbd dir="ltr">{t("Ctrl K")}</kbd>
                </div>
                <ul>
                  <li>
                    <BookOpen size={14} aria-hidden="true" />
                    <div>
                      <strong>{t("Why sunsets are red")}</strong>
                      <p>{searchExcerpt(t("{term} scattering · Scattering ∝ 1/λ⁴…"), "Rayleigh")}</p>
                    </div>
                  </li>
                  <li>
                    <Shapes size={14} aria-hidden="true" />
                    <div>
                      <strong className="nf-search-title-row">
                        <span>{t("Optical scattering map")}</span>
                        <span className="nf-semantic-badge">{t("Semantic match")}</span>
                      </strong>
                      <p>{t("Sunset: long path, blue removed, red remains")}</p>
                    </div>
                  </li>
                  <li>
                    <FileText size={14} aria-hidden="true" />
                    <div>
                      <strong dir="ltr">optics-ch3.pdf</strong>
                      <p>{searchExcerpt(t("3.2 {term} SCATTERING AND THE COLOUR OF…"), "RAYLEIGH")}</p>
                    </div>
                  </li>
                </ul>
              </div>
            </article>

            {/* Full-width interactive 7 AI Companions showcase */}
            <article className="nf-bento-card nf-span-12 nf-companions-card">
              <div className="nf-companions-copy">
                <span className="nf-eyebrow">{t("Choose a character")}</span>
                <h3>{t("Pick an AI companion — or upload your own")}</h3>
                <p>
                  {t("Seven animated characters that react as you type, think and finish — synced across your devices, or replaced with your own icon.")}
                </p>
                <div className="nf-pose-pills" role="group" aria-label={t("Preview character reaction")}>
                  {COMPANION_POSES.map((pose) => (
                    <button
                      key={pose}
                      type="button"
                      className={companionPose === pose ? "is-active" : undefined}
                      aria-pressed={companionPose === pose}
                      onClick={() => setCompanionPose(pose)}
                    >
                      {poseLabels[pose]}
                    </button>
                  ))}
                </div>
              </div>

              <div className="nf-companions-stage">
                <div className="nf-companion-spotlight">
                  <CharacterGraphic
                    characterId={selectedCharacter}
                    size={88}
                    state={companionPose}
                    hero
                    animated
                  />
                  <div className="nf-companion-caption">
                    <strong>{activeCharacter.name}</strong>
                    <span>{poseLabels[companionPose]}</span>
                  </div>
                </div>

                <div className="nf-companion-roster" role="group" aria-label={t("Choose a character")}>
                  {CHARACTER_DEFINITIONS.map((character) => {
                    const active = character.id === selectedCharacter;
                    return (
                      <button
                        key={character.id}
                        type="button"
                        className={`nf-companion-btn${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        onClick={() => setSelectedCharacter(character.id)}
                      >
                        <CharacterGraphic characterId={character.id} size={34} />
                        <span>{character.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </article>
          </div>
        </section>

        {/* Pricing & Platforms */}
        <section id="pricing" className="nf-section tl-wrap" aria-labelledby="nf-pricing-title">
          <div className="nf-section-head">
            <span className="nf-eyebrow">{t("Pricing")}</span>
            <h2 id="nf-pricing-title">{t("Start free, upgrade only when you need more.")}</h2>
            <p>{t("Try NoteFable right away without an account. Private by default, and no ads — ever.")}</p>
          </div>

          <div className="nf-pricing-grid" role="region" aria-label={t("Plan comparison")}>
            <article className="nf-plan-card">
              <div className="nf-plan-head">
                <h3>{t("Free")}</h3>
                <span className="nf-plan-badge">{t("No account needed")}</span>
              </div>
              <p className="nf-plan-price">{t("Free forever")}</p>
              <p className="nf-plan-desc">
                {t("Explore without an account, or sign in free with Google or an email code to sync across devices.")}
              </p>
              <ul className="nf-plan-list">
                <li>
                  <Check size={15} aria-hidden="true" />
                  <span>{t("Unlimited notes, whiteboards and slide decks")}</span>
                </li>
                <li>
                  <Check size={15} aria-hidden="true" />
                  <span>
                    {t("Guest: {chat} messages/day · {images} · {storage} storage", {
                      chat: fmtNum(USAGE_LIMITS.guest.chat),
                      images: guestImageQuota,
                      storage: guestStorage,
                    })}
                  </span>
                </li>
                <li>
                  <Check size={15} aria-hidden="true" />
                  <span>
                    {t("Signed in: {chat} messages/day · {images} · {storage} storage", {
                      chat: fmtNum(USAGE_LIMITS.member.chat),
                      images: memberImageQuota,
                      storage: memberStorage,
                    })}
                  </span>
                </li>
                <li>
                  <Check size={15} aria-hidden="true" />
                  <span>{t("Edit history, 30-day Trash & Markdown / PDF / PPTX export")}</span>
                </li>
              </ul>
              <Link className="nf-plan-cta" href="/app" prefetch={false}>
                {t("Open NoteFable")}{" "}
                <ArrowRight size={15} aria-hidden="true" />
              </Link>
            </article>

            <article className="nf-plan-card is-pro">
              <div className="nf-plan-head">
                <h3>NoteFable {t("Pro")}</h3>
                <span className="nf-plan-badge is-pro">{t("First {days} days free (new subscribers)", { days: PRO_TRIAL_DAYS })}</span>
              </div>
              <p className="nf-plan-price">{t("¥{price} / month", { price: fmtNum(PRO_PRICE_JPY) })}</p>
              <p className="nf-plan-desc">
                {t("Higher limits for daily deep work, visual creation and large files. Cancel anytime.")}
              </p>
              <ul className="nf-plan-list">
                <li>
                  <Check size={15} aria-hidden="true" />
                  <span>{t("{chat} messages/month across all models", { chat: fmtNum(USAGE_LIMITS.pro.chat) })}</span>
                </li>
                <li>
                  <Check size={15} aria-hidden="true" />
                  <span>{proImageLine}</span>
                </li>
                <li>
                  <Check size={15} aria-hidden="true" />
                  <span>{t("{storage} file storage for attachments, covers and media", { storage: proStorage })}</span>
                </li>
                <li>
                  <Check size={15} aria-hidden="true" />
                  <span>{t("First {days} days free on your first subscription (payment method required; cancel before it ends with no charge)", { days: PRO_TRIAL_DAYS })}</span>
                </li>
              </ul>
              <Link className="nf-plan-cta is-primary" href="/app" prefetch={false}>
                {t("Open NoteFable")}{" "}
                <ArrowRight size={15} aria-hidden="true" />
              </Link>
            </article>
          </div>

          <div className="nf-trust-grid" role="region" aria-label={t("Platform highlights")}>
            {trustItems.map((item) => {
              const Icon = item.icon;
              return (
                <div className="nf-trust-item" key={item.title}>
                  <span className="nf-trust-icon" aria-hidden="true">
                    <Icon size={17} />
                  </span>
                  <h3>{item.title}</h3>
                  <p>{item.body}</p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Finale CTA Banner */}
        <section className="tl-wrap nf-finale-wrap" aria-labelledby="tl-finale-title">
          <div className="tl-finale">
            <div className="nf-finale-mascot" aria-hidden="true">
              <CharacterGraphic characterId={DEFAULT_CHARACTER_ID} size={56} hero animated />
            </div>
            <h2 id="tl-finale-title">{t("What is the question you keep coming back to?")}</h2>
            <Link className="tl-finale-cta" href="/app" prefetch={false}>
              {t("Open NoteFable")}{" "}
              <ArrowRight size={17} aria-hidden="true" />
            </Link>
          </div>
        </section>
      </main>

      <footer className="tl-footer tl-wrap">
        <span className="tl-brand">
          <CharacterGraphic characterId={DEFAULT_CHARACTER_ID} size={20} />
          <span>NoteFable</span>
        </span>
        <div className="tl-footer-end">
          <LanguageMenu className="tl-language" onChoose={onLandingLocale} />
          <nav aria-label={t("Legal")}>
            <Link href="/privacy">{t("Privacy")}</Link>
            <Link href="/terms">{t("Terms")}</Link>
            <Link href="/legal-notice">{t("Commercial disclosure")}</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}

function FrameIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4.5 1.5v13M11.5 1.5v13M1.5 4.5h13M1.5 11.5h13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}
