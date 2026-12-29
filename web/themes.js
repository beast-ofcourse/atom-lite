export const DEFAULT_WEB_THEME = "atom";
export const WEB_THEME_STORAGE_KEY = "atom-lite.web.theme";
export const WEB_THEME_NAME_STORAGE_KEY = "atom-lite.web.themeName";
export const WEB_THEME_MODES = ["system", "light", "dark"];

export const WEB_THEMES = [
  {
    id: "atom",
    label: "Atom",
    swatch: {
      dark: ["#212121", "#2f2f2f", "#f08a55"],
      light: ["#ffffff", "#f4f4f4", "#b4471a"],
    },
  },
  {
    id: "nord",
    label: "Nord",
    swatch: {
      dark: ["#2e3440", "#3f4551", "#88c0d0"],
      light: ["#eceff4", "#e2e5ea", "#5e81ac"],
    },
  },
  {
    id: "dracula",
    label: "Dracula",
    swatch: {
      dark: ["#282a36", "#3d3f49", "#ff79c6"],
      light: ["#fffbeb", "#f3efe0", "#644ac9"],
    },
  },
  {
    id: "monokai",
    label: "Monokai",
    swatch: {
      dark: ["#272822", "#3c3d37", "#f92672"],
      light: ["#fafafa", "#efefef", "#d6336c"],
    },
  },
  {
    id: "solarized",
    label: "Solarized",
    swatch: {
      dark: ["#002b36", "#0d3640", "#268bd2"],
      light: ["#fdf6e3", "#f4efdd", "#268bd2"],
    },
  },
  {
    id: "tokyo-night",
    label: "Tokyo Night",
    swatch: {
      dark: ["#1a1b26", "#2b2d3b", "#7aa2f7"],
      light: ["#e1e2e7", "#d8dbe5", "#2e7de9"],
    },
  },
  {
    id: "catppuccin",
    label: "Catppuccin",
    swatch: {
      dark: ["#1e1e2e", "#303042", "#89b4fa"],
      light: ["#eff1f5", "#e6e8ed", "#1e66f5"],
    },
  },
  {
    id: "gruvbox",
    label: "Gruvbox",
    swatch: {
      dark: ["#282828", "#3c3a36", "#fe8019"],
      light: ["#fbf1c7", "#f0e7bf", "#af3a03"],
    },
  },
  {
    id: "rose-pine",
    label: "Rosé Pine",
    swatch: {
      dark: ["#191724", "#2d2b39", "#c4a7e7"],
      light: ["#faf4ed", "#f1ebe7", "#907aa9"],
    },
  },
  {
    id: "kanagawa",
    label: "Kanagawa",
    swatch: {
      dark: ["#1f1f28", "#323137", "#957fb8"],
      light: ["#f2ecbc", "#e9e4b7", "#624c83"],
    },
  },
  {
    id: "everforest",
    label: "Everforest",
    swatch: {
      dark: ["#2d353b", "#3e4446", "#a7c080"],
      light: ["#fdf6e3", "#f4eedd", "#8da101"],
    },
  },
  {
    id: "one",
    label: "One",
    swatch: {
      dark: ["#282c34", "#353942", "#61afef"],
      light: ["#fafafa", "#efeff0", "#4078f2"],
    },
  },
  {
    id: "github",
    label: "GitHub",
    swatch: {
      dark: ["#0d1117", "#20242a", "#58a6ff"],
      light: ["#ffffff", "#f3f3f4", "#0969da"],
    },
  },
  {
    id: "ayu",
    label: "Ayu",
    swatch: {
      dark: ["#0b0e14", "#1d2024", "#e6b450"],
      light: ["#fafafa", "#f1f2f2", "#fa8d3e"],
    },
  },
  {
    id: "flexoki",
    label: "Flexoki",
    swatch: {
      dark: ["#100f0f", "#232221", "#da702c"],
      light: ["#fffcf0", "#f2efe4", "#bc5215"],
    },
  },
  {
    id: "material",
    label: "Material",
    swatch: {
      dark: ["#263238", "#333e47", "#82aaff"],
      light: ["#fafafa", "#f1f2f3", "#6182b8"],
    },
  },
  {
    id: "vitesse",
    label: "Vitesse",
    swatch: {
      dark: ["#121212", "#262624", "#4d9375"],
      light: ["#ffffff", "#f4f4f4", "#2e6f9e"],
    },
  },
  {
    id: "zenburn",
    label: "Zenburn",
    swatch: {
      dark: ["#3f3f3f", "#4f4f4d", "#93e0e3"],
      light: ["#f0efdf", "#e6e5d6", "#5f7f7f"],
    },
  },
  {
    id: "night-owl",
    label: "Night Owl",
    swatch: {
      dark: ["#011627", "#162a3b", "#82aaff"],
      light: ["#f0f0f0", "#e6e6e7", "#2aa298"],
    },
  },
  {
    id: "synthwave-84",
    label: "Synthwave 84",
    swatch: {
      dark: ["#262335", "#3a3748", "#ff7edb"],
      light: ["#faf0f5", "#efe5eb", "#b8007a"],
    },
  },
  {
    id: "min",
    label: "Min",
    swatch: {
      dark: ["#1f1f1f", "#333333", "#6b9bff"],
      light: ["#ffffff", "#f3f4f4", "#2f6feb"],
    },
  },
  {
    id: "papercolor",
    label: "PaperColor",
    swatch: {
      dark: ["#1c1c1c", "#2e2e2e", "#5fafd7"],
      light: ["#eeeeee", "#e5e5e5", "#0087af"],
    },
  },
  {
    id: "high-contrast",
    label: "High Contrast",
    swatch: {
      dark: ["#000000", "#1a1a1a", "#ffff00"],
      light: ["#ffffff", "#f1f1f1", "#0000af"],
    },
  },
];

const WEB_THEME_IDS = new Set(WEB_THEMES.map((theme) => theme.id));

export function isWebThemeId(value) {
  return typeof value === "string" && WEB_THEME_IDS.has(value);
}

export function isWebThemeMode(value) {
  return WEB_THEME_MODES.includes(value);
}

export function webThemeById(id) {
  return WEB_THEMES.find((theme) => theme.id === id);
}
