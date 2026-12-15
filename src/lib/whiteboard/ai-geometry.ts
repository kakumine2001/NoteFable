import { WhiteboardEditError } from "./ai-layout";
import type { WhiteboardElement } from "./scene";

type Shape = "square" | "circle";
type Request = { shape: Shape; size?: number; rounded: boolean; position?: { x: number; y: number } };
type Fields = Record<string, unknown>;

export function isEqualShape(type: unknown): type is Shape {
  return type === "square" || type === "circle";
}

export function nativeShape(type: string) {
  return type === "square" ? "rectangle" : type === "circle" ? "ellipse" : type;
}

// A drawing primitive is independent of the size of a diagram node's label.
// Accept either dimension. A conflicting pair from a model must never create an oval.
export function equalShapeSize(input: Fields, fallback = 128) {
  for (const size of [input.width, input.height]) {
    if (size != null && (typeof size !== "number" || !Number.isFinite(size) || size < 0.01 || size > 50_000)) {
      throw new WhiteboardEditError("Shape dimensions must be 0.01–50,000 px.");
    }
  }
  const size = Number(input.width ?? input.height ?? fallback);
  return { width: size, height: size };
}

// Limit correction to a single literal shape request. Never infer it from a page,
// labels, titles, diagram content, or a sentence merely mentioning a square.
export function requestedPrimitive(request?: string): Request | undefined {
  if (!request || request.length > 256) return;
  const text = request.normalize("NFKC").trim().toLowerCase()
    // Remove the count only when it is exactly one, before reading a side
    // length. In particular, "11个" must stay a multiple-object request.
    .replace(/(?<![\d.])1\s*(?:个|個|つ|개)/gu, "")
    .replace(/(?<!\S)1\s+(?=square\b|circle\b)/gu, "")
    .replace(/(?:不要|不用|无|無|不带|不帶)(?:任何)?(?:圆角|圓角|文字|文本|标签|標籤|字)|(?:no|without) rounded corners|角丸なし|文字なし/g, "");
  const square = /正方形|正方型|정사각형|\b(?:square|cuadrado|quadrat|quadrado|quadrato|persegi|kare)\b|carré|hình vuông|สี่เหลี่ยมจัตุรัส|वर्ग|مربع|квадрат/u;
  const circle = /圆形?|圓形?|真?円形?|まんまる|원형?|\b(?:circle|círculo|cercle|kreis|cerchio|lingkaran|daire)\b|hình tròn|วงกลม|वृत्त|دائرة|круг/u;
  const shape = square.test(text) ? "square" : circle.test(text) ? "circle" : undefined;
  if (!shape) return;
  const rounded = shape === "square" && /圆角|圓角|角丸|rounded/.test(text);
  let rest = text.replace(/圆角|圓角|角丸|\brounded\b/g, "").replace(shape === "square" ? square : circle, "");
  let position: Request["position"];
  const at = /(?:at|top left|左上角|坐标|座標|位置)?\s*[:=]?\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/.exec(rest);
  if (at) {
    position = { x: Number(at[1]), y: Number(at[2]) };
    rest = rest.replace(at[0], " ");
  }
  let size: number | undefined;
  const dimensions = /(半径|半徑|radius|直径|直徑|diameter|边长|邊長|一辺|side(?: length)?)?\s*(?:为|是|為|of|=|:)?\s*(\d+(?:\.\d+)?)(?:\s*[x×*]\s*(\d+(?:\.\d+)?))?\s*(?:px|pixels?|像素|ピクセル)?/i;
  const match = dimensions.exec(rest);
  if (match && (match[1] || match[3] || /px|pixel|像素|ピクセル/.test(match[0]))) {
    if (match[3] && Number(match[2]) !== Number(match[3])) return;
    size = Number(match[2]) * (/半径|半徑|radius/.test(match[1] ?? "") ? 2 : 1);
    rest = rest.replace(match[0], " ");
  }
  rest = rest
    .replace(/\b(?:can|could|would|you|please|draw|make|create|add|insert|put|sketch|give|me|a|an|one|single|simple|plain|perfect|exact|just|only|on|the|this|whiteboard|canvas|board|for|with|without (?:a )?(?:label|text)|no (?:label|text)|red|orange|yellow|green|blue|purple|pink|gray|black|white|small|large|big|filled|hollow|outline)\b/g, "")
    .replace(/(?:请|請|帮我|幫我|给我|給我|在|这|這|个|個|张|張|白板|画布|畫布|上|面|里|裡|只|就|要|一个|一個|一|画|畫|绘制|繪製|添加|加|放|插入|创建|創建|生成|新建|来|來|简单|簡單|标准|標準|空心|实心|實心|不要文字|不要标签|无文字|無文字|的|吧|下|出|[红紅橙黄黃绿綠蓝藍紫粉灰黑白大小]色?)/g, "")
    .replace(/(?:ホワイトボード|キャンバス|に|を|で|つ|だけ|の|描いて|書いて|描く|作って|追加して|ください|下さい|して|くれる|[赤青黒緑]い?|그려줘|그려주세요|을|를|하나)/g, "")
    .replace(/(?<!\p{L})(?:dibuja|dibujar|un|una|dessine|dessiner|zeichne|ein|einen|desenhe|um|disegna|gambar|buat|satu|vẽ|một|bir|çiz|нарисуй|нарисуйте|ارسم|واحد|एक|बनाओ|बनाइए)(?!\p{L})|(?:วาด|หนึ่งรูป)/gu, "")
    .replace(/[\s.,、。!?！？，-]/g, "");
  if (rest) return;
  return { shape, size, rounded, position };
}

export function primitiveInput(spec: Fields, request: Request | undefined, key: "type" | "elementType" = "type"): Fields {
  if (!request || !["rectangle", "ellipse", "square", "circle", "diamond", "stickynote", "text", "line", "freedraw"].includes(String(spec[key]))) return spec;
  return {
    ...spec, [key]: request.shape, text: null, label: null, locked: false, link: null, ...request.position,
    roundness: request.rounded ? "round" : "sharp",
    ...(request.size == null ? {} : { width: request.size, height: request.size }),
  };
}

export function verifyPrimitive(request: Request | undefined, created: readonly WhiteboardElement[]) {
  if (!request) return;
  const [el] = created;
  const transparent = (color: unknown) => typeof color === "string" && /^(?:transparent|#[a-f\d]{6}00)$/i.test(color);
  if (created.length !== 1 || el.type !== nativeShape(request.shape)
    || typeof el.width !== "number" || el.width <= 0 || el.width !== el.height
    || (request.size != null && el.width !== Math.round(request.size * 100) / 100)
    || (request.position && (el.x !== Math.round(request.position.x * 100) / 100 || el.y !== Math.round(request.position.y * 100) / 100))
    || el.locked === true || !!el.link || el.opacity === 0 || (transparent(el.strokeColor) && transparent(el.backgroundColor))
    || !!el.roundness !== request.rounded) {
    throw new WhiteboardEditError(`Draw exactly one editable ${request.shape} with equal width and height, no label or link and ${request.rounded ? "round" : "sharp"} corners. Use draw or elements, without a diagram or other elements.`);
  }
}

export function verifyShapeSize(el: WhiteboardElement, spec: Fields) {
  for (const key of ["width", "height"] as const) {
    if (spec[key] == null || el[key] === spec[key]) continue;
    throw new WhiteboardEditError("The label does not fit the requested dimensions. Shorten it, reduce fontSize, or enlarge the shape.");
  }
}
