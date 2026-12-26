import {
  backgroundAnsi,
  foregroundAnsi,
  getTerminalColorMode,
  mixColors,
  parseColor,
  type TextAttributes,
} from "@earendil-works/pi-tui";

export type ThemeMode = "dark" | "light" | "ansi";

export const THEME_TOKENS = [
  "text",
  "user",
  "dim",
  "accent",
  "success",
  "warning",
  "error",
  "border",
  "selection",
  "status",
  "banner",
  "heading",
  "link",
  "code",
  "quote",
  "diffAdded",
  "diffRemoved",
  "diffContext",
  "approval",
] as const;

export type ThemeToken = (typeof THEME_TOKENS)[number];

export type ThemeStyle = (text: string) => string;

/**
 * A colour understood by pi-tui (`#rrggbb`, `oklch(...)`, `okhsl(...)`, or an
 * ANSI index), or `default` to keep the terminal's foreground.
 */
export type ThemeColor = string | number | "default";

export type ThemeSurface = string | number;

export type ThemeBackground =
  "toolPending" | "toolSuccess" | "toolError" | "diffAdded" | "diffRemoved";

export type ThemeBackgrounds = Record<ThemeBackground, string>;

export interface ThemeSurfaceColors {
  readonly toolPending: ThemeSurface;
  readonly toolSuccess: ThemeSurface;
  readonly toolError: ThemeSurface;
  readonly diffAdded: ThemeSurface;
  readonly diffRemoved: ThemeSurface;
}

export interface Theme {
  /** Stable name recorded in config (never "auto"; auto resolves to dark/light). */
  readonly id: string;
  readonly label: string;
  readonly description: string;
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

interface ThemeSpecBase {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

export interface PaletteThemeSpec extends ThemeSpecBase {
  readonly mode: "dark" | "light";
  readonly colors: Record<ThemeToken, ThemeColor>;
  readonly surfaces: ThemeSurfaceColors;
  readonly styles?: Partial<Record<ThemeToken, TextAttributes>>;
  readonly diffTint?: number;
}

export interface AnsiThemeSpec extends ThemeSpecBase {
  readonly mode: "ansi";
}

export type ThemeSpec = PaletteThemeSpec | AnsiThemeSpec;

const RESET = "\x1b[0m";
const DIFF_TINT = 0.2;
const identity: ThemeStyle = (text) => text;

const ATTRIBUTE_CODES: Record<keyof TextAttributes, number> = {
  bold: 1,
  dim: 2,
  italic: 3,
  underline: 4,
  inverse: 7,
  strikethrough: 9,
};

const TOKEN_ATTRIBUTES: Partial<Record<ThemeToken, TextAttributes>> = {
  banner: { bold: true },
  dim: { dim: true },
  heading: { bold: true },
  link: { underline: true },
  quote: { italic: true },
  selection: { inverse: true },
};

const EMPTY_BACKGROUNDS: ThemeBackgrounds = {
  toolPending: "",
  toolSuccess: "",
  toolError: "",
  diffAdded: "",
  diffRemoved: "",
};

function attributeCodes(attributes: TextAttributes): number[] {
  return (
    Object.entries(attributes) as [keyof TextAttributes, boolean | undefined][]
  )
    .filter(([, enabled]) => enabled)
    .map(([name]) => ATTRIBUTE_CODES[name]);
}

function tokenStyle(color: ThemeColor, attributes: TextAttributes): ThemeStyle {
  const codes = attributeCodes(attributes);
  if (codes.length === 0 && color === "default") return identity;
  let prefix: string | undefined;
  return (text) => {
    if (!text) return text;
    prefix ??=
      (codes.length > 0 ? `\x1b[${codes.join(";")}m` : "") +
      (color === "default"
        ? ""
        : foregroundAnsi(parseColor(color), getTerminalColorMode()));
    return `${prefix}${text}${RESET}`;
  };
}

function validateColor(themeId: string, name: string, color: ThemeColor): void {
  try {
    if (color !== "default") parseColor(color);
  } catch {
    throw new Error(
      `theme "${themeId}": invalid color for ${name}: ${String(color)}`,
    );
  }
}

function themeBackgrounds(spec: PaletteThemeSpec): ThemeBackgrounds {
  const colorMode = getTerminalColorMode();
  const surface = (value: ThemeSurface): string =>
    backgroundAnsi(parseColor(value), colorMode);
  const tint = (base: ThemeSurface, hue: ThemeSurface): string =>
    backgroundAnsi(
      mixColors(
        parseColor(base),
        parseColor(hue),
        spec.diffTint ?? DIFF_TINT,
        "srgb",
      ),
      colorMode,
    );
  return {
    toolPending: surface(spec.surfaces.toolPending),
    toolSuccess: surface(spec.surfaces.toolSuccess),
    toolError: surface(spec.surfaces.toolError),
    diffAdded: tint(spec.surfaces.toolSuccess, spec.surfaces.diffAdded),
    diffRemoved: tint(spec.surfaces.toolError, spec.surfaces.diffRemoved),
  };
}

export function defineTheme(spec: ThemeSpec): Theme {
  if (spec.mode === "ansi") {
    const tokens = Object.fromEntries(
      THEME_TOKENS.map((token) => [token, identity]),
    ) as Record<ThemeToken, ThemeStyle>;
    return {
      id: spec.id,
      label: spec.label,
      description: spec.description,
      mode: spec.mode,
      tokens,
      backgrounds: EMPTY_BACKGROUNDS,
    };
  }

  for (const token of THEME_TOKENS) {
    const color = spec.colors[token];
    if (color === undefined) {
      throw new Error(`theme "${spec.id}": missing color for ${token}`);
    }
    validateColor(spec.id, token, color);
  }
  for (const [name, color] of Object.entries(spec.surfaces)) {
    validateColor(spec.id, name, color);
  }

  const tokens = Object.fromEntries(
    THEME_TOKENS.map((token) => {
      const attributes: TextAttributes = {
        ...TOKEN_ATTRIBUTES[token],
        ...spec.styles?.[token],
      };
      return [token, tokenStyle(spec.colors[token], attributes)];
    }),
  ) as Record<ThemeToken, ThemeStyle>;

  let backgrounds: ThemeBackgrounds | undefined;
  return {
    id: spec.id,
    label: spec.label,
    description: spec.description,
    mode: spec.mode,
    tokens,
    get backgrounds() {
      return (backgrounds ??= themeBackgrounds(spec));
    },
  };
}
