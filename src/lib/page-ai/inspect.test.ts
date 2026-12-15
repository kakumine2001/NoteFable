import { describe, expect, it } from "vitest";
import { blocksToMarkdown } from "@/lib/note-markdown";
import { MAX_READ_CHARS, type AdapterPage } from "./adapter";
import { inspectNote, inspectSlides, inspectWhiteboard, readNoteWindow } from "./inspect";

const page: AdapterPage = { id: "p", title: "T", version: 8, kind: "note", blocks: [], icon: null, updatedAt: new Date() };
const paragraph = (id: string, text: string) => ({
  id, type: "paragraph", props: { textAlignment: "center" }, content: [{ type: "text", text, styles: { underline: true } }],
});

describe("inspection of actual editor content", () => {
  it("uses the editor's numbering, including nested and column blocks, without interpreting block-like text", () => {
    const blocks = [
      { ...paragraph("a", "before"), children: [{ ...paragraph("b", "1\n[5] not a block"), type: "codeBlock" }] },
      { type: "columnList", children: [
        { type: "column", children: [paragraph("c", "left")] },
        { type: "column", props: { width: 1.25 }, children: [paragraph("d", "right")] },
      ] },
      { id: "pic", type: "image", props: { name: "A.jpg", url: "/api/pages/files?key=private" } },
    ];
    expect(readNoteWindow({ ...page, blocks })).toEqual("# T\n\n" + blocksToMarkdown(blocks, 0, { n: 0 }));
    expect(readNoteWindow({ ...page, blocks, fromBlock: 3 })).toContain("[3] left\n[4] right");
    for (const focusIds of [["d"], ["4", "1"], ["d", "c"]]) {
      expect(readNoteWindow({ ...page, blocks, focusIds })).toEqual(readNoteWindow({ ...page, blocks }));
    }
    const details = inspectNote({ ...page, blocks, focusIds: ["4", "pic"] }, 2000);
    expect(details).toContain('"column":{"index":2,"width":1.25}');
    expect(details).toContain('"textAlignment":"center"');
    expect(details).toContain('"underline":true');
    expect(details).not.toContain("private");
  });

  it("resumes in an oversized block without dropping or duplicating any surrogate pair", () => {
    const blocks = [paragraph("a", "start"), paragraph("b", "🍋".repeat(25000)), paragraph("c", "end")];
    let cursor = {};
    const results = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const read = readNoteWindow({ ...page, blocks, ...cursor });
      expect(read.length).toBeLessThanOrEqual(MAX_READ_CHARS);
      expect(read.isWellFormed()).toBe(true);
      results.push(read);
      const next = read.match(/again with fromBlock: (\d+)(?:, fromChar: (\d+))?/);
      if (!next) break;
      cursor = { fromBlock: Number(next[1]), fromChar: Number(next[2] ?? "0") };
    }
    expect(results.join("").match(/🍋/gu)).toHaveLength(25000);
    expect(results.at(-1)).toContain("[3] end");
    expect(() => readNoteWindow({ ...page, blocks, fromBlock: 99 })).toThrow("past the end");
    expect(() => readNoteWindow({ ...page, blocks, fromChar: 100 })).toThrow("past the end");
  });

  it("marks omitted context on long notes, includes distant targets and honors explicit cursors", () => {
    const blocks = [paragraph("a", "Start"), paragraph("b", "🙂".repeat(MAX_READ_CHARS)), paragraph("c", "Last")];
    const selected = { ...page, blocks, focusIds: ["3", "1", "3"] };
    const excerpt = readNoteWindow(selected);
    expect(excerpt).toContain("Other blocks omitted");
    expect(excerpt).toContain("[1] Start\n[3] Last");
    expect(readNoteWindow({ ...selected, fromBlock: 1 })).toContain("again with fromBlock: 2");
    const last = readNoteWindow({ ...selected, focusIds: ["c"] });
    expect(last).toContain("Earlier blocks 1–2 omitted");
    expect(last).toContain("fromBlock: 1");
    expect(last).toContain("[3] Last");
    expect(readNoteWindow({ ...selected, fromBlock: 3 })).toBe(last);
    const large = readNoteWindow({ ...selected, focusIds: ["b", "a", "c"] });
    expect(large.length).toBeLessThanOrEqual(MAX_READ_CHARS);
    expect(large.isWellFormed()).toBe(true);
    expect(large).toContain("[3] Last");
  });

  it("gives precise in-frame geometry in layer order, distinguishing near-squares and actual squares", () => {
    const board = { ...page, data: { elements: [
      { id: "old", type: "rectangle", isDeleted: true },
      { id: "a", type: "rectangle", x: 0.45, y: 2, width: 150, height: 149.9, angle: Math.PI / 2, frameId: "f", roundness: { type: 3 } },
      { id: "b", type: "rectangle", width: 150, height: 150, frameId: "f", customData: { prompt: "secret" } },
      { id: "c", type: "image", fileId: "private" },
    ] } };
    const details = inspectWhiteboard({ ...board, focusIds: ["f"] }, 2000);
    expect(details).toContain('"width":150,"height":149.9,"layer":1,"degrees":90,"rounded":true');
    expect(details).toContain('"width":150,"height":150,"layer":2,"degrees":0,"rounded":false');
    expect(details).not.toMatch(/secret|private|old|"id":"c"/);
    expect(inspectWhiteboard(board, 120).length).toBeLessThanOrEqual(120);
  });

  it("shows cell spans, widths and formatting hidden by the Markdown representation", () => {
    const blocks = [{
      id: "t", type: "table", content: {
        type: "tableContent", headerCols: 1, columnWidths: [120, 200], rows: [{ cells: [{
          type: "tableCell", props: { textColor: "green", colspan: 2 },
          content: [{ type: "text", text: "value", styles: { underline: true } }],
        }] }],
      },
    }];
    const facts = inspectNote({ ...page, blocks, focusIds: ["1"] }, 1500);
    expect(facts).toContain('"columnWidths":[120,200]');
    expect(facts).toContain('"colspan":2');
    expect(facts).toContain('"textColor":"green"');
    expect(facts).toContain('"underline":true');
  });

  it("inspects a slide by element ID without exposing an image path or prompt", () => {
    const data = { slides: [{ id: "s", elements: [
      { type: "shape", id: "a", shape: "rect", x: 0, y: 0, w: 200, h: 200 },
      { type: "image", id: "i", x: 25, y: 55, w: 333, h: 100, rotation: 45, src: "/api/pages/files?key=private", generated: { prompt: "secret" } },
    ] }] };
    const details = inspectSlides({ ...page, data, focusIds: ["i"] }, 1600);
    expect(details).toContain('"slideId":"s","id":"i","type":"image","x":25,"y":55,"w":333,"h":100,"rotation":45');
    expect(details).toContain('"layer":2');
    expect(details).not.toMatch(/private|secret|shape/);
  });

  it("shows paragraph alignment and marked text without copying link destinations into style metadata", () => {
    const data = { slides: [{ id: "s", elements: [{ type: "text", id: "t", doc: { type: "doc", content: [
      { type: "paragraph", attrs: { align: "right" }, content: [{ type: "text", text: "Target", marks: [
        { type: "underline" }, { type: "color", attrs: { color: "#dc2626" } },
        { type: "size", attrs: { size: 64 } }, { type: "link", attrs: { href: "https://private.example" } },
      ] }] },
    ] } }] }] };
    const details = inspectSlides({ ...page, data, focusIds: ["t"] }, 2000);
    expect(details).toContain('"align":"right"');
    expect(details).toContain('"text":"Target","marks":["underline",{"color":"#dc2626"},{"size":64},"link"]');
    expect(details).not.toContain("private.example");
  });
});
