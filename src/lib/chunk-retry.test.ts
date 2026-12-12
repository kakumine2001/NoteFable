import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { CHUNK_FAILED_FLAG, CHUNK_RETRY_DELAYS_MS, CHUNK_RETRY_SCRIPT } from "./chunk-retry";

// HTML に埋め込むスクリプトを、ブラウザの代わりの小さな入れ物で動かす。
// 要素のイベントは、DOM につながっている間だけ window の捕捉段階を通ってから要素自身（on〜 と addEventListener）に届く。
type Handler = (event: FakeEvent) => void;
type Listener = { type: string; fn: Handler; capture: boolean; once: boolean };

class FakeEvent {
  target: unknown = null;
  stopped = false;
  constructor(readonly type: string) {}
  stopImmediatePropagation() {
    this.stopped = true;
  }
}

class FakeTarget {
  private listeners: Listener[] = [];
  addEventListener(type: string, fn: Handler, options?: boolean | { capture?: boolean; once?: boolean }) {
    const capture = options === true || (typeof options === "object" && !!options.capture);
    const once = typeof options === "object" && !!options.once;
    this.listeners.push({ type, fn, capture, once });
  }
  listenerCount(type: string) {
    return this.listeners.filter((listener) => listener.type === type).length;
  }
  invoke(event: FakeEvent, capture: boolean) {
    for (const listener of [...this.listeners]) {
      if (listener.type !== event.type || listener.capture !== capture) continue;
      if (listener.once) this.listeners.splice(this.listeners.indexOf(listener), 1);
      listener.fn.call(this, event);
      if (event.stopped) return;
    }
  }
}

const ORIGIN = "https://notefable.test";

class FakeElement extends FakeTarget {
  parentNode: FakeElement | null = null;
  children: FakeElement[] = [];
  onload: Handler | null = null;
  onerror: Handler | null = null;
  isConnected = false;
  private attrs: [string, string][] = [];
  constructor(readonly tagName: string, private readonly win: FakeTarget) {
    super();
  }
  get attributes() {
    return this.attrs.map(([name, value]) => ({ name, value }));
  }
  getAttribute(name: string) {
    return this.attrs.find(([key]) => key === name)?.[1] ?? null;
  }
  setAttribute(name: string, value: string) {
    const found = this.attrs.find(([key]) => key === name);
    if (found) found[1] = value;
    else this.attrs.push([name, value]);
  }
  // 実物と同じく、src / href のプロパティは解決済みの絶対 URL を返す（属性の文字列とは違う）。
  get src() {
    return resolve(this.getAttribute("src"));
  }
  set src(value: string) {
    this.setAttribute("src", value);
  }
  get href() {
    return resolve(this.getAttribute("href"));
  }
  set href(value: string) {
    this.setAttribute("href", value);
  }
  get rel() {
    return this.getAttribute("rel") ?? "";
  }
  set rel(value: string) {
    this.setAttribute("rel", value);
  }
  appendChild(child: FakeElement) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeElement, ref: FakeElement | null) {
    child.remove();
    const index = ref ? this.children.indexOf(ref) : this.children.length;
    if (index < 0) throw new Error("ref is not a child");
    this.children.splice(index, 0, child);
    child.parentNode = this;
    child.isConnected = this.isConnected;
    return child;
  }
  removeChild(child: FakeElement) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
    child.isConnected = false;
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  replaceWith(node: FakeElement) {
    const parent = this.parentNode;
    if (!parent) return;
    parent.insertBefore(node, this);
    parent.removeChild(this);
  }
  dispatchEvent(event: FakeEvent) {
    event.target = this;
    if (this.isConnected) {
      this.win.invoke(event, true);
      if (event.stopped) return true;
    }
    const handler = event.type === "load" ? this.onload : event.type === "error" ? this.onerror : null;
    handler?.call(this, event);
    if (!event.stopped) this.invoke(event, true);
    if (!event.stopped) this.invoke(event, false);
    return true;
  }
}

