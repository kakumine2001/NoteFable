import { useEffect, useLayoutEffect, useRef } from "react";
import { isImeKeyEvent } from "@/lib/ime";
import { returnFocusToOpener } from "@/lib/use-dialog-focus-return";

// close が false を返したら「いまは閉じない」（シートは開いたまま）。
// escape が false のものは Esc では閉じない（「戻る」だけで閉じる。開いたまま下の画面を使い続ける検索欄など）。
type Sheet = { close: () => boolean | void; closedByBack: boolean; escape: boolean };

// 開いているシートを開いた順に持つ。重なっているときは一番上のシートだけを閉じる。
const openSheets: Sheet[] = [];
// シートが 1 枚でも開いている間、履歴の一番上に積んでおく目印（枚数に関わらず 1 件）。
const MARKER = { notefableSheet: true };
// 最後のシートが閉じたあとの history.back() の予約。すぐ別のシートが開くなら取り消して目印を使い回す。
let pendingBack: ReturnType<typeof setTimeout> | null = null;
// 自分で呼んだ history.back() が起こす popstate を、端末の「戻る」と区別して無視するための印。
let ownBack = false;
let ownBackEvent: Event | null = null;
// popstate が来なかったときに ownBack を解除する予備のタイマー（次の history.back() の前と、popstate が来たときに消す）。
let ownBackTimer: ReturnType<typeof setTimeout> | null = null;
// 自分の history.back() の popstate を受けてから、待っていた書き換え（afterBack）を流すまでの間の予約。
// この間はまだ元の履歴を書き換えていないので、新しい書き換えは列に並べ、目印も積まない（流した直後に積み直す）。
let pendingFlush: ReturnType<typeof setTimeout> | null = null;
let listening = false;

const hasMarker = () => !!window.history.state?.notefableSheet;

// いま届いた popstate がシート・ドロワーの後始末（history.back）によるものか。
// リスナーの登録順に関わらず判定できるよう、処理中（ownBack）と同一イベント配送中（ownBackEvent）の両方を見る。
export function isSheetCleanupPopState(event?: Event): boolean {
  return ownBack || (Boolean(event) && ownBackEvent === event);
}

// 目印を外す history.back() を待っている処理（afterSheetHistory）。
let afterBack: (() => void)[] = [];
// 1 つが失敗しても、残りの書き換えは流す（失敗はあとで報告する）。
function flushAfterBack() {
  const callbacks = afterBack;
  afterBack = [];
  for (const callback of callbacks) {
    try { callback(); } catch (error) { reportLater(error); }
  }
}
function reportLater(error: unknown) {
  if (typeof globalThis.reportError === "function") globalThis.reportError(error);
  else console.error(error);
}

// 元の履歴に戻ったあとの仕上げ：待っていた書き換えを流し、まだ開いているシートがあれば書き換えた後の URL で目印を積み直す。
function finishBack() {
  try { flushAfterBack(); } finally { restoreSheetMarker(); }
}

// 目印を外す history.back() が予約中・進行中、またはその後の書き換えを流す前か。
const waitingForHistory = () => pendingBack !== null || ownBack || pendingFlush !== null;

// シートを閉じたあとに今の履歴（URL）を書き換えたいとき用。閉じたシートの目印を外す history.back() が予約中・進行中なら、
// それが終わって元の履歴に戻ってから呼ぶ（先に書き換えると、戻った先は書き換える前の URL のまま）。なければすぐ呼ぶ。
export function afterSheetHistory(callback: () => void) {
  if (!waitingForHistory()) {
    callback();
    return;
  }
  afterBack.push(callback);
}

function onPopState(event: PopStateEvent) {
  // 履歴を置き換えたあとにアプリが自分で投げる合成イベントは「戻る」ではない。
  if (!event.isTrusted) return;
  if (ownBack) {
    ownBack = false;
    if (ownBackTimer !== null) { clearTimeout(ownBackTimer); ownBackTimer = null; }
    ownBackEvent = event;
    queueMicrotask(() => { if (ownBackEvent === event) ownBackEvent = null; });
    // 元の履歴に戻った。Next.js がこの popstate を処理し終えてから、待っていた書き換えをする。
    // 退けた目印のあとに別のシートが開いていた（目印を積み損ねた）・まだ開いている場合は、書き換えた後の URL で積み直す。
    if (pendingFlush !== null) clearTimeout(pendingFlush);
    pendingFlush = setTimeout(() => {
      pendingFlush = null;
      finishBack();
    });
    return;
  }
  // 端末の「戻る」: 目印が外れたので、一番上のシートを閉じる。
  const top = openSheets.pop();
  if (!top) return;
  top.closedByBack = true;
  if (top.close() === false) {
    // 閉じるのを断られた（保存中など）。シートは開いたままなので、登録と目印を元に戻す。
    top.closedByBack = false;
    openSheets.push(top);
    window.history.pushState(MARKER, "");
    return;
  }
  // 下にまだシートがあれば、次の「戻る」でそれを閉じられるよう目印を積み直す。
  if (openSheets.length > 0) window.history.pushState(MARKER, "");
}

