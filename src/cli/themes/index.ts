import type { Theme, ThemeOptions } from "./define.js";
import ansi from "./ansi.js";
import ayuDark from "./ayu-dark.js";
import ayuLight from "./ayu-light.js";
import catppuccinLatte from "./catppuccin-latte.js";
import catppuccinMocha from "./catppuccin-mocha.js";
import dark from "./dark.js";
import dracula from "./dracula.js";
import everforestDark from "./everforest-dark.js";
import flexokiDark from "./flexoki-dark.js";
import flexokiLight from "./flexoki-light.js";
import githubDark from "./github-dark.js";
import githubLight from "./github-light.js";
import gruvboxDark from "./gruvbox-dark.js";
import gruvboxLight from "./gruvbox-light.js";
import highContrastDark from "./high-contrast-dark.js";
import highContrastLight from "./high-contrast-light.js";
import kanagawa from "./kanagawa.js";
import light from "./light.js";
import materialDark from "./material-dark.js";
import materialLight from "./material-light.js";
import minLight from "./min-light.js";
import monokai from "./monokai.js";
import nightOwl from "./night-owl.js";
import nord from "./nord.js";
import nordLight from "./nord-light.js";
import oneDark from "./one-dark.js";
import oneLight from "./one-light.js";
import papercolorLight from "./papercolor-light.js";
import rosePine from "./rose-pine.js";
import rosePineDawn from "./rose-pine-dawn.js";
import solarized from "./solarized.js";
import solarizedDark from "./solarized-dark.js";
import synthwave84 from "./synthwave-84.js";
import tokyoNight from "./tokyo-night.js";
import vitesseLight from "./vitesse-light.js";
import zenburn from "./zenburn.js";

export const themes: readonly Theme[] = [
  dark,
  light,
  ansi,
  dracula,
  monokai,
  nord,
  solarized,
  tokyoNight,
  catppuccinMocha,
  gruvboxDark,
  rosePine,
  kanagawa,
  everforestDark,
  oneDark,
  catppuccinLatte,
  gruvboxLight,
  githubLight,
  rosePineDawn,
  oneLight,
  highContrastDark,
  highContrastLight,
  ayuDark,
  ayuLight,
  flexokiDark,
  flexokiLight,
  githubDark,
  materialDark,
  materialLight,
  minLight,
  nightOwl,
  nordLight,
  papercolorLight,
  solarizedDark,
  synthwave84,
  vitesseLight,
  zenburn,
];

const themeById = new Map(themes.map((theme) => [theme.id, theme]));

export const darkTheme = dark;
export const lightTheme = light;
export const ansiTheme = ansi;
export const draculaTheme = dracula;
export const monokaiTheme = monokai;
export const nordTheme = nord;
export const solarizedTheme = solarized;

/** Names shown in the /theme picker, including the auto sentinel. */
export function themeNames(): string[] {
  return ["auto", ...themes.map((theme) => theme.id)];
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
): string {
  if (options.noColor || isNoColorEnabled(options.env)) return "ansi";
  if (name === "auto") {
    const scheme = options.scheme ?? detectColorScheme(options.env) ?? "dark";
    return themeById.has(scheme) ? scheme : "dark";
  }
  return themeById.has(name) ? name : "dark";
}

export function resolveTheme(name: string, options: ThemeOptions = {}): Theme {
  return themeById.get(resolveThemeName(name, options)) ?? darkTheme;
}

/** Human-readable label for a configured theme name. */
export function themeLabel(name: string): string {
  if (name === "auto") return "auto (detect)";
  if (name === "ansi") return "ansi (no colour)";
  const theme = themeById.get(name);
  return theme ? `${theme.label} · ${theme.mode}` : name;
}