function resolve(value: string | null) {
  if (value === null) return "";
  return /^[a-z]+:/i.test(value) ? value : `${ORIGIN}${value.startsWith("/") ? "" : "/"}${value}`;
}

type Probe = { url: string; init: unknown; resolve: (response: { status: number }) => void; reject: (error: unknown) => void };

// 時計は手で進める（setTimeout だけを使うスクリプトなので、これで足りる）。
// fetch は呼ばれた URL と設定を probes に残し、答えはテストが resolve / reject で返す（返すまでは待ったまま）。
// withoutFetch：fetch のない環境。
function createPage({ withoutFetch = false }: { withoutFetch?: boolean } = {}) {
  const win = new FakeTarget();
  const head = new FakeElement("HEAD", win);
  head.isConnected = true;
  const document = { head, createElement: (tag: string) => new FakeElement(tag.toUpperCase(), win) };
  const navigator = { onLine: true };
  let now = 0;
  let timers: { at: number; fn: () => void }[] = [];
  const probes: Probe[] = [];
  const fetch = (url: string, init: unknown) =>
    new Promise<{ status: number }>((resolve, reject) => probes.push({ url, init, resolve, reject }));
  const context = {
    ...(withoutFetch ? {} : { fetch }),
    window: win,
    document,
    navigator,
    location: { origin: ORIGIN },
    Event: FakeEvent,
    addEventListener: win.addEventListener.bind(win),
    setTimeout: (fn: () => void, ms: number) => {
      timers.push({ at: now + ms, fn });
      return timers.length;
    },
  };
  runInNewContext(CHUNK_RETRY_SCRIPT, context);
  const page = {
    win,
    head,
    navigator,
    probes,
    pendingTimers: () => timers.length,
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((timer) => timer !== next);
        now = next.at;
        next.fn();
      }
      now = end;
    },
    goOnline() {
      navigator.onLine = true;
      const event = new FakeEvent("online");
      event.target = win;
      win.invoke(event, true);
      win.invoke(event, false);
    },
    element(tag: string, attrs: Record<string, string>) {
      const el = document.createElement(tag);
      for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
      return el;
    },
    // Turbopack の実行時と同じ形で <script> を差し込み、onerror を数える。
    runtimeScript(src: string) {
      const el = document.createElement("script");
      el.src = src;
      const seen: FakeEvent[] = [];
      el.onerror = (event) => seen.push(event);
      head.appendChild(el);
      return { el, errors: seen };
    },
    runtimeStylesheet(href: string) {
      const el = document.createElement("link");
      el.rel = "stylesheet";
      el.href = href;
      const seen: string[] = [];
      el.onerror = () => seen.push("error");
      el.onload = () => seen.push("load");
      head.appendChild(el);
      return { el, events: seen };
    },
    withAttr(name: string, value: string) {
      return head.children.filter((el) => el.getAttribute(name) === value);
    },
  };
  return page;
}

// fetch の答え（Promise の then）が走り終わるまで待つ。
function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

function fail(el: FakeElement) {
  el.dispatchEvent(new FakeEvent("error"));
}
function load(el: FakeElement) {
  el.dispatchEvent(new FakeEvent("load"));
}

const CHUNK = "/_next/static/chunks/0uq7~a3haclku.js?dpl=dpl_test";
const CSS = "/_next/static/chunks/13wtj8qk4k5l3.css?dpl=dpl_test";
const [D1, D2, D3, D4] = CHUNK_RETRY_DELAYS_MS;