// シートが開いているときの Esc は一番上の 1 枚だけを閉じる。capture で受けて止めるので、同じ Esc でポップオーバーなどが重ねて閉じない。
function onKeyDown(event: KeyboardEvent) {
  // 変換中の Esc は変換の取り消し（Safari は isComposing を立てず keyCode 229 だけを付ける）。シートは閉じない。
  if (event.key !== "Escape" || isImeKeyEvent(event)) return;
  // Esc を受けないもの（ページ内検索の欄）は飛ばす：その下の画面（エディター）に Esc をそのまま届ける。
  const top = openSheets.findLast((sheet) => sheet.escape);
  if (!top) return;
  event.stopPropagation();
  // 既定の動作も止める。<dialog> は Esc を「閉じる要求」（cancel）にもするので、止めないと close が 2 回呼ばれる。
  event.preventDefault();
  top.close();
}

// 画面遷移（履歴の置き換え）で目印が消えたのに、シートがまだ開いているときに積み直す。
// シートが閉じる処理は遷移より後に走るので、1 拍置いて「本当にまだ開いているもの」だけを見る。
// 自分の history.back() の途中や、その後の書き換えを流す前は積まない（流し終えたときに積み直す）。
export function restoreSheetMarker() {
  setTimeout(() => {
    if (ownBack || pendingFlush !== null) return;
    if (openSheets.length > 0 && !hasMarker()) window.history.pushState(MARKER, "");
  });
}

// 目印を外す history.back()。popstate は onPopState が受け、待っている書き換え（afterBack）を流す。
function stepBackPastMarker() {
  // 再読み込み後など、目印は残っているのにまだ popstate を聞いていないことがある。
  listen();
  ownBack = true;
  window.history.back();
  // popstate が来なかったときに次の本物の「戻る」を飲み込まないよう、一定時間後に解除する。
  // 前の history.back() の予備のタイマーが、この history.back() の途中で解除してしまわないよう消してから置く。
  if (ownBackTimer !== null) clearTimeout(ownBackTimer);
  ownBackTimer = setTimeout(() => {
    ownBackTimer = null;
    if (!ownBack) return;
    ownBack = false;
    finishBack();
  }, 1000);
}

// 今の履歴の URL を書き換える（開いていたノートがゴミ箱に入った・見つからないときに page= を外すなど）。update が false を返したら書かない（履歴も動かさない）。
// シートの目印は、その下の（書き換えたい URL の）履歴の上に積んである。目印だけを書き換えると、シートを閉じた後や「戻る」で
// 書き換える前の URL（ゴミ箱に入ったノート）へ戻ってしまう。そこで目印の上にいるときは、目印の URL も書き換えてから
// history.back() で目印を退け、その下の履歴を書き換え、まだ開いているシートがあれば目印を積み直す。
// 閉じたシートの目印を外す history.back() が進行中なら、それが終わって元の履歴に戻ってから書き換える。
export function replaceSheetUrl(update: (url: URL) => boolean, afterReplace?: () => void) {
  const apply = () => {
    const url = new URL(window.location.href);
    if (!update(url)) return;
    window.history.replaceState(null, "", url);
    restoreSheetMarker();
    afterReplace?.();
  };
  const target = new URL(window.location.href);
  if (!update(target)) return;
  if (ownBack || pendingFlush !== null) {
    afterBack.push(apply);
    return;
  }
  if (!hasMarker()) {
    // 目印は画面遷移で置き換わっている。予約された後始末（あれば）は何もせずに待っている書き換えを流す。
    afterSheetHistory(apply);
    return;
  }
  // 閉じたシートの後始末が予約されていたら、ここで代わりに目印を退ける（シートが開き直したときも書き換えを待たせない）。
  if (pendingBack !== null) {
    clearTimeout(pendingBack);
    pendingBack = null;
  }
  // 「進む」で書き換える前の URL に戻らないよう、退ける目印の URL も書き換えておく。
  window.history.replaceState(window.history.state, "", target);
  afterBack.push(apply);
  stepBackPastMarker();
}

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener("popstate", onPopState);
  window.addEventListener("keydown", onKeyDown, true);
}

