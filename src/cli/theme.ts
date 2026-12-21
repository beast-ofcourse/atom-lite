/**
 * Semantic theme tokens for the TUI.
 *
 * Components ask for a token (for example `theme.dim`) instead of hardcoding
 * ANSI escapes. That keeps the light, dark, and no-colour variants consistent
 * and makes the choice testable without asserting on raw escape sequences.
 */

import {
  backgroundAnsi,
  getTerminalColorMode,
  mixColors,
  parseColor,
  type MarkdownTheme,
} from "@earendil-works/pi-tui";

export type ThemeMode =
  "dark" | "light" | "ansi" | "dracula" | "monokai" | "nord" | "solarized";

export type ThemeToken =
  | "text"
  | "user"
  | "dim"
  | "accent"
  | "success"
  | "warning"
  | "error"
  | "border"
  | "selection"
  | "status"
  | "banner"
  | "heading"
  | "link"
  | "code"
  | "quote"
  | "diffAdded"
  | "diffRemoved"
  | "diffContext"
  | "approval";

export type ThemeStyle = (text: string) => string;

/**
 * Background surfaces as raw SGR sequences. The no-colour theme leaves every
 * entry empty so the terminal renders its own colours.
 */
export type ThemeBackground =
  "toolPending" | "toolSuccess" | "toolError" | "diffAdded" | "diffRemoved";

export type ThemeBackgrounds = Record<ThemeBackground, string>;

export interface Theme {
  /** Name recorded in config (never "auto"; auto resolves to dark/light). */
  readonly name: ThemeMode;
  readonly mode: ThemeMode;
  readonly tokens: Record<ThemeToken, ThemeStyle>;
  readonly backgrounds: ThemeBackgrounds;
}

export interface ThemeOptions {
  /** CLI --no-color or a caller-forced no-colour session. */
  noColor?: boolean;
  /** Environment to inspect for NO_COLOR and COLORFGBG. */
  env?: NodeJS.ProcessEnv;
  /** A colour-scheme report from the terminal, when available. */
  scheme?: "dark" | "light";
}

const RESET = "\x1b[0m";

function sgr(params: string): ThemeStyle {
  return (text) => (text ? `\x1b[${params}m${text}${RESET}` : text);
}

const identity: ThemeStyle = (text) => text;

function tokens(
  overrides: Partial<Record<ThemeToken, ThemeStyle>>,
): Record<ThemeToken, ThemeStyle> {
  const base: Record<ThemeToken, ThemeStyle> = {
    text: identity,
    user: sgr("34"),
    dim: sgr("2"),
    accent: sgr("36"),
    success: sgr("32"),
    warning: sgr("33"),
    error: sgr("31"),
    border: sgr("90"),
    selection: sgr("7"),
    status: sgr("2"),
    banner: sgr("1;31"),
    heading: sgr("1"),
    link: sgr("4;36"),
    code: sgr("36"),
    quote: sgr("2;3"),
    diffAdded: sgr("32"),
    diffRemoved: sgr("31"),
    diffContext: sgr("90"),
    approval: sgr("33"),
  };
  return { ...base, ...overrides };
}

/**
 * Tool-box surfaces matching pi's dark and light themes. Diff rows blend a
 * fifth of the diff hue over the surface that carries them, so added and
 * removed lines read as a tint instead of a saturated wash.
 */
const DARK_TOOL_COLORS = {
  pending: "#34383a",
  success: "#254131",
  error: "#5b282a",
  added: "#68b78d",
  removed: "#ea7f81",
};

const LIGHT_TOOL_COLORS = {
  pending: "#e4e5e6",
  success: "#dee9e1",
  error: "#eee2e1",
  added: "#337e58",
  removed: "#c8253d",
};

const DIFF_TINT = 0.2;

const EMPTY_BACKGROUNDS: ThemeBackgrounds = {
  toolPending: "",
  toolSuccess: "",
  toolError: "",
  diffAdded: "",
  diffRemoved: "",
};

const backgroundCache = new Map<ThemeMode, ThemeBackgrounds>();

/**
 * Resolved lazily: querying terminal capabilities spawns tmux in a tmux
 * session, so non-TUI commands never pay for it.
 */
function themeBackgrounds(mode: ThemeMode): ThemeBackgrounds {
  const cached = backgroundCache.get(mode);
  if (cached) return cached;
  if (mode === "ansi") return EMPTY_BACKGROUNDS;
  const colors =
    mode === "light" || mode === "solarized"
      ? LIGHT_TOOL_COLORS
      : DARK_TOOL_COLORS;
  const colorMode = getTerminalColorMode();
  const surface = (value: string): string =>
    backgroundAnsi(parseColor(value), colorMode);
  const tint = (base: string, hue: string): string =>
    backgroundAnsi(
      mixColors(parseColor(base), parseColor(hue), DIFF_TINT, "srgb"),
      colorMode,
    );
  const backgrounds: ThemeBackgrounds = {
    toolPending: surface(colors.pending),
    toolSuccess: surface(colors.success),
    toolError: surface(colors.error),
    diffAdded: tint(colors.success, colors.added),
    diffRemoved: tint(colors.error, colors.removed),
  };
  backgroundCache.set(mode, backgrounds);
  return backgrounds;
}

function themed(
  name: ThemeMode,
  mode: ThemeMode,
  tokenStyles: Record<ThemeToken, ThemeStyle>,
): Theme {
  let resolved: ThemeBackgrounds | undefined;
  return {
    name,
    mode,
    tokens: tokenStyles,
    get backgrounds() {
      return (resolved ??= themeBackgrounds(mode));
    },
  };
}

export const darkTheme: Theme = themed("dark", "dark", tokens({}));