describe("chunk retry script", () => {
  it("stays small, retries about 14 s in total and changes nothing while every download succeeds", () => {
    expect(CHUNK_RETRY_SCRIPT.length).toBeLessThan(1280);
    expect(CHUNK_RETRY_DELAYS_MS).toEqual([500, 1500, 4000, 8000]);
    const page = createPage();
    const before = page.element("meta", { name: "x" });
    page.head.appendChild(before);
    const script = page.runtimeScript(CHUNK);
    const sheet = page.runtimeStylesheet(CSS);
    load(script.el);
    load(sheet.el);
    page.advance(60_000);
    expect(page.head.children).toEqual([before, script.el, sheet.el]);
    expect(script.errors).toEqual([]);
    expect(sheet.events).toEqual(["load"]);
    expect(page.pendingTimers()).toBe(0);
  });

  it("keeps a failed chunk script's error from the runtime and retries with the same src attribute string", () => {
    const page = createPage();
    const later = { window: 0, element: 0 };
    page.win.addEventListener("error", () => { later.window += 1; }, true);
    const { el, errors } = page.runtimeScript(CHUNK);
    el.addEventListener("error", () => { later.element += 1; });
    el.setAttribute("data-extra", "1");
    fail(el);
    expect(errors).toEqual([]);
    expect(later).toEqual({ window: 0, element: 0 });
    // 待つ間は元の要素をそのまま置いておく。
    page.advance(D1 - 1);
    expect(page.head.children).toEqual([el]);
    page.advance(1);
    const [fresh] = page.head.children;
    expect(fresh).not.toBe(el);
    expect(fresh.tagName).toBe("SCRIPT");
    // 解決済みの絶対 URL ではなく、属性の文字列そのもの（実行時の Map のキー）を写す。
    expect(fresh.getAttribute("src")).toBe(CHUNK);
    expect(fresh.getAttribute("data-extra")).toBe("1");
    expect(page.head.children).toHaveLength(1);
    expect(el.parentNode).toBeNull();
    load(fresh);
    page.advance(60_000);
    expect(errors).toEqual([]);
    expect(later).toEqual({ window: 0, element: 0 });
    expect(page.head.children).toEqual([fresh]);
    expect(page.pendingTimers()).toBe(0);
  });

  it("gives up after the fourth retry, delivers exactly one error to the runtime and never retries that URL again", () => {
    const page = createPage();
    const { el, errors } = page.runtimeScript(CHUNK);
    fail(el);
    const tries: FakeElement[] = [];
    for (const delay of [D1, D2, D3, D4]) {
      page.advance(delay - 1);
      expect(page.withAttr("src", CHUNK)).toEqual([tries.at(-1) ?? el]);
      page.advance(1);
      const [fresh] = page.withAttr("src", CHUNK);
      expect(tries).not.toContain(fresh);
      tries.push(fresh);
      expect(errors).toEqual([]);
      fail(fresh);
    }
    expect(errors).toHaveLength(1);
    expect(errors[0].target).toBe(el);
    expect(page.head.children).toEqual([]);
    page.advance(60_000);
    expect(errors).toHaveLength(1);
    expect(page.head.children).toEqual([]);
    // 同じ URL を別の要素がまた取りに行って失敗しても、やり直さずにそのまま届ける。
    const again = page.runtimeScript(CHUNK);
    fail(again.el);
    expect(again.errors).toHaveLength(1);
    page.advance(60_000);
    expect(page.head.children).toEqual([again.el]);
    expect(page.pendingTimers()).toBe(0);
  });

  it("waits for the online event while offline and does not count failures that happen offline", () => {
    const page = createPage();
    const { el, errors } = page.runtimeScript(CHUNK);
    page.navigator.onLine = false;
    fail(el);
    page.advance(10 * 60_000);
    expect(page.head.children).toEqual([el]);
    expect(page.pendingTimers()).toBe(0);
    page.goOnline();
    // online になったらすぐ差し込む。
    const [first] = page.head.children;
    expect(first).not.toBe(el);
    expect(first.getAttribute("src")).toBe(CHUNK);
    // オンラインでの失敗から数え始める。
    fail(first);
    page.advance(D1);
    const [second] = page.head.children;
    expect(second).not.toBe(first);
    // 待っている間に回線が切れたら、差し込まずに online を待つ。
    page.navigator.onLine = false;
    fail(second);
    page.advance(10 * 60_000);
    expect(page.head.children).toEqual([second]);
    page.goOnline();
    const [third] = page.head.children;
    expect(third).not.toBe(second);
    // オフライン中の失敗は数えていないので、次の待ち時間は 2 番目（D2）。
    fail(third);
    page.advance(D2 - 1);
    expect(page.head.children).toEqual([third]);
    page.advance(1);
    const [fourth] = page.head.children;
    expect(fourth).not.toBe(third);
    // 時間切れの時点でオフラインなら、そこでも online を待つ（回数は待ち時間を決めたときに数えた分だけ）。
    fail(fourth);
    page.navigator.onLine = false;
    page.advance(D3);
    expect(page.head.children).toEqual([fourth]);
    page.goOnline();
    const [fifth] = page.head.children;
    expect(fifth).not.toBe(fourth);
    fail(fifth);
    page.advance(D4);
    const [last] = page.head.children;
    expect(last).not.toBe(fifth);
    expect(errors).toEqual([]);
    fail(last);
    expect(errors).toHaveLength(1);
    expect(page.win.listenerCount("online")).toBe(0);
  });

  it("ignores everything that is not a same-origin chunk script or stylesheet", () => {
    const page = createPage();
    const others = [
      page.element("img", { src: "/_next/static/chunks/picture.png" }),
      page.element("script", { src: "/other/app.js" }),
      page.element("script", { src: "https://cdn.example.com/_next/static/chunks/0uq7~a3haclku.js" }),
      page.element("script", { src: "//cdn.example.com/_next/static/chunks/0uq7~a3haclku.js" }),
      page.element("link", { rel: "preload", as: "script", href: "/_next/static/chunks/0uq7~a3haclku.js" }),
      page.element("link", { rel: "preload", as: "font", href: "/_next/static/media/font.woff2" }),
      page.element("link", { rel: "icon", href: "/_next/static/chunks/icon.svg" }),
      page.element("link", { rel: "stylesheet", href: "https://fonts.example.com/_next/static/chunks/a.css" }),
      page.element("link", { rel: "stylesheet", href: "/styles/site.css" }),
      page.element("video", { src: "/_next/static/chunks/clip.mp4" }),
    ];
    const seen: unknown[] = [];
    for (const el of others) {
      el.onerror = (event) => seen.push(event.target);
      page.head.appendChild(el);
      fail(el);
    }
    expect(seen).toEqual(others);
    // 実行時エラー（target が window の ErrorEvent）もそのまま通す。
    const windowSeen: unknown[] = [];
    page.win.addEventListener("error", (event) => windowSeen.push(event.target), true);
    const scriptError = new FakeEvent("error");
    scriptError.target = page.win;
    page.win.invoke(scriptError, true);
    expect(windowSeen).toEqual([page.win]);
    page.advance(60_000);
    expect(page.head.children).toEqual(others);
    expect(page.pendingTimers()).toBe(0);
  });

  it("retries a stylesheet in place, tells the runtime it loaded exactly once and leaves a single <link>", () => {
    const page = createPage();
    const first = page.element("meta", { name: "a" });
    page.head.appendChild(first);
    const { el, events } = page.runtimeStylesheet(CSS);
    el.setAttribute("data-precedence", "next");
    const last = page.element("meta", { name: "b" });
    page.head.appendChild(last);
    const reactSeen: string[] = [];
    el.addEventListener("load", () => reactSeen.push("load"));
    el.addEventListener("error", () => reactSeen.push("error"));
    fail(el);
    page.advance(D1);
    const fresh = page.head.children[1];
    expect(page.head.children).toEqual([first, fresh, last]);
    expect(fresh).not.toBe(el);
    expect(fresh.tagName).toBe("LINK");
    expect(fresh.getAttribute("href")).toBe(CSS);
    expect(fresh.getAttribute("rel")).toBe("stylesheet");
    expect(fresh.getAttribute("data-precedence")).toBe("next");
    expect(events).toEqual([]);
    load(fresh);
    expect(events).toEqual(["load"]);
    expect(reactSeen).toEqual(["load"]);
    page.advance(60_000);
    expect(events).toEqual(["load"]);
    expect(page.withAttr("href", CSS)).toEqual([fresh]);
    expect(page.head.children).toEqual([first, fresh, last]);
  });

  it("joins simultaneous failures of one URL into one retry sequence and answers each original element once", () => {
    const page = createPage();
    // 最初の HTML にあった <script async> と、実行時が後から差し込んだ同じ URL の <script>。
    const html = page.element("script", { src: CHUNK, async: "" });
    const htmlErrors: unknown[] = [];
    html.addEventListener("error", (event) => htmlErrors.push(event.target));
    page.head.appendChild(html);
    const runtime = page.runtimeScript(CHUNK);
    fail(html);
    fail(runtime.el);
    expect(page.withAttr("src", CHUNK)).toEqual([html]);
    for (const delay of [D1, D2, D3, D4]) {
      page.advance(delay);
      const current = page.withAttr("src", CHUNK);
      expect(current).toHaveLength(1);
      expect(current[0].getAttribute("async")).toBe("");
      fail(current[0]);
    }
    expect(htmlErrors).toEqual([html]);
    expect(runtime.errors.map((event) => event.target)).toEqual([runtime.el]);
    expect(page.head.children).toEqual([]);
    expect(page.pendingTimers()).toBe(0);
  });

  it("answers both original stylesheets with one load when the joined retry succeeds", () => {
    const page = createPage();
    const a = page.runtimeStylesheet(CSS);
    const b = page.runtimeStylesheet(CSS);
    fail(a.el);
    fail(b.el);
    page.advance(D1);
    const fresh = page.withAttr("href", CSS);
    expect(fresh).toHaveLength(1);
    expect(page.pendingTimers()).toBe(0);
    load(fresh[0]);
    expect(a.events).toEqual(["load"]);
    expect(b.events).toEqual(["load"]);
    expect(page.head.children).toEqual(fresh);
  });

  it("also answers listeners that the runtime or React attached to a replacement found in the DOM during the retry", () => {
    const page = createPage();
    // 最初の HTML の <script async> が失敗した後、実行時が同じ URL を探して（querySelectorAll）見つけた要素に error の受け手を付ける。
    const html = page.element("script", { src: CHUNK, async: "" });
    page.head.appendChild(html);
    fail(html);
    page.advance(D1);
    const [replacement] = page.withAttr("src", CHUNK);
    const late: unknown[] = [];
    replacement.addEventListener("error", (event) => late.push(event.target));
    fail(replacement);
    for (const delay of [D2, D3, D4]) {
      page.advance(delay);
      expect(late).toEqual([]);
      fail(page.withAttr("src", CHUNK)[0]);
    }
    expect(late).toEqual([replacement]);
    // React がやり直しの途中で見つけた <link> に付けた load の受け手にも、後の差し替えが読めたら 1 回だけ届く。
    const sheet = page.runtimeStylesheet(CSS);
    fail(sheet.el);
    page.advance(D1);
    const [linkReplacement] = page.withAttr("href", CSS);
    const reactSeen: string[] = [];
    linkReplacement.addEventListener("load", () => reactSeen.push("load"));
    linkReplacement.addEventListener("error", () => reactSeen.push("error"));
    fail(linkReplacement);
    page.advance(D2);
    const [loaded] = page.withAttr("href", CSS);
    load(loaded);
    page.advance(60_000);
    expect(reactSeen).toEqual(["load"]);
    expect(sheet.events).toEqual(["load"]);
    expect(page.withAttr("href", CSS)).toEqual([loaded]);
  });

  it("gives up instead of putting back an element that was taken out of the page during the wait", () => {
    const page = createPage();
    const { el, events } = page.runtimeStylesheet(CSS);
    fail(el);
    el.remove();
    page.advance(60_000);
    expect(page.head.children).toEqual([]);
    expect(events).toEqual(["error"]);
    expect(page.pendingTimers()).toBe(0);
  });

  // デプロイの後に開いたままのページが、もう無いチャンク（404）を取りに行く場合。script / link の error では 404 と通信の失敗を
  // 区別できないので、最初の失敗のあとに同じ URL を 1 回だけ HEAD で確かめ、404 / 410 ならやり直さずにすぐ諦める。
  it.each([404, 410])("gives up right after the probe when the chunk answers %i, without waiting for the retries", async (status) => {
    const page = createPage();
    const { el, errors } = page.runtimeScript(CHUNK);
    fail(el);
    // 属性の文字列そのもの（?dpl= を含む相対 URL）を、本文を受け取らずキャッシュも使わずに確かめる。
    expect(page.probes.map((probe) => [probe.url, probe.init])).toEqual([[CHUNK, { method: "HEAD", cache: "no-store" }]]);
    expect(errors).toEqual([]);
    page.probes[0].resolve({ status });
    await settle();
    expect(errors).toHaveLength(1);
    expect(errors[0].target).toBe(el);
    expect(page.head.children).toEqual([]);
    page.advance(60_000);
    expect(errors).toHaveLength(1);
    expect(page.head.children).toEqual([]);
    expect(page.probes).toHaveLength(1);
    // 諦めた URL は、別の要素がまた失敗してもやり直さず、確かめもしない。
    const again = page.runtimeScript(CHUNK);
    fail(again.el);
    expect(again.errors).toHaveLength(1);
    expect(page.probes).toHaveLength(1);
    page.advance(60_000);
    expect(page.head.children).toEqual([again.el]);
  });

  it("gives up a stylesheet that answers 404 with one error to its owner and no <link> left", async () => {
    const page = createPage();
    const { el, events } = page.runtimeStylesheet(CSS);
    fail(el);
    expect(page.probes.map((probe) => probe.url)).toEqual([CSS]);
    page.probes[0].resolve({ status: 404 });
    await settle();
    expect(events).toEqual(["error"]);
    page.advance(60_000);
    expect(events).toEqual(["error"]);
    expect(page.withAttr("href", CSS)).toEqual([]);
  });

  it.each([
    ["answers 503", (probe: Probe) => probe.resolve({ status: 503 })],
    ["answers 200", (probe: Probe) => probe.resolve({ status: 200 })],
    ["answers 403", (probe: Probe) => probe.resolve({ status: 403 })],
    ["answers 429", (probe: Probe) => probe.resolve({ status: 429 })],
    ["rejects", (probe: Probe) => probe.reject(new TypeError("Failed to fetch"))],
  ])("keeps the retry schedule when the probe %s and never probes again", async (_label, answer) => {
    const page = createPage();
    const { el, errors } = page.runtimeScript(CHUNK);
    fail(el);
    answer(page.probes[0]);
    await settle();
    expect(errors).toEqual([]);
    let current = el;
    for (const delay of [D1, D2, D3, D4]) {
      page.advance(delay - 1);
      expect(page.withAttr("src", CHUNK)).toEqual([current]);
      page.advance(1);
      const [fresh] = page.withAttr("src", CHUNK);
      expect(fresh).not.toBe(current);
      current = fresh;
      fail(fresh);
      await settle();
      expect(page.probes).toHaveLength(1);
    }
    expect(errors).toHaveLength(1);
    expect(page.head.children).toEqual([]);
  });

  // 入力欄はこの印を見て、再読み込みの間だけ本文を預ける（pending-draft.ts）。描画中の失敗で画面ごと外れる場合にも効くよう、
  // 実行時に error を届ける前に立てる。やり直しが成功したときや、やり直しを待っている間は立てない。
  it("marks the page when it gives up (after the retries or on a 404), and only then", async () => {
    const flagged = (page: ReturnType<typeof createPage>) => (page.win as unknown as Record<string, unknown>)[CHUNK_FAILED_FLAG];
    expect(CHUNK_FAILED_FLAG).toBe("__notefableChunkFailed");

    const recovered = createPage();
    const first = recovered.runtimeScript(CHUNK);
    fail(first.el);
    recovered.probes[0].resolve({ status: 503 });
    await settle();
    recovered.advance(D1);
    expect(flagged(recovered)).toBeUndefined();
    load(recovered.withAttr("src", CHUNK)[0]);
    recovered.advance(60_000);
    expect(flagged(recovered)).toBeUndefined();

    const gone = createPage();
    const missing = gone.runtimeScript(CHUNK);
    let flaggedAtError: unknown = "not delivered";
    missing.el.addEventListener("error", () => { flaggedAtError = flagged(gone); });
    fail(missing.el);
    expect(flagged(gone)).toBeUndefined();
    gone.probes[0].resolve({ status: 404 });
    await settle();
    expect(missing.errors).toHaveLength(1);
    expect(flaggedAtError).toBe(1);

    const down = createPage();
    const offline = down.runtimeScript(CHUNK);
    fail(offline.el);
    down.probes[0].reject(new TypeError("Failed to fetch"));
    await settle();
    for (const delay of [D1, D2, D3, D4]) {
      expect(flagged(down)).toBeUndefined();
      down.advance(delay);
      fail(down.withAttr("src", CHUNK)[0]);
    }
    expect(offline.errors).toHaveLength(1);
    expect(flagged(down)).toBe(1);
  });

  it("still retries when the probe itself cannot be made", () => {
    const page = createPage({ withoutFetch: true });
    const { el, errors } = page.runtimeScript(CHUNK);
    fail(el);
    page.advance(D1);
    const [fresh] = page.withAttr("src", CHUNK);
    expect(fresh).not.toBe(el);
    load(fresh);
    expect(errors).toEqual([]);
    expect(page.head.children).toEqual([fresh]);
  });

  it("does not probe while offline and probes after the first failure once online", async () => {
    const page = createPage();
    const { el, errors } = page.runtimeScript(CHUNK);
    page.navigator.onLine = false;
    fail(el);
    page.advance(10 * 60_000);
    expect(page.probes).toEqual([]);
    page.goOnline();
    expect(page.probes).toEqual([]);
    const [first] = page.withAttr("src", CHUNK);
    expect(first).not.toBe(el);
    fail(first);
    expect(page.probes.map((probe) => probe.url)).toEqual([CHUNK]);
    page.probes[0].resolve({ status: 404 });
    await settle();
    expect(errors).toHaveLength(1);
    expect(page.head.children).toEqual([]);
  });

  it("lets a retry already on its way finish when a slow probe answers 404, and gives up at its failure without waiting again", async () => {
    const page = createPage();
    const { el, errors } = page.runtimeScript(CHUNK);
    fail(el);
    page.advance(D1);
    const [inFlight] = page.withAttr("src", CHUNK);
    expect(inFlight).not.toBe(el);
    page.probes[0].resolve({ status: 404 });
    await settle();
    // 差し込んだ要素はそのまま（取り除いても、読み込み中の script は止まらない）。
    expect(page.withAttr("src", CHUNK)).toEqual([inFlight]);
    expect(errors).toEqual([]);
    fail(inFlight);
    expect(errors).toHaveLength(1);
    expect(page.head.children).toEqual([]);
    page.advance(60_000);
    expect(page.head.children).toEqual([]);
    expect(errors).toHaveLength(1);
    // その要素が読めたなら（ファイルが戻った）、そのまま成功として届く。
    const sheet = page.runtimeStylesheet(CSS);
    fail(sheet.el);
    page.advance(D1);
    page.probes[1].resolve({ status: 404 });
    await settle();
    const [loaded] = page.withAttr("href", CSS);
    load(loaded);
    expect(sheet.events).toEqual(["load"]);
    page.advance(60_000);
    expect(sheet.events).toEqual(["load"]);
  });
});
