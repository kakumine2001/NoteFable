import { describe, expect, it } from "vitest";
import { applyWhiteboardEdits, applyWhiteboardEditsAsync, buildStructuredWhiteboard } from "./ai-edit";
import { parseWhiteboardReply } from "./ai-generate";
import { requestedPrimitive } from "./ai-geometry";
import { boxesOverlap, elementBounds, WhiteboardEditError } from "./ai-layout";
import { buildWhiteboardScene } from "./ai-scene";

describe("exact primitives", () => {
  it("recognizes literal drawing requests across the interface languages without treating other phrases as geometry", () => {
    for (const prompt of ["正方形", "畫一個正方形", "正方形を描いて", "정사각형을 그려줘", "draw a square", "dibuja un cuadrado",
      "dessine un carré", "zeichne ein Quadrat", "desenhe um quadrado", "disegna un quadrato", "gambar persegi",
      "vẽ một hình vuông", "วาดสี่เหลี่ยมจัตุรัส", "एक वर्ग बनाओ", "ارسم مربع", "bir kare çiz", "нарисуй квадрат"]) {
      expect(requestedPrimitive(prompt)?.shape, prompt).toBe("square");
    }
    for (const prompt of ["정원", "dessine une maison carrée", "calculate a square root", "不要画正方形", "> 正方形\n\n解释一下"]) {
      expect(requestedPrimitive(prompt), prompt).toBeUndefined();
    }
  });

  it.each([
    ["正方形", "rectangle", 150], ["请在白板上画一个正方形", "rectangle", 150],
    ["请帮我画1个边长100像素的正方形", "rectangle", 100],
    ["正方形を描いて", "rectangle", 150], ["画个边长 87.5 像素的正方形", "rectangle", 87.5],
    ["draw a 120x120 square", "rectangle", 120], ["画一个半径为30的圆", "ellipse", 60],
    ["draw a blue circle", "ellipse", 150], ["円を描いてください", "ellipse", 150],
  ])("repairs a mislabeled diagram node for %s across workspace and edit", async (userRequest, type, width) => {
    const wrong = { text: "正方形", width: 150, height: 64, roundness: "round", ref: "s" };
    const expected = { type, width, height: width, roundness: null };
    const edit = await applyWhiteboardEditsAsync({ elements: [] }, [{ ...wrong, op: "add_element", elementType: "rectangle" }], userRequest);
    const workspace = await parseWhiteboardReply(JSON.stringify({ board: { items: [{ ...wrong, type: "rectangle" }] } }), [], userRequest);
    const direct = await buildWhiteboardScene({ elements: [{ ...wrong, type: "rectangle", x: 0, y: -50 }] }, { userRequest });
    for (const { data } of [edit, workspace, direct]) expect(data.elements).toMatchObject([expected]);
    expect(direct.data.elements[0]).toMatchObject({ x: 0, y: -50 });
  });

  it("keeps exact coordinates even when the model put the drawing in a board item", async () => {
    const draft = await parseWhiteboardReply(JSON.stringify({ items: [{ type: "rectangle", text: "正方形", x: 10, y: 20, roundness: "round" }] }), [], "在(-20.25,0)画边长为70的正方形,不要圆角,不要文字");
    expect(draft.data.elements).toMatchObject([{ type: "rectangle", x: -20.25, y: 0, width: 70, height: 70, roundness: null }]);
    await expect(buildWhiteboardScene({ elements: [{ type: "square", opacity: 0 }] }, { userRequest: "square" })).rejects.toThrow(/exactly one/);
  });

  it("keeps labels and matching sizes when explicitly requested, rejecting an impossible label", async () => {
    const { data } = await buildWhiteboardScene({ elements: [{ type: "square", height: 101, text: "X", roundness: "round" }] }, { userRequest: "draw a rounded square labeled X" });
    expect(data.elements).toMatchObject([{ type: "rectangle", width: 101, height: 101, roundness: { type: 3 } }, { originalText: "X" }]);
    await expect(buildWhiteboardScene({ elements: [{ type: "circle", width: 16, text: "This does not fit." }] })).rejects.toThrow(/label/);
  });

  it("leaves diagram content alone and rejects a failed postcondition even if an old square exists", async () => {
    for (const text of ["a diagram about a square", "draw a square and a circle", "don't draw a square", "把正方形改成红色", "circle the answer", "Times Square"]) {
      expect(requestedPrimitive(text)).toBeUndefined();
    }
    const { data } = buildStructuredWhiteboard({ items: [{ ref: "s", type: "rectangle", text: "正方形" }] });
    expect(data.elements).toMatchObject([{ width: 150, height: 64, roundness: { type: 3 } }, { originalText: "正方形" }]);
    const old = { elements: [{ id: "old", type: "rectangle", width: 128, height: 128, x: 0, y: 0 }] };
    await expect(applyWhiteboardEditsAsync(old, [], "正方形")).rejects.toThrow(WhiteboardEditError);
    await expect(applyWhiteboardEditsAsync(old, [
      { op: "draw", elementType: "square", ref: "s" }, { op: "update_element", elementId: "s", text: "Label" },
    ], "draw a square")).rejects.toThrow(/exactly one/);
    await expect(parseWhiteboardReply('{"elements":[],"mermaid":"flowchart LR\\n A --> B"}', [], "circle")).rejects.toThrow(/exactly one/);
  });

  it("preserves existing elements and distinguishes counts, dimensions and fully transparent fills", async () => {
    expect(requestedPrimitive("画11个正方形")).toBeUndefined();
    expect(requestedPrimitive("画1个11px的正方形")).toMatchObject({ size: 11 });
    const { data, created } = await buildWhiteboardScene({ elements: [{ type: "rectangle", ref: "old", text: "Existing" }] });
    const draw = { op: "draw", elementType: "square" };
    const safe = await applyWhiteboardEditsAsync(data, [draw], "正方形");
    expect(safe.data.elements.slice(0, data.elements.length)).toEqual(data.elements);
    await expect(applyWhiteboardEditsAsync(data, [
      { op: "update_element", elementId: created.old, opacity: 0 }, draw,
    ], "正方形")).rejects.toThrow("preserve existing");
    await expect(applyWhiteboardEditsAsync(data, [
      { op: "delete_elements", elementIds: [created.old] }, draw,
    ], "正方形")).rejects.toThrow("preserve existing");
    await expect(applyWhiteboardEditsAsync(data, [
      { op: "set_canvas", color: "#303030", grid: true }, draw,
    ], "正方形")).rejects.toThrow("preserve existing");
    const plain = await applyWhiteboardEditsAsync(data, [
      { ...draw, locked: true, link: "https://example.org" },
    ], "正方形");
    expect(plain.data.elements.at(-1)?.locked).toBeFalsy();
    expect(plain.data.elements.at(-1)?.link).toBeFalsy();
    await expect(applyWhiteboardEditsAsync(data, [
      { ...draw, ref: "s" }, { op: "update_element", elementId: "s", locked: true },
    ], "正方形")).rejects.toThrow("exactly one");
    await expect(applyWhiteboardEditsAsync(data, [
      { ...draw, strokeColor: "#00aabb00", backgroundColor: "#00000000" },
    ], "正方形")).rejects.toThrow("exactly one");
  });

  it("places unsized primitives around explicit drawings, respecting frames, order and anchors", async () => {
    const { data, created } = await buildWhiteboardScene({ elements: [
      { type: "square", ref: "a", height: 60 },
      { type: "frame", ref: "f", name: "Container", x: 100, y: 100, width: 460, height: 300 },
      { type: "circle", ref: "c", frameRef: "f" },
      { type: "rectangle", ref: "r", x: 0, y: 0, width: 67, height: 31 },
    ] });
    const [square, frame, circle, rect] = data.elements;
    expect(square).toMatchObject({ width: 60, height: 60, id: created.a });
    expect(circle).toMatchObject({ frameId: frame.id, width: 128, height: 128 });
    expect(boxesOverlap(elementBounds(square), elementBounds(frame))).toBe(false);
    expect(boxesOverlap(elementBounds(square), elementBounds(rect))).toBe(false);
    const edit = applyWhiteboardEdits(data, [
      { op: "draw", elementType: "circle", nearId: created.c, placement: "right", width: 70 },
      { op: "add_element", elementType: "rectangle", x: -14.5, y: 0, width: 98, height: 43, opacity: 72, strokeWidth: 3 },
    ]);
    expect(edit.data.elements[4]).toMatchObject({ type: "ellipse", width: 70, height: 70, frameId: frame.id });
    expect(edit.data.elements[4].x).toBeGreaterThan(Number(circle.x) + 128);
    expect(edit.data.elements[5]).toMatchObject({ type: "rectangle", x: -14.5, y: 0, width: 98, height: 43, opacity: 72, strokeWidth: 3, roundness: null });
  });
});
