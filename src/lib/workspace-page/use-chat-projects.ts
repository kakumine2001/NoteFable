import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ChatProject } from "@/components/chat-actions";
import type { ProjectEditorPayload } from "@/components/project-editor-dialog";
import { dispatchProjectsChanged, invalidateCachedProjectDetail, PROJECTS_CHANGED_EVENT, type ProjectsChangedDetail } from "@/lib/dialog-cache";
import { msg } from "@/lib/i18n/translate";
import type { ReorderRequest } from "@/lib/list-order";
import { cacheToken, PROJECTS_CACHE_KEY, writeCached, type CacheToken } from "@/lib/persistent-cache";
import { ChatProjectSync, sortProjects } from "@/lib/session-organization-sync";
import { runTransition } from "@/lib/view-transition";
import { identityFetch } from "@/lib/web-identity";
import { markWorkspacePageListMutated } from "@/lib/workspace-page-list";
import { readJsonObject } from "@/lib/workspace-page/helpers";
import type { ChatIdentity } from "@/lib/workspace-page/chat-identity";
import type { ChatProjectSummary } from "@/types/chat";

export function useChatProjects({
  identity,
  onProjectDeleted,
}: {
  identity: ChatIdentity;
  onProjectDeleted: (id: string) => void;
}) {
  const projectSync = useRef(new ChatProjectSync());
  const [chatProjects, setChatProjects] = useState<ChatProjectSummary[]>([]);
  const chatProjectsRef = useRef<ChatProjectSummary[]>([]);
  useEffect(() => { chatProjectsRef.current = chatProjects; }, [chatProjects]);
  const [chatProjectsLoaded, setChatProjectsLoaded] = useState(false);
  const chatProjectsLoadedRef = useRef(false);
  // 端末に残したプロジェクト一覧を出している（サーバーから読むまで）。表示だけに使い、処理の判断は chatProjectsLoaded で行う。
  const [chatProjectsHydrated, setChatProjectsHydrated] = useState(false);
  const chatProjectsCacheTokenRef = useRef<CacheToken | null>(null);
  const knownChatProjectIds = useMemo(
    () => (chatProjectsLoaded ? new Set(chatProjects.map((project) => project.id)) : null),
    [chatProjectsLoaded, chatProjects],
  );
  const knownChatProjectIdsRef = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => { knownChatProjectIdsRef.current = knownChatProjectIds; }, [knownChatProjectIds]);
  const [chatProjectsLoading, setChatProjectsLoading] = useState(true);
  const chatProjectsInflightRef = useRef<Promise<ChatProjectSummary[] | null> | null>(null);
  const reorderProjectBusy = useRef(false);
  const [chatProjectError, setChatProjectError] = useState("");

  function resetChatProjects() {
    projectSync.current = new ChatProjectSync();
    chatProjectsRef.current = [];
    chatProjectsLoadedRef.current = false;
    knownChatProjectIdsRef.current = null;
    chatProjectsCacheTokenRef.current = null;
    chatProjectsInflightRef.current = null;
    reorderProjectBusy.current = false;
    setChatProjects([]);
    setChatProjectsLoaded(false);
    setChatProjectsHydrated(false);
    setChatProjectsLoading(true);
    setChatProjectError("");
  }

  const loadChatProjects = useCallback((options?: { background?: boolean; signal?: AbortSignal; initial?: boolean }): Promise<ChatProjectSummary[] | null> => {
    if (!identity.isCurrent()) return Promise.resolve(null);
    const background = Boolean(options?.background);
    const ticket = projectSync.current.beginRefresh();
    if (!background && !options?.initial) {
      setChatProjectError("");
      setChatProjectsLoading(true);
    }
    const token = cacheToken();
    const request = identityFetch("/api/chat-projects", { signal: options?.signal ?? identity.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!identity.isCurrent() || options?.signal?.aborted) return null;
        if (!Array.isArray(data.projects)) throw new Error();
        const reconciled = projectSync.current.applyRefresh(data.projects, ticket) as ChatProjectSummary[] | null;
        if (!reconciled) return null;
        chatProjectsCacheTokenRef.current = token;
        chatProjectsRef.current = reconciled;
        chatProjectsLoadedRef.current = true;
        setChatProjects(reconciled);
        setChatProjectsLoaded(true);
        setChatProjectsLoading(false);
        setChatProjectError("");
        return reconciled;
      })
      .catch(() => {
        if (!identity.isCurrent() || options?.signal?.aborted) return null;
        if (!projectSync.current.isLatestRefresh(ticket.seq)) return null;
        setChatProjectsLoading(false);
        if (!background || !chatProjectsLoadedRef.current) {
          setChatProjectError(msg("Could not load projects. Refresh to retry."));
        }
        return null;
      })
      .finally(() => {
        if (chatProjectsInflightRef.current === request) {
          chatProjectsInflightRef.current = null;
        }
      });
    chatProjectsInflightRef.current = request;
    return request;
  }, [identity]);
  async function ensureChatProjectsLoaded(): Promise<ChatProjectSummary[] | null> {
    if (!identity.isCurrent()) return null;
    if (chatProjectsLoadedRef.current) return chatProjectsRef.current;
    const inflight = chatProjectsInflightRef.current;
    if (inflight) {
      const result = await inflight;
      if (!identity.isCurrent()) return null;
      if (result) return result;
      if (chatProjectsLoadedRef.current) return chatProjectsRef.current;
      if (chatProjectsInflightRef.current && chatProjectsInflightRef.current !== inflight) {
        return ensureChatProjectsLoaded();
      }
      return null;
    }
    const fresh = await loadChatProjects();
    if (!identity.isCurrent()) return null;
    if (fresh) return fresh;
    if (chatProjectsLoadedRef.current) return chatProjectsRef.current;
    if (chatProjectsInflightRef.current) return ensureChatProjectsLoaded();
    return null;
  }
  // 一覧の件数だけを取り直す（ノートをゴミ箱へ入れた・戻した・移動したあと用）。最新リクエストのみ反映し、既に読み込み済みなら失敗しても今の表示は変えない。
  const refreshChatProjects = useCallback(() => {
    void loadChatProjects({ background: true });
  }, [loadChatProjects]);

  async function reorderProjects(move: ReorderRequest): Promise<boolean> {
    if (!identity.isCurrent()) return false;
    if (reorderProjectBusy.current) throw new Error(msg("Wait for the previous move to finish."));
    reorderProjectBusy.current = true;
    try {
      let response: Response;
      try {
        response = await fetch("/api/chat-projects/reorder", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(move),
        });
      } finally {
        if (identity.isCurrent()) markWorkspacePageListMutated();
      }
      const data = await readJsonObject(response);
      if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not move the item. Please try again."));
      if (!identity.isCurrent()) return false;
      const items = Array.isArray(data.items)
        ? (data.items as Array<{ id: string; position: number; pinned?: boolean }>)
        : [];
      projectSync.current.reordered(items);
      const byId = new Map(items.map((item) => [item.id, item]));
      runTransition(() => {
        if (!identity.isCurrent()) return;
        setChatProjects((list) =>
          sortProjects(
            list.map((project) => {
              const updated = byId.get(project.id);
              if (!updated) return project;
              return {
                ...project,
                position: updated.position,
                ...(updated.pinned !== undefined ? { pinned: updated.pinned } : {}),
              };
            }),
          ),
        );
      }, "list");
      return true;
    } finally {
      if (identity.isCurrent()) reorderProjectBusy.current = false;
    }
  }

  async function changeChatProject(
    method: "POST" | "PATCH" | "DELETE",
    name?: string,
    id?: string,
    extra?: Partial<ProjectEditorPayload>,
  ) {
    try {
      if (!identity.isCurrent()) return null;
      const bodyPayload: Record<string, unknown> = {};
      if (name !== undefined) bodyPayload.name = name;
      if (extra) {
        if (extra.name !== undefined) bodyPayload.name = extra.name;
        if (extra.description !== undefined) bodyPayload.description = extra.description;
        if (extra.icon !== undefined) bodyPayload.icon = extra.icon;
        if (extra.color !== undefined) bodyPayload.color = extra.color;
        if (extra.pinned !== undefined) bodyPayload.pinned = extra.pinned;
      }
      let response: Response;
      try {
        response = await fetch(id ? `/api/chat-projects/${id}` : "/api/chat-projects", {
          method,
          headers: { "Content-Type": "application/json" },
          ...(method === "DELETE" ? {} : { body: JSON.stringify(bodyPayload) }),
        });
      } finally {
        if (identity.isCurrent()) markWorkspacePageListMutated();
      }
      if (!response.ok) {
        const data = await readJsonObject(response);
        throw new Error(typeof data.error === "string" ? data.error : msg("Could not save the project. Please try again."));
      }
      const data = await response.json();
      if (!identity.isCurrent()) return null;
      if (method === "DELETE") {
        invalidateCachedProjectDetail(id!);
        projectSync.current.removed(id!);
        setChatProjects((list) => list.filter((project) => project.id !== id));
        onProjectDeleted(id!);
        dispatchProjectsChanged({ source: "chat", action: "deleted", projectId: id! });
        return true;
      }
      const saved = data.project as ChatProjectSummary;
      projectSync.current.saved(saved);
      setChatProjects((list) => sortProjects(method === "POST" ? [...list, saved] : list.map((project) => (project.id === id ? saved : project))));
      dispatchProjectsChanged({
        source: "chat",
        action: method === "POST" ? "created" : "updated",
        projectId: saved.id,
        name: saved.name,
        position: saved.position,
        pinnedChanged: method === "POST" ? Boolean(saved.pinned) : extra?.pinned !== undefined,
      });
      return saved;
    } catch (error) {
      throw error instanceof Error ? error : new Error(msg("Could not save the project. Please try again."));
    }
  }

  async function patchChatProject(id: string, patch: Partial<ProjectEditorPayload>): Promise<ChatProjectSummary | null> {
    const result = await changeChatProject("PATCH", patch.name, id, patch);
    return result && typeof result === "object" ? (result as ChatProjectSummary) : null;
  }

  async function createChatProjectFromEditor(payload: ProjectEditorPayload): Promise<ChatProjectSummary | null> {
    const result = await changeChatProject("POST", payload.name, undefined, payload);
    return result && typeof result === "object" ? (result as ChatProjectSummary) : null;
  }

  // プロジェクトの設定画面で保存した内容（共通指示の有無・参照ノート数）を一覧へ反映する。
  function saveProject(project: ChatProject) {
    if (!identity.isCurrent()) return;
    projectSync.current.saved(project);
    setChatProjects((list) => sortProjects(list.map((item) => (item.id === project.id ? { ...item, ...project } : item))));
  }

  return {
    resetChatProjects,
    chatProjects,
    setChatProjects,
    chatProjectsRef,
    chatProjectsLoaded,
    chatProjectsLoadedRef,
    chatProjectsHydrated,
    setChatProjectsHydrated,
    chatProjectsCacheTokenRef,
    knownChatProjectIds,
    knownChatProjectIdsRef,
    chatProjectsLoading,
    chatProjectError,
    loadChatProjects,
    ensureChatProjectsLoaded,
    refreshChatProjects,
    reorderProjects,
    changeChatProject,
    patchChatProject,
    createChatProjectFromEditor,
    saveProject,
  };
}