// シート（下から出るパネル）を開いている間は履歴を 1 件積み、端末の「戻る」でアプリを閉じずにシートだけ閉じる。
// 画面のボタンや Esc で閉じた場合は、自分が積んだ履歴だけを取り除く（別の画面遷移が積んだ履歴は触らない）。
// シートが重なっていても履歴は 1 件だけで、「戻る」と Esc は一番上の 1 枚だけを閉じる。
// onClose が false を返すと閉じなかった扱いになり、「戻る」のあとも登録と履歴の目印を保つ（保存中のダイアログなど）。
// escape: false にすると Esc は受けない（「戻る」だけ）。開いたまま下の画面を操作できるもの用で、Esc は自分で扱う。
// モーダルの <dialog> はすべてこれを使うので、閉じたときのフォーカスの戻し先もここで面倒を見る（returnFocusToOpener）。
export function useBackToClose(open: boolean, onClose: () => boolean | void, escape = true) {
  const onCloseRef = useRef(onClose);
  // 開いた要素（開いた時点でフォーカスしていた要素）と、閉じる直前にモーダルの <dialog> が開いていたか。
  const openerRef = useRef<Element | null>(null);
  const modalRef = useRef(false);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // 開いた要素は、描画直後（レイアウト副作用）に控える。showModal() はふつう後の useEffect で呼ばれ、
  // 先に閉じたメニューの後始末（AnswerMenu の useLayoutEffect）も済んでいるので、ここで見えるのが開いた要素。
  // 閉じるときの後始末は要素を DOM から外す前に走るので、ここで「開いた要素を含まない、開いているモーダルの <dialog>」
  // （＝このダイアログ自身）があるかを見る。下から出るシートなど <dialog> を使わないものは、ダイアログの中で開いたものも含めて、
  // これまでどおりフォーカスを動かさない（そのとき開いている <dialog> は、開いた要素を含む外側のものだけ）。
  useLayoutEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    const previous = openerRef.current;
    const shownDialog = active?.closest("dialog[open]");
    // 開発時の StrictMode は副作用を走らせ直す。そのときはもう showModal() 済みで、フォーカスはこのダイアログの中にある。
    // 控えた開いた要素がまだ画面にあり、いまのフォーカスがそれを含まない開いた <dialog> の中なら、控えたものを使い続ける。
    if (!(previous && previous !== document.body && previous.isConnected && shownDialog && !shownDialog.contains(previous))) {
      openerRef.current = active;
    }
    modalRef.current = false;
    return () => {
      const opener = openerRef.current;
      modalRef.current = Array.from(document.querySelectorAll("dialog[open]")).some((dialog) => !opener || !dialog.contains(opener));
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // 描画した時点で開いた要素が分からなかった（前のメニューが同じ描画で消え、その useEffect の後始末がフォーカスを戻した）ときは、いまのフォーカス先を使う。
    if (!openerRef.current || openerRef.current === document.body) openerRef.current = document.activeElement;
    const opener = openerRef.current;

    const sheet: Sheet = { close: () => onCloseRef.current(), closedByBack: false, escape };
    openSheets.push(sheet);
    listen();
    if (pendingBack !== null) {
      // 閉じた直後に別のシートが開いた（行を切り替えた、開発時の再実行など）。
      clearTimeout(pendingBack);
      pendingBack = null;
    }
    // 目印が残っていればそれを使い回し、無ければ（その間に「戻る」で外れた場合など）積む。
    // 自分の history.back() の途中や、その後の書き換えを流す前は、流し終えたときに積み直す（restoreSheetMarker）。
    if (!hasMarker() && !ownBack && pendingFlush === null) window.history.pushState(MARKER, "");

    return () => {
      const index = openSheets.indexOf(sheet);
      if (index >= 0) openSheets.splice(index, 1);
      // モーダルの <dialog> が close() されずに外れると、フォーカスは body に落ちる。開いた要素へ戻す。
      if (modalRef.current) returnFocusToOpener(opener);
      // 「戻る」で閉じたなら目印はもう外れている。ほかのシートが残っているうちは目印も残す。
      if (sheet.closedByBack || openSheets.length > 0) return;
      pendingBack = setTimeout(() => {
        pendingBack = null;
        // 目印を退ける history.back() がもう進行中（replaceSheetUrl）・流す前なら、そちらが待っている書き換えを流す。
        if (ownBack || pendingFlush !== null) return;
        // 画面遷移が目印を置き換えていたら何もしない。
        if (openSheets.length === 0 && hasMarker()) {
          stepBackPastMarker();
        } else {
          flushAfterBack();
        }
      });
    };
  }, [open, escape]);
}
