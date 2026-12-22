export type SearchField =
  "namespace" | "name" | "description" | "parameters" | "namespaceDescription";

export type SearchFields = Readonly<Record<SearchField, ReadonlyArray<string>>>;

export type RankEntry = {
  /** Stable identifier, used for exact-name matching and deterministic tie-breaking. */
  readonly key: string;
  /** The tool's short name; an exact query equal to it ranks the tool first. */
  readonly name: string;
  /** Position in the full search index, for scoring through the word index. */
  readonly position: number;
  /** The tool's searchable text by field, read when the word index is built. */
  readonly text: () => SearchFields;
  /** Words in the tool's own name. */
  readonly nameLength: number;
};

export type SearchEntry = RankEntry;

/** Standard field-weighted BM25 (k1 1.2, b 0.75) plus a preference for short names. */
export const fieldWeights: Readonly<Record<SearchField, number>> = {
  name: 3,
  namespace: 2,
  description: 1,
  namespaceDescription: 0.4,
  parameters: 0.3,
};
export const searchFields = Object.keys(
  fieldWeights,
) as ReadonlyArray<SearchField>;
export const k1 = 1.2;
export const b = 0.75;
/** score × (1 + brevityBoost / words in the tool name): "users" prefers `list_users` over `list_user_groups`. */
export const brevityBoost = 0.5;
/** A query word of 4+ letters also matches longer words it starts with, at this weight: `term` → `terminal`. */
export const prefixWeight = 0.3;

const stopWords = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "he",
  "her",
  "here",
  "hers",
  "him",
  "his",
  "how",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "me",
  "more",
  "most",
  "my",
  "no",
  "nor",
  "not",
  "of",
  "on",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "own",
  "per",
  "same",
  "she",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "too",
  "under",
  "up",
  "very",
  "via",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "whom",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const asciiOnly = /^[\x00-\x7F]*$/;

/** Words split at case changes and non-alphanumerics: `listUserGroups` → list, user, groups. */
export const splitWords = (text: string): Array<string> => {
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  if (asciiOnly.test(spaced))
    return spaced
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length > 0);
  const words: Array<string> = [];
  for (const part of segmenter.segment(spaced)) {
    if (!part.isWordLike) continue;
    for (const word of part.segment
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u))
      if (word.length > 0) words.push(word);
  }
  return words;
};

/** Plural endings only, applied the same everywhere: `settings` → `setting`, `statuses` → `status`, `vms` → `vm`. */
export const stem = (word: string): string => {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 4 && /(?:ss|sh|ch|x|z|us)es$/.test(word))
    return word.slice(0, -2);
  if (word.length > 2 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word))
    return word.slice(0, -1);
  return word;
};

/** Searchable words of a text: its split words, plus each camelCase word whole (`CronJob` → cron, job, cronjob). */
export const searchWords = (text: string): Array<string> =>
  splitWords(text)
    .concat(
      (text.match(/[A-Za-z0-9]*[a-z0-9][A-Z][A-Za-z0-9]*/g) ?? []).map((word) =>
        word.toLowerCase(),
      ),
    )
    .filter((word) => !stopWords.has(word))
    .map(stem);

export const tokenize = searchWords;

const fieldWords = (
  text: string,
  cache: Map<string, ReadonlyArray<string>>,
) => {
  const cached = cache.get(text);
  if (cached) return cached;
  const words = searchWords(text);
  cache.set(text, words);
  return words;
};

/** For each word, the tools containing it and their field-weighted, length-normalized term frequency. */
type WordIndex = {
  readonly postings: ReadonlyMap<
    string,
    { readonly positions: Int32Array; readonly weights: Float32Array }
  >;
  readonly documents: number;
  /** Sorted indexed words, for partial-word matching. */
  readonly words: ReadonlyArray<string>;
};

// Built once per search index on the first query.
const wordIndexes = new WeakMap<ReadonlyArray<RankEntry>, WordIndex>();

