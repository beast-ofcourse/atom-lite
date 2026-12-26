export interface TextMatch {
  start: number;
  end: number;
}

export type MatchTier = 1 | 2 | 3;

export interface MatchAndReplaceResult {
  tier: MatchTier | null;
  matches: TextMatch[];
  /** Text with every match replaced (or only the selected match/es). */
  apply(match?: TextMatch | TextMatch[]): string;
  text: string;
}

const SINGLE_QUOTES = new Set([
  0x2018, 0x2019, 0x201a, 0x201b, 0x2032, 0x02bc, 0x00b4,
]);
const DOUBLE_QUOTES = new Set([
  0x201c, 0x201d, 0x201e, 0x201f, 0x2033, 0x00ab, 0x00bb,
]);
const DASHES = new Set([
  0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xfe58, 0xfe63,
]);
const SPACES = new Set([0x00a0, 0x1680, 0x202f, 0x205f, 0x3000]);
for (let cp = 0x2000; cp <= 0x200a; cp++) SPACES.add(cp);

function normalizeChar(cp: number, ch: string): string {
  if (SINGLE_QUOTES.has(cp)) return "'";
  if (DOUBLE_QUOTES.has(cp)) return '"';
  if (DASHES.has(cp)) return "-";
  if (SPACES.has(cp)) return " ";
  const nfkc = ch.normalize("NFKC");
  return nfkc.length === ch.length ? nfkc : ch;
}

export function normalizeForMatch(text: string): string {
  let out = "";
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i) as number;
    if (cp === 13) {
      if (i + 1 === text.length) break;
      out += "\n";
      i += text.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    const ch = String.fromCodePoint(cp);
    out += normalizeChar(cp, ch);
    i += ch.length;
  }
  return out;
}

interface SourceLine {
  start: number;
  contentEnd: number;
  end: number;
  ending: string;
  content: string;
}

function parseSourceLines(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) !== 10) continue;
    let contentEnd = i;
    let ending = "\n";
    if (source.charCodeAt(i - 1) === 13) {
      contentEnd = i - 1;
      ending = "\r\n";
    }
    lines.push({
      start,
      contentEnd,
      end: i + 1,
      ending,
      content: source.slice(start, contentEnd),
    });
    start = i + 1;
  }
  lines.push({
    start,
    contentEnd: source.length,
    end: source.length,
    ending: "",
    content: source.slice(start),
  });
  return lines;
}

function dominantEnding(endings: Iterable<string>, fallback: string): string {
  let crlf = 0;
  let lf = 0;
  for (const e of endings) {
    if (e === "\r\n") crlf++;
    else if (e === "\n") lf++;
  }
  if (crlf === 0 && lf === 0) return fallback;
  if (crlf === lf) {
    for (const e of endings) if (e === "\r\n" || e === "\n") return e;
  }
  return crlf > lf ? "\r\n" : "\n";
}

interface ReplacedLine {
  content: string;
  ending: string;
}

