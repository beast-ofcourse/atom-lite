import type { Builtins } from "../runtime/intrinsics.js";
import { checkStringLength } from "../runtime/limits.js";
import {
  constructor,
  type Method,
  methods,
  prototypeFrom,
  receiver,
} from "../runtime/native.js";
import { syntaxError, typeError } from "../runtime/model.js";
import {
  define,
  defineAccessor,
  Arr,
  Obj,
  RegExpObj,
  record,
  coerceToNumber,
  coerceToString,
  type Value,
} from "../runtime/objects.js";
import type { Interpreter } from "../runtime/interpreter.js";

const flagProperties = [
  "hasIndices",
  "global",
  "ignoreCase",
  "multiline",
  "sticky",
  "unicode",
  "unicodeSets",
  "dotAll",
] as const;

const syntaxCharacters = new Set("^$\\.*+?()[]{}|");
const otherPunctuators = new Set(",-=<>#&!%:;@~'`\"");
const controlEscapes: Record<string, string | undefined> = {
  "\t": "\\t",
  "\n": "\\n",
  "\v": "\\v",
  "\f": "\\f",
  "\r": "\\r",
};

const hex = (value: number, width: number): string =>
  value.toString(16).padStart(width, "0");

// ES2026 RegExp.escape: pattern text that matches the string literally, safe to embed in a larger pattern.
const escapeRegExp = (text: string): string => {
  let escaped = "";
  for (const character of text) {
    const code = character.codePointAt(0)!;
    const control = controlEscapes[character];
    if (escaped === "" && /[0-9A-Za-z]/.test(character)) {
      escaped += `\\x${hex(code, 2)}`;
    } else if (syntaxCharacters.has(character) || character === "/") {
      escaped += `\\${character}`;
    } else if (control !== undefined) {
      escaped += control;
    } else if (
      otherPunctuators.has(character) ||
      /\s/u.test(character) ||
      (code >= 0xd800 && code <= 0xdfff)
    ) {
      if (code <= 0xff) {
        escaped += `\\x${hex(code, 2)}`;
      } else {
        for (let at = 0; at < character.length; at++)
          escaped += `\\u${hex(character.charCodeAt(at), 4)}`;
      }
    } else {
      escaped += character;
    }
    checkStringLength(escaped.length);
  }
  return escaped;
};

const regexFailureReason = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Invalid regular expression:\s*/i,
    "",
  );

const escapeRegexHint =
  'To match special characters like ( ) [ ] { } + * ? . literally, escape them with a backslash (e.g. "\\\\(") or test for them with String.includes instead.';

/** Runs host regex work on a RegExp argument, sharing its `lastIndex`, or on a pattern string compiled for the call. */
export const withHostRegex = <T>(
  arg: Value,
  method: string,
  extraFlags: string,
  work: (regex: RegExp) => T,
): T => {
  if (arg instanceof RegExpObj) return arg.use(work);
  // Anything else is a pattern string, as `new RegExp(arg)` would read it: undefined is the empty pattern.
  const source = arg === undefined ? "" : coerceToString(arg);
  return work(compilePattern(source, method, extraFlags));
};

const compilePattern = (
  source: string,
  method: string,
  extraFlags: string,
): RegExp => {
  try {
    return new RegExp(source, extraFlags);
  } catch (error) {
    throw syntaxError(
      `String.${method} received the string ${JSON.stringify(source)}, which is not a valid regular expression pattern (${regexFailureReason(error)}). ${escapeRegexHint}`,
    );
  }
};

export const matchToValue = (
  builtins: Builtins,
  match: RegExpMatchArray,
): Arr => {
  const result = new Arr(
    builtins.Array,
    Array.from(match, (group) => group),
  );
  if (match.index !== undefined) define(result, "index", match.index);
  if (match.input !== undefined) define(result, "input", match.input);
  if (match.groups)
    define(result, "groups", record(builtins.Object, match.groups));
  if (match.indices)
    define(result, "indices", indicesToValue(builtins, match.indices));
  return result;
};