// Locations with the same tools (global MCP servers) share one word index, keyed by a hash of the indexed text. An
// index lives while some search index uses it; once none does it can be collected and its key is removed. A hash
// collision (about 1 in 37 trillion with 1,000 distinct catalogs alive) would only misrank results: they still come
// from the caller's own tools, and the tool count in the key keeps positions in range.
const shared =
  typeof WeakRef === "undefined" || typeof FinalizationRegistry === "undefined"
    ? undefined
    : {
        indexes: new Map<string, WeakRef<WordIndex>>(),
        cleanup: new FinalizationRegistry<{
          key: string;
          ref: WeakRef<WordIndex>;
        }>(({ key, ref }) => {
          // A newer index may have been stored under the same key since this one was dropped.
          if (shared?.indexes.get(key) === ref) shared.indexes.delete(key);
        }),
      };

const wordIndexFor = (index: ReadonlyArray<RankEntry>): WordIndex => {
  const cached = wordIndexes.get(index);
  if (cached) return cached;
  const texts = index.map((entry) => entry.text());
  const key = shared ? textKey(texts) : undefined;
  const reused =
    key === undefined ? undefined : shared?.indexes.get(key)?.deref();
  if (reused) {
    wordIndexes.set(index, reused);
    return reused;
  }
  const built = buildWordIndex(texts);
  wordIndexes.set(index, built);
  if (shared && key !== undefined) {
    const ref = new WeakRef(built);
    shared.indexes.set(key, ref);
    shared.cleanup.register(built, { key, ref });
  }
  return built;
};

/** Tool count plus two independent 32-bit FNV-1a hashes of every indexed field, in index order. */
const textKey = (texts: ReadonlyArray<SearchFields>) => {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  const add = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      first = Math.imul(first ^ code, 0x01000193);
      second = Math.imul(second ^ code, 0x5bd1e995);
      second ^= second >>> 15;
    }
    // Separators keep field boundaries distinct: ["ab", "c"] and ["a", "bc"] hash differently.
    first = Math.imul(first ^ 0x1f, 0x01000193);
    second = Math.imul(second ^ 0x1f, 0x5bd1e995);
  };
  for (const text of texts)
    for (const field of searchFields) {
      for (const part of text[field]) add(part);
      add("\u0000");
    }
  return `${texts.length}:${(first >>> 0).toString(36)}:${(second >>> 0).toString(36)}`;
};

const buildWordIndex = (texts: ReadonlyArray<SearchFields>): WordIndex => {
  // Field texts are split once here and dropped afterwards; descriptions repeat across tools, so each text is split
  // once and shared while building.
  const cache = new Map<string, ReadonlyArray<string>>();
  const words = (texts: ReadonlyArray<string>) =>
    texts.flatMap((text) => fieldWords(text, cache));
  const fields = texts.map((text) => ({
    namespace: words(text.namespace),
    name: words(text.name),
    description: words(text.description),
    parameters: words(text.parameters),
    namespaceDescription: words(text.namespaceDescription),
  }));
  const averageLength = Object.fromEntries(
    searchFields.map((field) => [
      field,
      fields.reduce((sum, entry) => sum + entry[field].length, 0) /
        texts.length || 1,
    ]),
  ) as Record<SearchField, number>;
  const building = new Map<
    string,
    { positions: Array<number>; weights: Array<number> }
  >();
  const weights = new Map<string, number>();
  fields.forEach((entry, position) => {
    weights.clear();
    for (const field of searchFields) {
      const weight =
        fieldWeights[field] /
        (1 - b + (b * entry[field].length) / averageLength[field]);
      for (const word of entry[field])
        weights.set(word, (weights.get(word) ?? 0) + weight);
    }
    for (const [word, weight] of weights) {
      let posting = building.get(word);
      if (!posting)
        building.set(word, (posting = { positions: [], weights: [] }));
      posting.positions.push(position);
      posting.weights.push(weight);
    }
  });
  const postings = new Map(
    [...building].map(([word, posting]) => [
      word,
      {
        positions: Int32Array.from(posting.positions),
        weights: Float32Array.from(posting.weights),
      },
    ]),
  );
  return {
    postings,
    documents: texts.length,
    words: [...postings.keys()].sort(),
  };
};

