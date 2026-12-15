// ブロックをつかんだまま、端に寄せるか中ボタンを押した地点から上下に離してスクロール。
// 中ボタンを押している間は端の判定より優先し、押した地点に戻せば止まる。
export function dragScrollStep(y: number, top: number, bottom: number, middleOrigin: number | null): number {
  if (middleOrigin !== null) {
    const distance = y - middleOrigin;
    const speed = Math.min(32, Math.ceil((Math.abs(distance) - 6) / 5));
    return speed > 0 ? Math.sign(distance) * speed : 0;
  }
  const edge = Math.min(72, (bottom - top) / 3);
  if (edge <= 0) return 0;
  if (y < top + edge) return -Math.ceil(Math.min(1, (top + edge - y) / edge) * 16);
  if (y > bottom - edge) return Math.ceil(Math.min(1, (y - bottom + edge) / edge) * 16);
  return 0;
}

export function wheelScrollPixels(delta: number, mode: number, height: number) {
  return mode === 1 ? delta * 16 : mode === 2 ? delta * height : delta;
}

// 移動と範囲選択で共通。ポインターが静止したままでも、スクロールしたら落とし先・選択範囲を再計算する。
function trackNoteDragScroll(workspace: HTMLElement, refresh: () => void, signal: AbortSignal) {
  let y = 0;
  let middleOrigin: number | null = null;
  let frame = 0;
  let lastTime = 0;

  const tick = (time: number) => {
    frame = 0;
    const rect = workspace.getBoundingClientRect();
    const step = dragScrollStep(y, Math.max(rect.top, 0), Math.min(rect.bottom, window.innerHeight), middleOrigin);
    if (!step) return;
    const before = workspace.scrollTop;
    const scale = lastTime ? Math.min(2, (time - lastTime) / (1000 / 60)) : 1;
    workspace.scrollTop += Math.sign(step) * Math.max(1, Math.round(Math.abs(step) * scale));
    if (workspace.scrollTop !== before) {
      lastTime = time;
      frame = window.requestAnimationFrame(tick);
    }
  };

  const move = (event: PointerEvent) => {
    y = event.clientY;
    // 複数ボタンを同時に押すと、2 個目以降は pointerdown/up ではなく pointermove で届く。
    if (event.pointerType === "mouse" && (event.buttons & 4)) middleOrigin ??= y;
    else middleOrigin = null;
    if (!frame) {
      lastTime = 0;
      frame = window.requestAnimationFrame(tick);
    }
  };

  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || !event.deltaY || !event.cancelable) return;
    // コード・表・ツールバーの上でも、ドラッグしているノート自体を動かす。
    event.preventDefault();
    workspace.scrollTop += wheelScrollPixels(event.deltaY, event.deltaMode, workspace.clientHeight);
  };
  const preventMiddle = (event: MouseEvent) => {
    if (event.button === 1) event.preventDefault();
  };
  workspace.addEventListener("scroll", refresh, { passive: true, signal });
  window.addEventListener("wheel", onWheel, { capture: true, passive: false, signal });
  window.addEventListener("mousedown", preventMiddle, { capture: true, signal });
  window.addEventListener("auxclick", preventMiddle, { capture: true, signal });
  signal.addEventListener("abort", () => window.cancelAnimationFrame(frame), { once: true });
  return move;
}

// マウス・ペンの主ボタンだけで開始/確定し、中ボタンを離してもドラッグを継続する。
export function trackNotePointer(
  workspace: HTMLElement,
  start: Pick<PointerEvent, "clientX" | "clientY" | "pointerId">,
  handlers: {
    threshold: number;
    begin: () => void;
    update: (x: number, y: number) => void;
    finish: (event: PointerEvent | null, dragged: boolean) => void;
  },
) {
  const controller = new AbortController();
  const { signal } = controller;
  let x = start.clientX;
  let y = start.clientY;
  let scroll: ReturnType<typeof trackNoteDragScroll> | undefined;
  const refresh = () => handlers.update(x, y);

  const end = (event: PointerEvent | null) => {
    if (signal.aborted) return;
    controller.abort();
    handlers.finish(event, !!scroll);
  };
  const cancel = () => end(null);
  const onCancel = (event: PointerEvent) => {
    if (event.pointerId === start.pointerId) cancel();
  };
  const onUp = (event: PointerEvent) => {
    if (event.pointerId === start.pointerId && event.button === 0) end(event);
  };
  const onMove = (event: PointerEvent) => {
    if (event.pointerId !== start.pointerId) return;
    if (event.pointerType === "mouse" && !(event.buttons & 1)) {
      // 中ボタンより先に主ボタンを離した場合もここで確定する。画面外でボタンが離されたらキャンセル。
      end(event.button === 0 ? event : null);
      return;
    }
    x = event.clientX;
    y = event.clientY;
    if (!scroll) {
      if (Math.hypot(x - start.clientX, y - start.clientY) < handlers.threshold) return;
      handlers.begin();
      scroll = trackNoteDragScroll(workspace, refresh, signal);
    }
    scroll(event);
    refresh();
  };
  window.addEventListener("pointermove", onMove, { capture: true, signal });
  window.addEventListener("pointerup", onUp, { capture: true, signal });
  window.addEventListener("pointercancel", onCancel, { capture: true, signal });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("pagehide", cancel, { signal });
  return cancel;
}