export const constructRegExp = (
  builtins: Builtins,
  args: Array<Value>,
  proto: Obj = builtins.RegExp,
): RegExpObj => {
  const first = args[0];
  const pattern =
    first instanceof RegExpObj
      ? first.source
      : first === undefined
        ? ""
        : coerceToString(first);
  const flagsArg = args[1];
  if (flagsArg !== undefined && typeof flagsArg !== "string") {
    throw syntaxError(
      `RegExp flags must be a string of flag characters (e.g. "g", "gi"), not ${flagsArg === null ? "null" : typeof flagsArg}.`,
    );
  }
  const flags = flagsArg ?? (first instanceof RegExpObj ? first.flags : "");
  try {
    return new RegExpObj(proto, pattern, flags);
  } catch (error) {
    const reason = regexFailureReason(error);
    throw syntaxError(
      /flag/i.test(reason)
        ? `new RegExp(...) received invalid flags ${JSON.stringify(flags)} (${reason}). Valid flags are d, g, i, m, s, u, v, and y.`
        : `new RegExp(...) received ${JSON.stringify(pattern)}, which is not a valid regular expression pattern (${reason}). ${escapeRegexHint}`,
    );
  }
};

// RegExp constructs identically with or without new, like JS.
export const regexpGlobal = <R>(ctx: Interpreter<R>) => {
  const builtins = ctx.builtins;
  const proto = builtins.RegExp;
  const regexp = constructor(builtins, proto, {
    name: "RegExp",
    length: 2,
    call: (_, args) => constructRegExp(builtins, args),
    construct: (args, newTarget) =>
      constructRegExp(builtins, args, prototypeFrom(newTarget, proto)),
  });
  methods(builtins, regexp, [
    [
      "escape",
      1,
      (_, args) => {
        if (typeof args[0] !== "string")
          throw typeError("RegExp.escape expects a string.");
        return escapeRegExp(args[0]);
      },
    ],
  ]);

  const self = (thisValue: Value, name: string) =>
    receiver(RegExpObj, thisValue, `RegExp.prototype.${name}`);
  defineAccessor(
    proto,
    "source",
    (thisValue) => self(thisValue, "source").source,
  );
  defineAccessor(proto, "flags", (thisValue) => self(thisValue, "flags").flags);
  // One lastIndex per RegExp, so exec/test and the String methods share one counter.
  defineAccessor(
    proto,
    "lastIndex",
    (thisValue) => self(thisValue, "lastIndex").lastIndex,
    (thisValue, value) => {
      self(thisValue, "lastIndex").lastIndex = coerceToNumber(value);
    },
  );
  for (const name of flagProperties)
    defineAccessor(
      proto,
      name,
      (thisValue) => self(thisValue, name).regex[name],
    );
  const run = (name: "exec" | "test"): Method => [
    name,
    1,
    (thisValue, args) => {
      const value = self(thisValue, name);
      const input = coerceToString(args[0]);
      const matched = value.use((regex) => regex.exec(input));
      if (name === "test") return matched !== null;
      return matched === null ? null : matchToValue(builtins, matched);
    },
  ];
  methods(builtins, proto, [
    run("exec"),
    run("test"),
    ["toString", 0, (thisValue) => coerceToString(self(thisValue, "toString"))],
  ]);
  return regexp;
};

const indicesToValue = (
  builtins: Builtins,
  indices: RegExpIndicesArray,
): Arr => {
  const range = (pair: [number, number] | undefined) =>
    pair === undefined ? undefined : new Arr(builtins.Array, [...pair]);
  const result = new Arr(builtins.Array, Array.from(indices, range));
  const groups = indices.groups;
  define(
    result,
    "groups",
    groups === undefined
      ? undefined
      : record(
          builtins.Object,
          Object.fromEntries(
            Object.entries(groups).map(([key, pair]) => [key, range(pair)]),
          ),
        ),
  );
  return result;
};