export function useChatProjectsInitialLoad(
  loadChatProjects: (options?: { background?: boolean; signal?: AbortSignal; initial?: boolean }) => Promise<ChatProjectSummary[] | null>,
) {
  useEffect(() => {
    const controller = new AbortController();
    void loadChatProjects({ signal: controller.signal, initial: true });
    return () => controller.abort();
  }, [loadChatProjects]);
}

export function useChatProjectsCachePersist({
  chatProjects,
  chatProjectsLoaded,
  chatProjectsCacheTokenRef,
}: {
  chatProjects: ChatProjectSummary[];
  chatProjectsLoaded: boolean;
  chatProjectsCacheTokenRef: RefObject<CacheToken | null>;
}) {
  useEffect(() => {
    const token = chatProjectsCacheTokenRef.current;
    if (!chatProjectsLoaded || !token) return;
    const timer = setTimeout(() => { void writeCached(PROJECTS_CACHE_KEY, chatProjects, token); }, 300);
    return () => clearTimeout(timer);
  // chatProjectsCacheTokenRef は呼び出し元の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatProjects, chatProjectsLoaded]);
}

export function useChatProjectsSyncListener(refreshChatProjects: () => void) {
  useEffect(() => {
    // ワークスペース側でページ移動・作成・複製などが行われたとき、プロジェクト一覧のページ数・知識数をすぐ揃える。
    function onProjectsChanged(event: Event) {
      const detail = (event as CustomEvent<ProjectsChangedDetail | undefined>).detail;
      if (!detail || detail.source !== "workspace") return;
      refreshChatProjects();
    }
    window.addEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
    return () => window.removeEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
  }, [refreshChatProjects]);
}
