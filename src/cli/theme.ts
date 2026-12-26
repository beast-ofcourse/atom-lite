/**
 * Semantic theme tokens for the TUI.
 *
 * Components ask for a token (for example `theme.dim`) instead of hardcoding
 * ANSI escapes. That keeps the light, dark, and no-colour variants consistent
 * and makes the choice testable without asserting on raw escape sequences.
 */

import type { MarkdownTheme } from "@earendil-works/pi-tui";
import type { Theme } from "./themes/define.js";

export {
  THEME_TOKENS,
  defineTheme,
  type Theme,
  type ThemeBackground,
  type ThemeBackgrounds,
  type ThemeColor,
  type ThemeMode,
  type ThemeOptions,
  type ThemeSpec,
  type ThemeStyle,
  type ThemeSurface,
  type ThemeSurfaceColors,
  type ThemeToken,
} from "./themes/define.js";

export {
  ansiTheme,
  darkTheme,
  detectColorScheme,
  draculaTheme,
  isNoColorEnabled,
  lightTheme,
  monokaiTheme,
  nordTheme,
  resolveTheme,
  resolveThemeName,
  solarizedTheme,
  themeLabel,
  themeNames,
  themes,
} from "./themes/index.js";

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
