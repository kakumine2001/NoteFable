import { describe, expect, it } from "vitest";
import { formatWebCitations } from "@/app/api/chat/wire";
import { sourceIcon, splitAnswerSources } from "./answer-sources";

describe("answer sources", () => {
  const body = "See [the article](https://news.example/post) and the code below.\n\n~~~js\na()\n~~~";
  const trailer = formatWebCitations(new Map([
    ["https://www.qiita.com/a(b)?q=text#section", "First [post]"],
    ["https://qiita.com/b", "Another post"],
    ["https://vertexaisearch.cloud.google.com/grounding-api-redirect/123", "note.com"],
  ]));

  it("separates the server trailer without losing inline links or second articles", () => {
    expect(splitAnswerSources(body + trailer)).toEqual({ body, sources: [
      { href: "https://www.qiita.com/a(b)?q=text#section", title: "First post", host: "qiita.com" },
      { href: "https://qiita.com/b", title: "Another post", host: "qiita.com" },
      { href: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/123", title: "note.com", host: "note.com" },
    ] });
    expect(splitAnswerSources(body + trailer.replaceAll("\n", "\r\n"))?.sources).toHaveLength(3);
    expect(splitAnswerSources(body + trailer + "\n- [Again](<https://qiita.com/b>)")?.sources).toHaveLength(3);
  });

  it("keeps citations after code fences inside list items", () => {
    for (const text of ["- ```js\n  f()\n  ```\n\nConclusion", "10. ~~~js\n    f()\n    ~~~", "* ```js\n  f()\n\nConclusion"]) {
      expect(splitAnswerSources(text + trailer)?.body).toBe(text);
    }
    expect(splitAnswerSources("~~~md\n- ~~~" + trailer)).toBeNull();
  });

  it("keeps ordinary, incomplete, unsafe and fenced Markdown visible", () => {
    for (const text of [body, body + trailer + "\n", body + trailer + "\nMore text", body + trailer.slice(0, -1),
      body + "\n\nSources:\n- [link](https://example.org)", "~~~md" + trailer,
      body + trailer + "\n- [a](<javascript:alert(1)>)", body + trailer + "\n- [a](<https://a@b.com>)",
    ]) expect(splitAnswerSources(text)).toBeNull();
  });

  it("requests icons by public hostname only", () => {
    for (const host of ["::1","127.0.0.1", "router.local", "localhost", "foo.internal", "foo.com/path", "site.org?k=a"]) {
      expect(sourceIcon(host)).toBeNull();
    }
    expect(sourceIcon("note.com")).toContain("note.com");
  });
});