/** Indexed words longer than a 4+ letter query word that start with it. */
const prefixMatches = (
  words: WordIndex,
  term: string,
): Array<readonly [string, number]> => {
  if (term.length < 4) return [];
  let low = 0;
  let high = words.words.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (words.words[middle]! < term) low = middle + 1;
    else high = middle;
  }
  const matches: Array<readonly [string, number]> = [];
  for (
    let i = low;
    i < words.words.length && words.words[i]!.startsWith(term);
    i++
  )
    if (words.words[i] !== term) matches.push([words.words[i]!, prefixWeight]);
  return matches;
};

const compareText = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

type ScoredEntry<E extends RankEntry> = {
  readonly entry: E;
  readonly score: number;
  readonly coverage: number;
};

const byCoverageThenScore = <E extends RankEntry>(
  left: ScoredEntry<E>,
  right: ScoredEntry<E>,
) =>
  right.coverage - left.coverage ||
  right.score - left.score ||
  compareText(left.entry.key, right.entry.key);

/**
 * Ranks `entries` for `query`, scoring positions against `index`. The index defaults to `entries`; pass a larger
 * index when `entries` is a scoped subset of it.
 */
export const rankEntries = <E extends RankEntry>(
  entries: ReadonlyArray<E>,
  query: string,
  index: ReadonlyArray<E> = entries,
): Array<E> => {
  const terms = [...new Set(searchWords(query))];
  if (terms.length === 0)
    return [...entries].sort((left, right) => compareText(left.key, right.key));
  const words = wordIndexFor(index);
  const allowed =
    entries === index
      ? undefined
      : new Set(entries.map((entry) => entry.position));
  const scores = new Map<number, number>();
  const coverage = new Map<number, number>();
  for (const term of terms) {
    // Each tool counts a query word once, through its best-scoring match.
    const best = new Map<number, number>();
    for (const [word, factor] of [
      [term, 1] as const,
      ...prefixMatches(words, term),
    ]) {
      const posting = words.postings.get(word);
      if (!posting) continue;
      const idf = Math.log(
        1 +
          (words.documents - posting.positions.length + 0.5) /
            (posting.positions.length + 0.5),
      );
      for (let i = 0; i < posting.positions.length; i++) {
        const position = posting.positions[i]!;
        if (allowed && !allowed.has(position)) continue;
        const weight = posting.weights[i]!;
        const score = (factor * idf * weight * (k1 + 1)) / (weight + k1);
        if (score > (best.get(position) ?? 0)) best.set(position, score);
      }
    }
    for (const [position, score] of best) {
      scores.set(position, (scores.get(position) ?? 0) + score);
      coverage.set(position, (coverage.get(position) ?? 0) + 1);
    }
  }
  const exactQuery = query.trim().toLowerCase();
  const exact =
    exactQuery === ""
      ? []
      : entries
          .filter(
            (entry) =>
              entry.name.toLowerCase() === exactQuery ||
              entry.key.toLowerCase() === exactQuery,
          )
          .sort((left, right) => compareText(left.key, right.key));
  const exactPositions = new Set(exact.map((entry) => entry.position));
  const ranked = [...scores]
    .filter(([position]) => !exactPositions.has(position))
    .map(([position, score]) => ({
      entry: index[position]!,
      score:
        score * (1 + brevityBoost / Math.max(1, index[position]!.nameLength)),
      coverage: coverage.get(position) ?? 0,
    }))
    .sort(byCoverageThenScore)
    .map(({ entry }) => entry);
  return [...exact, ...ranked];
};

export const rankDocuments = rankEntries;