function alignLines(
  replaced: ReplacedLine[],
  newLines: string[],
): Map<number, number> {
  const aligned = new Map<number, number>();
  let prefix = 0;
  while (
    prefix < replaced.length &&
    prefix < newLines.length &&
    replaced[prefix].content === newLines[prefix]
  ) {
    aligned.set(prefix, prefix);
    prefix++;
  }
  let oldEnd = replaced.length;
  let newEnd = newLines.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    replaced[oldEnd - 1].content === newLines[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
    aligned.set(newEnd, oldEnd);
  }
  const oldLen = oldEnd - prefix;
  const newLen = newEnd - prefix;
  if (oldLen === 0 || newLen === 0 || oldLen * newLen > 1_000_000) {
    return aligned;
  }
  const cols = newLen + 1;
  const dp = new Uint32Array((oldLen + 1) * cols);
  for (let i = oldLen - 1; i >= 0; i--) {
    for (let j = newLen - 1; j >= 0; j--) {
      dp[i * cols + j] =
        replaced[prefix + i].content === newLines[prefix + j]
          ? dp[(i + 1) * cols + j + 1] + 1
          : Math.max(dp[(i + 1) * cols + j], dp[i * cols + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < oldLen && j < newLen) {
    if (replaced[prefix + i].content === newLines[prefix + j]) {
      aligned.set(prefix + j, prefix + i);
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return aligned;
}

function parseReplacement(text: string): {
  lines: string[];
  trailingBreak: boolean;
} {
  if (text === "") return { lines: [], trailingBreak: false };
  const trailingBreak = text.endsWith("\n");
  const lines = text.split(/\r\n|\n/);
  if (trailingBreak) lines.pop();
  return { lines, trailingBreak };
}

function buildReplacement(
  source: string,
  lines: SourceLine[],
  fileEnding: string,
  match: TextMatch,
  newString: string,
): string {
  const { lines: newLines, trailingBreak } = parseReplacement(newString);
  if (newLines.length === 0) return "";
  if (newLines.length === 1 && !trailingBreak) return newLines[0];

  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].end <= match.start) lo = mid + 1;
    else hi = mid;
  }
  const replaced: ReplacedLine[] = [];
  for (let i = lo; i < lines.length && lines[i].start < match.end; i++) {
    const line = lines[i];
    replaced.push({
      content: source.slice(
        Math.max(match.start, line.start),
        Math.min(match.end, line.contentEnd),
      ),
      ending: match.end >= line.end && line.ending !== "" ? line.ending : "",
    });
  }

  const aligned = alignLines(replaced, newLines);

  const regionEnding = dominantEnding(
    replaced.map((l) => l.ending),
    fileEnding,
  );
  const endingFor = (index: number): string => {
    const sourceIndex = aligned.get(index);
    if (sourceIndex !== undefined && replaced[sourceIndex].ending !== "") {
      return replaced[sourceIndex].ending;
    }
    return regionEnding;
  };

  let out = "";
  for (let i = 0; i < newLines.length; i++) {
    out += newLines[i];
    if (i < newLines.length - 1 || trailingBreak) out += endingFor(i);
  }
  return out;
}

export interface ReplacementContext {
  lines: SourceLine[];
  fileEnding: string;
}

export function createReplacementContext(source: string): ReplacementContext {
  const lines = parseSourceLines(source);
  return {
    lines,
    fileEnding: dominantEnding(
      lines.map((l) => l.ending),
      "\n",
    ),
  };
}

export function replacementForMatch(
  source: string,
  match: TextMatch,
  newString: string,
  context: ReplacementContext,
): string {
  if (!newString.includes("\n")) return newString;
  return buildReplacement(
    source,
    context.lines,
    context.fileEnding,
    match,
    newString,
  );
}

function applyMatches(
  source: string,
  getLines: () => SourceLine[],
  matches: TextMatch[],
  newString: string,
): string {
  const sorted = [...matches].sort((a, b) => a.start - b.start);
  if (!newString.includes("\n")) {
    let out = "";
    let cursor = 0;
    for (const match of sorted) {
      out += source.slice(cursor, match.start) + newString;
      cursor = match.end;
    }
    return out + source.slice(cursor);
  }
  const lines = getLines();
  const fileEnding = dominantEnding(
    lines.map((l) => l.ending),
    "\n",
  );
  let out = "";
  let cursor = 0;
  for (const match of sorted) {
    out += source.slice(cursor, match.start);
    out += buildReplacement(source, lines, fileEnding, match, newString);
    cursor = match.end;
  }
  return out + source.slice(cursor);
}

function findExact(source: string, oldString: string): TextMatch[] {
  const matches: TextMatch[] = [];
  let idx = source.indexOf(oldString);
  while (idx !== -1) {
    matches.push({ start: idx, end: idx + oldString.length });
    idx = source.indexOf(oldString, idx + oldString.length);
  }
  return matches;
}

function findNormalized(source: string, oldString: string): TextMatch[] {
  const needle = normalizeForMatch(oldString);
  if (needle === "") return [];

  let text = "";
  const startMap: number[] = [];
  for (let i = 0; i < source.length;) {
    const cp = source.codePointAt(i) as number;
    if (cp === 13) {
      if (i + 1 === source.length) break;
      text += "\n";
      startMap.push(i);
      i += source.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    const ch = String.fromCodePoint(cp);
    const normalized = normalizeChar(cp, ch);
    for (let k = 0; k < normalized.length; k++) startMap.push(i);
    text += normalized;
    i += ch.length;
  }

  const matches: TextMatch[] = [];
  let idx = text.indexOf(needle);
  while (idx !== -1) {
    const endIdx = idx + needle.length;
    matches.push({
      start: startMap[idx],
      end: endIdx >= text.length ? source.length : startMap[endIdx],
    });
    idx = text.indexOf(needle, idx + needle.length);
  }
  return matches;
}

function findLineWise(
  source: string,
  lines: SourceLine[],
  oldString: string,
): TextMatch[] {
  const trailingBreak = oldString.endsWith("\n");
  const segments = oldString.split("\n");
  if (trailingBreak) segments.pop();
  const pattern = segments.map((segment) =>
    normalizeForMatch(
      segment.endsWith("\r") ? segment.slice(0, -1) : segment,
    ).trimEnd(),
  );
  if (pattern.length === 0) return [];

  const sourceLines = lines.map((line) =>
    normalizeForMatch(line.content).trimEnd(),
  );
  const matches: TextMatch[] = [];
  for (let s = 0; s + pattern.length <= lines.length;) {
    let ok = true;
    for (let i = 0; i < pattern.length; i++) {
      if (sourceLines[s + i] !== pattern[i]) {
        ok = false;
        break;
      }
    }
    if (!ok) {
      s++;
      continue;
    }
    const last = lines[s + pattern.length - 1];
    if (trailingBreak && last.ending === "") {
      s++;
      continue;
    }
    matches.push({
      start: lines[s].start,
      end: trailingBreak ? last.end : last.contentEnd,
    });
    s += pattern.length;
  }
  return matches;
}

export function matchAndReplace(
  source: string,
  oldString: string,
  newString: string,
): MatchAndReplaceResult {
  let tier: MatchTier | null = null;
  let matches: TextMatch[] = [];
  if (oldString !== "") {
    matches = findExact(source, oldString);
    if (matches.length > 0) tier = 1;
    else {
      matches = findNormalized(source, oldString);
      if (matches.length > 0) tier = 2;
    }
  }

  let lines: SourceLine[] | undefined;
  const sourceLines = () => (lines ??= parseSourceLines(source));

  if (tier === null && oldString !== "") {
    const found = findLineWise(source, sourceLines(), oldString);
    if (found.length > 0) {
      tier = 3;
      matches = found;
    }
  }

  const apply = (selection?: TextMatch | TextMatch[]): string => {
    if (matches.length === 0) return source;
    const selected =
      selection === undefined
        ? matches
        : Array.isArray(selection)
          ? selection
          : [selection];
    if (selected.length === 0) return source;
    return applyMatches(source, sourceLines, selected, newString);
  };

  return { tier, matches, apply, text: apply() };
}
