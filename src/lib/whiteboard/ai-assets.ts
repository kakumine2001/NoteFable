import { convertSkeletons, drawElement, drawingLink, numberIn, type drawingGroups, type Fields } from "./ai-drawing";
import { containerSizeForLabel } from "./ai-label";
import { WhiteboardEditError } from "./ai-layout";
import { makeFormulaCustomData } from "./formula";
import { isValidPageCardId, pageCardLabel, pageLinkUrl, type PageCardData } from "./links";
import type { WhiteboardFile, WhiteboardFiles } from "./scene";

export const ASSET_TYPES = ["image", "formula", "pageCard"] as const;
export type AllowedPage = PageCardData & { title: string; icon: string | null };
export type ResolvedImage = { file: WhiteboardFile; width: number; height: number };

// These maps come only from the server adapter. Model arguments carry IDs or
// TeX, never a file address, image metadata or a page's title/icon.
export type WhiteboardAssets = {
  pages?: readonly AllowedPage[];
  images?: ReadonlyMap<string, ResolvedImage>;
  formulas?: ReadonlyMap<string, ResolvedImage>;
};

export function isAsset(type: unknown): type is (typeof ASSET_TYPES)[number] {
  return ASSET_TYPES.includes(type as (typeof ASSET_TYPES)[number]);
}

export function verifiedPageLink(spec: Fields, assets: WhiteboardAssets) {
  if (spec.link != null) throw new WhiteboardEditError("Use either a pageId or an external link.");
  const page = assets.pages?.find((p) => p.id === spec.pageId);
  if (!page || !isValidPageCardId(page.id)) throw new WhiteboardEditError("Use an active pageId from this user's Workspace.");
  return pageLinkUrl(page.id);
}

export function imageFields(spec: Fields, type: "image" | "formula", assets: WhiteboardAssets, files: WhiteboardFiles) {
  const latex = type === "formula" && typeof spec.latex === "string" ? spec.latex.trim() : "";
  const image = type === "image"
    ? typeof spec.attachmentId === "string" && assets.images?.get(spec.attachmentId)
    : assets.formulas?.get(latex);
  if (!image) throw new WhiteboardEditError("Use a resolved chat attachmentId or a rendered formula with latex.");
  const { width, height, file } = image;
  const w = spec.width == null ? null : numberIn(spec.width, "width", 0.01);
  const h = spec.height == null ? null : numberIn(spec.height, "height", 0.01);
  if (Object.hasOwn(files, file.id) && files[file.id].dataURL !== file.dataURL) throw new WhiteboardEditError("Duplicate whiteboard file ID.");
  files[file.id] = file;
  return {
    fileId: file.id, status: "saved", crop: null,
    width: numberIn(w ?? (h == null ? width : h * width / height), "width", 0.01),
    height: numberIn(h ?? (w == null ? height : w * height / width), "height", 0.01),
    ...(latex ? { customData: makeFormulaCustomData(latex) } : {}),
  };
}

export function drawAsset(
  spec: Fields, type: (typeof ASSET_TYPES)[number], assets: WhiteboardAssets, files: WhiteboardFiles,
  id: string, frameId: string | null, groups: ReturnType<typeof drawingGroups>,
) {
  if (type === "pageCard") {
    const page = assets.pages?.find((p) => p.id === spec.pageId);
    if (!page || !isValidPageCardId(page.id)) throw new WhiteboardEditError("pageCard requires a pageId from the supplied reference pages.");
    const text = pageCardLabel(page, (key) => key);
    const size = containerSizeForLabel("rectangle", 280, 96, text, 18);
    const parts = drawElement({
      type: "rectangle", x: spec.x, y: spec.y, width: spec.width ?? size.width, height: spec.height ?? size.height,
      text, fontSize: 18, roundness: "round", color: "blue", group: spec.group,
      angle: spec.angle, locked: spec.locked, opacity: spec.opacity,
    }, { id, frameId, groups, resolve: () => undefined });
    const card = parts.find((el) => el.id === id)!;
    card.link = pageLinkUrl(page.id);
    card.customData = { notefablePage: { id: page.id, kind: page.kind } };
    return parts;
  }
  const image = imageFields(spec, type, assets, files);
  const parts = convertSkeletons([{
    id, type: "image", frameId, groupIds: groups(spec.group, frameId), locked: spec.locked === true,
    x: numberIn(spec.x ?? 0, "x"), y: numberIn(spec.y ?? 0, "y"), ...image,
    angle: numberIn(spec.angle ?? 0, "angle") % 360 * Math.PI / 180,
    opacity: numberIn(spec.opacity ?? 100, "opacity", 0, 100),
    link: spec.link == null ? null : drawingLink(spec.link),
    strokeColor: "transparent",
  }]);
  Object.assign(parts[0], image);
  return parts;
}
