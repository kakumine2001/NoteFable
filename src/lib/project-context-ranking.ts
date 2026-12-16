import { MAX_RANK_CANDIDATES, MAX_RANK_QUERY, MAX_RANK_TEXT, rankCandidates, type ContextRanking } from "@/lib/context-ranking";
import { decisionText } from "@/lib/decision-text";
import { safeSlice, safeStart } from "@/lib/page-ai/clip";
import { foldSearchText, termMatcher } from "@/lib/search-fold";

// A chat question is usually a sentence, including in languages without spaces.
// Use a few distinctive words for local recall, but rank against the question.
const words = new Intl.Segmenter(undefined, { granularity: "word" });

export function projectTerms(query: string) {
  const terms = new Set<string>();
  for (const { segment, isWordLike } of words.segment(safeSlice(query.trim(), MAX_RANK_QUERY))) {
    if (!isWordLike || segment.length > 40) continue;
    const term = foldSearchText(segment);
    if (term.length > 1 || /\p{Script=Han}/u.test(term)) terms.add(term);
  }
  return [...terms].sort((a, b) => b.length - a.length).slice(0, 5);
}

export type ProjectSource = { title: string; text: string; limit: number };
export type Passage = { score: number; center: number };

export function excerptStart(text: string, limit: number, center: number) {
  return safeStart(text, Math.max(0, Math.min(text.length - limit, center - Math.floor(limit / 2))));
}

function passages(source: ProjectSource, matchers: RegExp[]) {
  const { title, limit } = source;
  // Mask destinations before taking windows, preserving offsets into the original.
  const text = decisionText(source.text, true);
  const centers: number[] = [];
  if (text.length > MAX_RANK_TEXT) {
    // Search the original text with the same spelling variants as the DB.
    // No per-character fold maps or full lists of matches for large files.
    for (const matcher of matchers) {
      const match = matcher.exec(text);
      if (!match) continue;
      centers.push(match.index + Math.floor(match[0].length / 2));
      if (text.length <= limit) break;
    }
  }
  if (text.length > limit) {
    // Keep the middle eligible even if only one slot remains for a paraphrase.
    for (const fraction of [0.5, 0, 1, 0.25, 0.75]) centers.push(Math.floor(text.length * fraction));
  }
  if (!centers.length) centers.push(0);
  const seen = new Set<string>();
  const selectedStarts: number[] = [];
  return centers.flatMap((center) => {
    const start = excerptStart(text, MAX_RANK_TEXT, center);
    if (selectedStarts.some(other => Math.abs(other - start) < MAX_RANK_TEXT / 4)) return [];
    const excerpt = safeSlice(text.slice(start), MAX_RANK_TEXT).trim();
    if (!excerpt || seen.has(excerpt)) return [];
    seen.add(excerpt);
    selectedStarts.push(start);
    return [{ source, center, title, text: excerpt }];
  });
}

// Give each source a chance before taking a second passage from any one
// document. Interleave groups so a full page pool can't crowd out files.
export async function rankProjectPassages(ranking: ContextRanking, terms: string[], groups: ProjectSource[][]) {
  const matchers = terms.map((term) => new RegExp(termMatcher(term).regex, "u"));
  const candidates = groups.flatMap((group) => group.flatMap((source, index) =>
    passages(source, matchers).map((passage, round) => ({ ...passage, index, round })),
  )).sort((a, b) => a.round - b.round || a.index - b.index).slice(0, MAX_RANK_CANDIDATES);
  const scores = await rankCandidates(ranking, candidates);
  if (!scores || scores.every((score) => score === scores[0])) return null;
  const best = new Map<ProjectSource, Passage>();
  candidates.forEach(({ source, center }, index) => {
    const score = scores[index];
    const previous = best.get(source);
    if (!previous || score > previous.score || (score === previous.score && center < previous.center)) {
      best.set(source, { score, center });
    }
  });
  return best;
}