/**
 * Dark variants for foreground colours. Standard-bright colours wash out on a
 * light background, so this theme deliberately sticks to the 30-37/90 range.
 */
export const lightTheme: Theme = themed(
  "light",
  "light",
  tokens({
    accent: sgr("34"),
    border: sgr("90"),
    status: sgr("90"),
    banner: sgr("1;35"),
    link: sgr("4;34"),
    code: sgr("34"),
    quote: sgr("3"),
  }),
);

/** Markdown styling for a theme; kept next to the token registry it reads. */
export function markdownThemeFor(theme: Theme): MarkdownTheme {
  const bold = (text: string) => `\x1b[1m${text}\x1b[0m`;
  const italic = (text: string) => `\x1b[3m${text}\x1b[0m`;
  const underline = (text: string) => `\x1b[4m${text}\x1b[0m`;
  const strikethrough = (text: string) => `\x1b[9m${text}\x1b[0m`;
  return {
    heading: theme.tokens.heading,
    link: theme.tokens.link,
    linkUrl: theme.tokens.dim,
    code: theme.tokens.code,
    codeBlock: theme.tokens.code,
    codeBlockBorder: theme.tokens.border,
    quote: theme.tokens.quote,
    quoteBorder: theme.tokens.border,
    hr: theme.tokens.dim,
    listBullet: theme.tokens.accent,
    bold,
    italic,
    strikethrough,
    underline,
    codeBlockIndent: "  ",
  };
}

export const draculaTheme: Theme = themed(
  "dracula",
  "dark",
  tokens({
    accent: sgr("35"),
    border: sgr("95"),
    link: sgr("4;35"),
    code: sgr("35"),
    banner: sgr("1;35"),
    quote: sgr("3;35"),
  }),
);

export const monokaiTheme: Theme = themed(
  "monokai",
  "dark",
  tokens({
    accent: sgr("33"),
    success: sgr("32"),
    warning: sgr("33"),
    error: sgr("31"),
    link: sgr("4;33"),
    code: sgr("33"),
    banner: sgr("1;33"),
  }),
);

export const nordTheme: Theme = themed(
  "nord",
  "dark",
  tokens({
    accent: sgr("36"),
    success: sgr("32"),
    border: sgr("94"),
    link: sgr("4;36"),
    code: sgr("36"),
    banner: sgr("1;36"),
    quote: sgr("2;36"),
  }),
);

export const solarizedTheme: Theme = themed(
  "solarized",
  "light",
  tokens({
    accent: sgr("34"),
    success: sgr("32"),
    warning: sgr("33"),
    error: sgr("31"),
    border: sgr("90"),
    status: sgr("90"),
    link: sgr("4;34"),
    code: sgr("34"),
    quote: sgr("3"),
    banner: sgr("1;34"),
  }),
);

/** Terminal-palette/no-colour theme: every token is the identity function. */
export const ansiTheme: Theme = themed(
  "ansi",
  "ansi",
  tokens({
    text: identity,
    user: identity,
    dim: identity,
    accent: identity,
    success: identity,
    warning: identity,
    error: identity,
    border: identity,
    selection: identity,
    status: identity,
    banner: identity,
    heading: identity,
    link: identity,
    code: identity,
    quote: identity,
    diffAdded: identity,
    diffRemoved: identity,
    diffContext: identity,
    approval: identity,
  }),
);

/** Names shown in the /theme picker, including the auto sentinel. */
export function themeNames(): string[] {
  return [
    "auto",
    "dark",
    "light",
    "ansi",
    "dracula",
    "monokai",
    "nord",
    "solarized",
  ];
}

/** NO_COLOR is honoured when it is present and non-empty (per no-color.org). */
export function isNoColorEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0;
}

/**
 * Best-effort background detection from COLORFGBG. The final field is the
 * background palette index: 7 (white) and 9-15 (bright) are light, the rest
 * are dark.
 */
export function detectColorScheme(
  env: NodeJS.ProcessEnv = process.env,
): "dark" | "light" | undefined {
  const raw = env.COLORFGBG;
  if (!raw) return undefined;
  const fields = raw.split(";").filter((part) => part.length > 0);
  const background = Number.parseInt(fields[fields.length - 1] ?? "", 10);
  if (!Number.isFinite(background)) return undefined;
  return background === 7 || background >= 9 ? "light" : "dark";
}

export function resolveThemeName(
  name: string,
  options: ThemeOptions = {},
): "dark" | "light" | "ansi" | "dracula" | "monokai" | "nord" | "solarized" {
  if (options.noColor || isNoColorEnabled(options.env)) return "ansi";
  if (name === "ansi") return "ansi";
  if (name === "light" || name === "solarized")
    return name as "light" | "solarized";
  if (
    name === "dark" ||
    name === "dracula" ||
    name === "monokai" ||
    name === "nord"
  )
    return name as "dark" | "dracula" | "monokai" | "nord";
  // Unknown custom names are not loadable yet; keep the safe default.
  if (name !== "auto") return "dark";
  return options.scheme ?? detectColorScheme(options.env) ?? "dark";
}

export function resolveTheme(name: string, options: ThemeOptions = {}): Theme {
  const resolved = resolveThemeName(name, options);
  if (resolved === "light") return lightTheme;
  if (resolved === "ansi") return ansiTheme;
  if (resolved === "dracula") return draculaTheme;
  if (resolved === "monokai") return monokaiTheme;
  if (resolved === "nord") return nordTheme;
  if (resolved === "solarized") return solarizedTheme;
  return darkTheme;
}

/** Human-readable label for a configured theme name. */
export function themeLabel(name: string): string {
  if (name === "auto") return "auto (detect)";
  if (name === "ansi") return "ansi (no colour)";
  return name;
}
