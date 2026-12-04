import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const IOS_SOURCE_ROOT = path.join(REPO_ROOT, "mobile", "ios", "NoteFable");
const EN_STRINGS_PATH = path.join(IOS_SOURCE_ROOT, "Resources", "en.lproj", "Localizable.strings");

// Known legitimate zero-arg L() calls whose English string contains a %1$ placeholder (split manually at runtime).
const ZERO_ARG_PLACEHOLDER_ALLOWLIST = new Set([
  "notes_intro",
]);

function parseStringsFile(source: string): Map<string, string> {
  const entries = new Map<string, string>();
  const pattern = /"((?:\\.|[^"\\])*)"\s*=\s*"((?:\\.|[^"\\])*)"\s*;/g;
  const unescape = (raw: string) =>
    raw.replace(/\\(.)/g, (_, ch: string) => {
      if (ch === "n") return "\n";
      if (ch === "r") return "\r";
      if (ch === "t") return "\t";
      return ch;
    });
  for (const match of source.matchAll(pattern)) {
    entries.set(unescape(match[1]), unescape(match[2]));
  }
  return entries;
}

// Replace Swift // and nested /* ... */ comments with spaces while preserving newlines and string literals.
function stripSwiftComments(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    // Triple-quoted multiline string literal
    if (source.startsWith('"""', i)) {
      out.push('"""');
      i += 3;
      while (i < n && !source.startsWith('"""', i)) {
        if (source[i] === "\\" && i + 1 < n) {
          out.push(source[i], source[i + 1]);
          i += 2;
        } else {
          out.push(source[i]);
          i += 1;
        }
      }
      if (source.startsWith('"""', i)) {
        out.push('"""');
        i += 3;
      }
      continue;
    }
    // Single-line string literal
    if (source[i] === '"') {
      out.push('"');
      i += 1;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < n) {
          out.push(source[i], source[i + 1]);
          i += 2;
        } else {
          out.push(source[i]);
          i += 1;
        }
      }
      if (i < n && source[i] === '"') {
        out.push('"');
        i += 1;
      }
      continue;
    }
    // Line comment
    if (source[i] === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    // Nested block comment
    if (source[i] === "/" && source[i + 1] === "*") {
      let depth = 1;
      out.push(" ", " ");
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          out.push(" ", " ");
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          out.push(" ", " ");
          i += 2;
        } else {
          out.push(source[i] === "\n" ? "\n" : " ");
          i += 1;
        }
      }
      continue;
    }
    out.push(source[i]);
    i += 1;
  }
  return out.join("");
}

function listSwiftFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSwiftFiles(full));
    } else if (entry.name.endsWith(".swift")) {
      files.push(full);
    }
  }
  return files;
}

type LocalizedCall = {
  file: string;
  line: number;
  key: string;
  hasExtraArgs: boolean;
};

function scanLocalizedCalls(filePath: string): LocalizedCall[] {
  const rel = path.relative(REPO_ROOT, filePath).replaceAll("\\", "/");
  const stripped = stripSwiftComments(readFileSync(filePath, "utf8"));
  const calls: LocalizedCall[] = [];
  const n = stripped.length;
  let line = 1;
  let i = 0;

  while (i < n) {
    const ch = stripped[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    // Skip string literals so L("...") inside string text isn't misread as a call.
    if (ch === '"') {
      if (stripped.startsWith('"""', i)) {
        i += 3;
        while (i < n && !stripped.startsWith('"""', i)) {
          if (stripped[i] === "\n") line += 1;
          i += stripped[i] === "\\" && i + 1 < n ? 2 : 1;
        }
        if (stripped.startsWith('"""', i)) i += 3;
      } else {
        i += 1;
        while (i < n && stripped[i] !== '"') {
          if (stripped[i] === "\n") line += 1;
          i += stripped[i] === "\\" && i + 1 < n ? 2 : 1;
        }
        if (i < n) i += 1;
      }
      continue;
    }

    // Match standalone `L("literal"...`
    if (ch === "L") {
      const prev = i > 0 ? stripped[i - 1] : "";
      const isStandalone = !/[A-Za-z0-9_.]/.test(prev);
      if (isStandalone) {
        let j = i + 1;
        while (j < n && (stripped[j] === " " || stripped[j] === "\t")) j += 1;
        if (stripped[j] === "(") {
          let k = j + 1;
          while (k < n && /\s/.test(stripped[k])) k += 1;
          // Only match plain literal string first argument (not interpolated `\(...)` and not multiline `"""`).
          if (stripped[k] === '"' && !stripped.startsWith('"""', k)) {
            let s = k + 1;
            let key = "";
            let literal = true;
            while (s < n && stripped[s] !== '"') {
              if (stripped[s] === "\\" && stripped[s + 1] === "(") {
                literal = false;
                break;
              }
              if (stripped[s] === "\\" && s + 1 < n) {
                key += stripped[s + 1];
                s += 2;
              } else {
                key += stripped[s];
                s += 1;
              }
            }
            if (literal && stripped[s] === '"') {
              // Scan rest of arguments until matching `)` to see if any extra args are passed.
              let p = s + 1;
              let depth = 1;
              let hasExtraArgs = false;
              while (p < n && depth > 0) {
                const c = stripped[p];
                if (c === '"') {
                  p += 1;
                  while (p < n && stripped[p] !== '"') {
                    p += stripped[p] === "\\" && p + 1 < n ? 2 : 1;
                  }
                  if (p < n) p += 1;
                  continue;
                }
                if (c === "(" || c === "[" || c === "{") depth += 1;
                else if (c === ")" || c === "]" || c === "}") depth -= 1;
                else if (c === "," && depth === 1) hasExtraArgs = true;
                p += 1;
              }
              calls.push({ file: rel, line, key, hasExtraArgs });
            }
          }
        }
      }
    }
    i += 1;
  }

  return calls;
}

describe("iOS Localizable.strings key and placeholder guard", () => {
  const strings = parseStringsFile(readFileSync(EN_STRINGS_PATH, "utf8"));
  const swiftFiles = listSwiftFiles(IOS_SOURCE_ROOT);
  const calls = swiftFiles.flatMap(scanLocalizedCalls);

  it("verifies every literal L(\"key\") in mobile/ios/NoteFable exists in en.lproj/Localizable.strings", () => {
    expect(strings.size).toBeGreaterThan(200);
    expect(calls.length).toBeGreaterThan(100);
    const missing = calls
      .filter((call) => !strings.has(call.key))
      .map((call) => `${call.file}:${call.line} -> L("${call.key}")`);
    expect(missing).toEqual([]);
  });

  it("forbids calling %1$ placeholder keys with zero arguments unless explicitly allowlisted", () => {
    const bad = calls
      .filter((call) => {
        if (call.hasExtraArgs || ZERO_ARG_PLACEHOLDER_ALLOWLIST.has(call.key)) return false;
        const value = strings.get(call.key);
        return Boolean(value && value.includes("%1$"));
      })
      .map((call) => `${call.file}:${call.line} -> L("${call.key}") expects format args ("${strings.get(call.key)}")`);
    expect(bad).toEqual([]);
  });
});
