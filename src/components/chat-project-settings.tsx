"use client";

import { LoaderCircle, Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import "@/components/chat-project-settings.css";
import type { ChatProject } from "@/components/chat-actions";
import { useBackToClose } from "@/lib/use-back-to-close";
import {
  getCachedProjectDetail,
  getCachedWorkspacePages,
  getDialogCacheEpoch,
  mergeProjectSettingsRefresh,
  setCachedProjectDetail,
  setCachedWorkspacePages,
} from "@/lib/dialog-cache";
import { projectSettingsAttention, projectSettingsChanges, projectSettingsDismissStep } from "@/lib/project-settings-form";
import { MAX_PROJECT_INSTRUCTIONS, MAX_PROJECT_NOTES, type ChatProjectDetail, type ChatProjectSummary } from "@/types/chat";
import { useT } from "@/components/i18n-provider";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";

type NoteRef = ChatProjectDetail["notes"][number];
// 一覧に出すノートの上限。多いときは絞り込みで探す。
const MAX_LISTED = 100;

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data: unknown = await response.json().catch(() => null);
  return data && typeof data === "object" ? data as Record<string, unknown> : {};
}
const errorOf = (data: Record<string, unknown>, fallback: string) => typeof data.error === "string" ? data.error : fallback;

// プロジェクトの共通指示と参照ノートを編集するダイアログ。参照ノートは手動で選んだものだけが使われる。
export function ChatProjectSettings({ project, onClose, onSaved }: {
  project: ChatProject; onClose: () => void; onSaved: (project: ChatProject) => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  const locked = useRef(false);
  const titleId = useId();
  const [attempt, setAttempt] = useState(0);
  const initialCachedDetail = getCachedProjectDetail(project.id);
  const initialCachedPages = getCachedWorkspacePages();
  const [loaded, setLoaded] = useState<{ initial: ChatProjectDetail; pages: NoteRef[] } | null>(() => (
    initialCachedDetail && initialCachedPages
      ? { initial: initialCachedDetail, pages: initialCachedPages }
      : null
  ));
  const [loadError, setLoadError] = useState("");
  const [instructions, setInstructions] = useState(() => initialCachedDetail?.instructions ?? "");
  const [selected, setSelected] = useState<NoteRef[]>(() => initialCachedDetail?.notes ?? []);
  const stateRef = useRef({ loaded, instructions, selected });
  useEffect(() => { stateRef.current = { loaded, instructions, selected }; }, [loaded, instructions, selected]);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 未保存のまま閉じようとした回数。0 より大きく変更が残っている間は、下の帯を「未保存の変更」の確認に替え、増えるたびに揺らす。
  const [attention, setAttention] = useState(0);
  const saveRef = useRef<HTMLButtonElement>(null);
  // 閉じたあと（保存の応答待ちの間に親が閉じた場合など）は、onClose も state の更新もしない。
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const changes = loaded ? projectSettingsChanges(loaded.initial, instructions, selected.map((note) => note.id)) : {};
  const dirty = Object.keys(changes).length > 0;
  // 変更を元に戻したら確認をやめる（描画中に合わせる。effect を待つと、次の 1 文字で確認が一瞬出てしまう）。
  const settledAttention = projectSettingsAttention(attention, dirty);
  if (settledAttention !== attention) setAttention(settledAttention);
  const confirming = settledAttention > 0;
  // Esc・戻る・外側のクリック・「キャンセル」。閉じなかったときは false を返す（useBackToClose は「戻る」の登録と履歴の目印を保つ）。
  const dismiss = () => {
    const step = projectSettingsDismissStep({ busy: locked.current, dirty });
    if (step === "close") { onClose(); return; }
    if (step === "confirm") setAttention((count) => count + 1);
    return false;
  };
  useBackToClose(true, dismiss);
  useEffect(() => { ref.current?.showModal(); }, []);
  // 「キャンセル」を押して確認に替わると、押したボタンが消えてフォーカスが外れる。そのときは確認の「保存」に置く。
  useEffect(() => {
    if (!attention) return;
    const active = document.activeElement;
    if (!active || !ref.current?.contains(active)) saveRef.current?.focus();
  }, [attention]);

  useEffect(() => {
    const controller = new AbortController();
    const epoch = getDialogCacheEpoch();
    const get = (url: string) => fetch(url, { signal: controller.signal, cache: "no-store" });
    let freshDetail: ChatProjectDetail | null = null;
    let freshPages: NoteRef[] | null = null;
    let detailError: Error | null = null;
    let pagesError: Error | null = null;

    const applyIfReady = () => {
      if (controller.signal.aborted) return;
      const detail = freshDetail ?? stateRef.current.loaded?.initial ?? getCachedProjectDetail(project.id);
      const pages = freshPages ?? stateRef.current.loaded?.pages ?? getCachedWorkspacePages();
      if (!detail || !pages) return;
      const merged = mergeProjectSettingsRefresh({
        prevInitial: stateRef.current.loaded?.initial ?? null,
        currentInstructions: stateRef.current.instructions,
        currentSelected: stateRef.current.selected,
        freshDetail: detail,
        freshPages: pages,
        pagesAreLive: freshPages !== null,
      });
      stateRef.current = { loaded: { initial: merged.initial, pages: merged.pages }, instructions: merged.instructions, selected: merged.selected };
      setLoaded({ initial: merged.initial, pages: merged.pages });
      setInstructions(merged.instructions);
      setSelected(merged.selected);
      setLoadError("");
    };

    const detailPromise = get(`/api/chat-projects/${project.id}`).then(async (detailResponse) => {
      const detailData = await readJson(detailResponse);
      if (controller.signal.aborted) return;
      if (!detailResponse.ok || !detailData.project) throw new Error(errorOf(detailData, msg("Could not load the project settings.")));
      freshDetail = detailData.project as ChatProjectDetail;
      setCachedProjectDetail(freshDetail, epoch);
      applyIfReady();
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) {
        detailError = reason instanceof Error && reason.message ? reason : new Error(msg("Could not load the project settings."));
      }
    });

    const pagesPromise = get("/api/pages").then(async (pagesResponse) => {
      const pagesData = await readJson(pagesResponse);
      if (controller.signal.aborted) return;
      if (!pagesResponse.ok || !Array.isArray(pagesData.pages)) throw new Error(errorOf(pagesData, msg("Could not load your pages.")));
      const raw = pagesData.pages as NoteRef[];
      setCachedWorkspacePages(raw, epoch);
      freshPages = raw.map(({ id, kind, title, icon, updatedAt }) => ({ id, kind, title, icon, updatedAt }));
      applyIfReady();
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) {
        pagesError = reason instanceof Error && reason.message ? reason : new Error(msg("Could not load your pages."));
      }
    });

    void Promise.all([detailPromise, pagesPromise]).then(() => {
      if (controller.signal.aborted) return;
      if (!stateRef.current.loaded) {
        const failure = detailError ?? pagesError;
        if (failure) setLoadError(failure.message);
      }
    });
    return () => controller.abort();
  }, [project.id, attempt]);

  const selectedIds = useMemo(() => new Set(selected.map((note) => note.id)), [selected]);
  const full = selected.length >= MAX_PROJECT_NOTES;
  const listed = useMemo(() => {
    const query = filter.trim().toLowerCase();
    const pages = loaded?.pages ?? [];
    return query ? pages.filter((page) => (page.title || t("Untitled")).toLowerCase().includes(query)) : pages;
  }, [loaded, filter, t]);

  function toggle(note: NoteRef) {
    setSelected((list) => list.some((item) => item.id === note.id) ? list.filter((item) => item.id !== note.id)
      : list.length >= MAX_PROJECT_NOTES ? list : [...list, note]);
  }

  async function save() {
    if (!loaded || locked.current) return;
    // 変えた項目だけ送る。参照ノートは全置き換えなので、触っていなければ送らない。
    const body = changes;
    if (!dirty) { onClose(); return; }
    const ids = selected.map((note) => note.id);
    const text = instructions.trim();
    const epoch = getDialogCacheEpoch();
    locked.current = true; setBusy(true); setError("");
    try {
      const response = await fetch(`/api/chat-projects/${project.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await readJson(response);
      if (!response.ok) throw new Error(errorOf(data, t("Could not save the project settings. Please try again.")));
      const saved = data.project as ChatProjectSummary | undefined;
      const nextSummary = saved && typeof saved.id === "string" ? saved : { ...project, noteCount: ids.length, hasInstructions: !!text };
      setCachedProjectDetail({
        ...loaded.initial,
        name: nextSummary.name,
        instructions: text || null,
        notes: selected,
      }, epoch);
      // 保存はできたので、画面が閉じていても一覧には反映する。
      onSaved(nextSummary);
      if (mounted.current) onClose();
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error && reason.message ? reason.message : msg("Could not save the project settings. Please try again."));
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return <dialog ref={ref} aria-labelledby={titleId} className="notes-dialog chat-project-settings"
    onCancel={(event) => { event.preventDefault(); dismiss(); }}
    onClick={(event) => { if (event.target === event.currentTarget) { const r = event.currentTarget.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dismiss(); } }}>
    <form className="project-settings-shell" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="project-settings-header">
        <h2 id={titleId}>{t("Project settings")}</h2>
        <p className="project-settings-subtitle">{project.name}</p>
      </div>
      <div className="project-settings-body">
        {!loaded && !loadError && <p className="project-settings-empty" role="status"><LoaderCircle size={14} className="mr-1 inline animate-spin" aria-hidden="true" />{t("Loading…")}</p>}
        {loadError && <>
          <p role="alert" className="project-settings-error">{localizeSystemText(loadError, t)}</p>
          <button type="button" className="notion-button mt-2" onClick={() => { setLoadError(""); setAttempt((count) => count + 1); }}>{t("Try again")}</button>
        </>}
        {loaded && <>
          <section className="project-settings-section">
            <label htmlFor={`${titleId}-instructions`} className="project-settings-label">
              {t("Instructions")}
              <span className="project-settings-count" aria-live="polite">{instructions.length}/{MAX_PROJECT_INSTRUCTIONS}</span>
            </label>
            <textarea id={`${titleId}-instructions`} autoFocus className="project-settings-textarea" value={instructions} disabled={busy}
              maxLength={MAX_PROJECT_INSTRUCTIONS}
              placeholder={t("Example: Help me write Japanese business emails. Keep a polite tone and answer with a short draft first.")}
              onChange={(event) => setInstructions(event.target.value)} />
          </section>
          <section className="project-settings-section" aria-labelledby={`${titleId}-notes`}>
            <h3 id={`${titleId}-notes`} className="project-settings-label">
              {t("Reference pages")}
              <span className={`project-settings-count${full ? " is-full" : ""}`} aria-live="polite">{selected.length}/{MAX_PROJECT_NOTES}</span>
            </h3>
            {selected.length > 0 && <ul className="project-settings-chips" aria-label={t("Selected pages")}>
              {selected.map((note) => <li key={note.id} className="project-settings-chip">
                <PageKindIcon kind={note.kind} size={13} aria-hidden="true" className="flex-none" />
                <span className="project-settings-chip-title">{note.title || t("Untitled")}</span>
                <button type="button" disabled={busy} aria-label={t("Remove {title}", { title: note.title || t("Untitled") })} onClick={() => toggle(note)}><X size={12} aria-hidden="true" /></button>
              </li>)}
            </ul>}
            <label className="project-settings-search">
              <Search size={14} aria-hidden="true" />
              <input type="search" value={filter} placeholder={t("Filter your pages")} aria-label={t("Filter your pages")} onChange={(event) => setFilter(event.target.value)}
                // Enter は絞り込みの確定だけで、フォームの保存にはしない。
                onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} />
            </label>
            {listed.length > 0 && <ul className="project-settings-list" aria-label={t("Your pages")}>
              {listed.slice(0, MAX_LISTED).map((page) => {
                const checked = selectedIds.has(page.id);
                const blocked = !checked && full;
                return <li key={page.id}>
                  <label className={`project-settings-option${checked ? " is-selected" : ""}${blocked ? " is-disabled" : ""}`}>
                    <input type="checkbox" checked={checked} disabled={busy || blocked} onChange={() => toggle(page)} />
                    <span className="project-settings-note-icon" aria-hidden="true"><NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={14} />} /></span>
                    <span className="project-settings-note-title">{page.title || t("Untitled")}</span>
                  </label>
                </li>;
              })}
            </ul>}
            {!listed.length && <p className="project-settings-empty">{loaded.pages.length ? t("No matching pages.") : t("You don’t have any pages yet.")}</p>}
            {listed.length > MAX_LISTED && <p className="project-settings-empty">{t("Showing the first {count} pages. Type in the filter to find others.", { count: MAX_LISTED })}</p>}
            {full && <p className="project-settings-empty">{t("You can choose up to {count} pages. Remove one to pick another.", { count: MAX_PROJECT_NOTES })}</p>}
          </section>
        </>}
        {error && <p role="alert" className="project-settings-error">{localizeSystemText(error, t)}</p>}
      </div>
      {/* 未保存のまま閉じようとしたら、下の帯を確認に替える（黙って捨てない）。閉じようとするたびに揺らして知らせる（key でアニメーションをやり直す）。 */}
      {confirming ? <div key={attention} className="project-settings-footer project-settings-unsaved" role="group" aria-label={t("Unsaved changes")}>
        <span className="project-settings-unsaved-text" role="alert">{t("Unsaved changes")}</span>
        <button type="button" disabled={busy} className="notion-button" onClick={onClose}>{t("Discard")}</button>
        <button ref={saveRef} type="submit" disabled={busy} className="notion-button notion-button-primary">{busy ? t("Saving…") : t("Save")}</button>
      </div> : <div className="project-settings-footer">
        <button type="button" disabled={busy} className="notion-button" onClick={dismiss}>{t("Cancel")}</button>
        <button type="submit" disabled={busy || !loaded} className="notion-button notion-button-primary">{busy ? t("Saving…") : t("Save")}</button>
      </div>}
    </form>
  </dialog>;
}
