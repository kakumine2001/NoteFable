import { describe, expect, it, vi } from "vitest";
import { applyWhiteboardEdits } from "@/lib/whiteboard/ai-edit";

// 大きな白板で、操作の数に比例して白板全体をなめ直さないこと（要素の名前は引くたびに白板全体をなめる）。
// vi.mock は import より先に動く（名前を引いた回数を数えるだけで、中身は元のまま）。
const lookups = vi.hoisted(() => ({ labels: 0 }));
vi.mock("@/lib/whiteboard/ai-layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/whiteboard/ai-layout")>();
  return {
    ...actual,
    getElementLabel: (...args: Parameters<typeof actual.getElementLabel>) => {
      lookups.labels += 1;
      return actual.getElementLabel(...args);
    },
  };
});

describe("applyWhiteboardEdits on large boards", () => {
  it("looks up names only for the deleted elements the proposal card shows", () => {
    const board = { elements: Array.from({ length: 500 }, (_, i) => ({ id: `e${i}`, type: "rectangle", x: (i % 50) * 60, y: Math.floor(i / 50) * 50, width: 40, height: 30 })) };
    lookups.labels = 0;
    const out = applyWhiteboardEdits(board, [{ op: "delete_elements", elementIds: board.elements.slice(0, 300).map((el) => el.id) }]);
    expect(lookups.labels).toBeLessThanOrEqual(6);
    expect(out.changes).toEqual([{
      op: "delete",
      block: 0,
      target: { type: "elements", count: 300 },
      before: "rectangle, rectangle, rectangle, rectangle, rectangle, rectangle (+294)",
    }]);
    expect(out.data.elements).toHaveLength(200);
  });
});
