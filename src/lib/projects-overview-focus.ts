// 開いているプロジェクトをその画面から消すと、プロジェクト画面（と削除の確認）ごとフォーカスが消えて body に落ちる。
// 移った先のプロジェクト一覧が描画されたら（遅延読み込みで遅れても）見えている入口へフォーカスを移すよう、1 回だけ頼んでおく。
// 頼みは一覧が最初に描画されたときに使い切る。長く描画されなかった古い頼みでは動かさない（あとで一覧を開いたときにフォーカスを奪わない）。
const REQUEST_TTL_MS = 10_000;
let requestedAt: number | null = null;

export function requestProjectsOverviewFocus(now = Date.now()) {
  requestedAt = now;
}

// 消せなかったときなど、一覧へ移らなかったら取り下げる。
export function cancelProjectsOverviewFocus() {
  requestedAt = null;
}

// 頼まれていて、まだ新しければ true。呼ぶと頼みは消える。
export function takeProjectsOverviewFocus(now = Date.now()): boolean {
  const at = requestedAt;
  requestedAt = null;
  return at !== null && now - at >= 0 && now - at < REQUEST_TTL_MS;
}
