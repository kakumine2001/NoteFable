import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const highlightLanguages = [
  ["bash", bash],
  ["c", c],
  ["cpp", cpp],
  ["csharp", csharp],
  ["css", css],
  ["java", java],
  ["javascript", javascript],
  ["json", json],
  ["markdown", markdown],
  ["php", php],
  ["python", python],
  ["ruby", ruby],
  ["rust", rust],
  ["sql", sql],
  ["typescript", typescript],
  ["xml", xml],
  ["yaml", yaml],
] as const;

for (const [language, definition] of highlightLanguages) {
  if (!hljs.getLanguage(language)) {
    hljs.registerLanguage(language, definition);
  }
}

const highlightLanguageIds = highlightLanguages.map(([language]) => language);

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export type HighlightedCode = {
  html: string;
  language: string;
};

export function highlightCodeWithHljs(code: string, guessedLanguage: string | null): HighlightedCode {
  if (guessedLanguage && hljs.getLanguage(guessedLanguage)) {
    const result = hljs.highlight(code, {
      language: guessedLanguage,
      ignoreIllegals: true,
    });
    return { html: result.value, language: guessedLanguage };
  }

  const result = hljs.highlightAuto(code, highlightLanguageIds);
  const detectedLanguage =
    result.language && result.relevance >= 2 ? result.language : "plaintext";

  return {
    html: detectedLanguage === "plaintext" ? escapeHtml(code) : result.value,
    language: detectedLanguage,
  };
}
