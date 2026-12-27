import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_WEB_THEME,
  WEB_THEME_MODES,
  WEB_THEMES,
  isWebThemeId,
  isWebThemeMode,
  webThemeById,
} from "../../web/themes.js";

const themesCss = readFileSync(
  new URL("../../web/themes.css", import.meta.url),
  "utf8",
);
const indexHtml = readFileSync(
  new URL("../../web/index.html", import.meta.url),
  "utf8",
);
const appJs = readFileSync(
  new URL("../../web/app.js", import.meta.url),
  "utf8",
);

const REQUIRED_PRIMITIVES = [
  "--bg",
  "--sidebar-bg",
  "--surface",
  "--user-bubble",
  "--composer-bg",
  "--hover",
  "--active",
  "--text",
  "--text-dim",
  "--text-faint",
  "--link",
  "--focus",
  "--send-bg",
  "--send-fg",
  "--send-disabled",
  "--danger",
  "--warn",
  "--ok",
  "--code-bg",
  "--code-head",
];

function parseBlocks(css) {
  const blocks = new Map();
  const pattern =
    /:root\[data-theme="(dark|light)"\]\[data-theme-name="([^"]+)"\]\s*\{([^}]*)\}/g;
  for (const match of css.matchAll(pattern)) {
    const [, mode, id, body] = match;
    const tokens = Object.fromEntries(
      [...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((token) => [
        token[1],
        token[2].trim(),
      ]),
    );
    blocks.set(`${mode}:${id}`, tokens);
  }
  return blocks;
}

function hexToRgb(hex) {
  const value = hex.replace("#", "");
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test("registry lists 23 unique themes with Atom as the default", () => {
  assert.equal(WEB_THEMES.length, 23);
  const ids = WEB_THEMES.map((theme) => theme.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(DEFAULT_WEB_THEME, "atom");
  assert.ok(isWebThemeId("atom"));
  assert.ok(isWebThemeId("high-contrast"));
  assert.equal(isWebThemeId("unknown"), false);
  assert.equal(isWebThemeId(undefined), false);
  assert.deepEqual(WEB_THEME_MODES, ["system", "light", "dark"]);
  assert.equal(isWebThemeMode("system"), true);
  assert.equal(isWebThemeMode("light"), true);
  assert.equal(isWebThemeMode("dark"), true);
  assert.equal(isWebThemeMode("nord"), false);
  assert.equal(webThemeById("nord")?.label, "Nord");
  for (const theme of WEB_THEMES) {
    assert.ok(theme.label.length > 0, theme.id);
    assert.equal(theme.swatch.dark.length, 3, theme.id);
    assert.equal(theme.swatch.light.length, 3, theme.id);
  }
});

test("every non-default theme defines dark and light primitive tokens", () => {
  const blocks = parseBlocks(themesCss);
  const nonDefault = WEB_THEMES.filter(
    (theme) => theme.id !== DEFAULT_WEB_THEME,
  );
  assert.equal(blocks.size, nonDefault.length * 2);
  for (const theme of nonDefault) {
    for (const mode of ["dark", "light"]) {
      const tokens = blocks.get(`${mode}:${theme.id}`);
      assert.ok(tokens, `missing ${mode} block for ${theme.id}`);
      for (const name of REQUIRED_PRIMITIVES) {
        assert.ok(tokens[name], `${theme.id} ${mode} missing ${name}`);
      }
      assert.equal(tokens["--bg"], theme.swatch[mode][0], theme.id);
      assert.equal(tokens["--surface"], theme.swatch[mode][1], theme.id);
    }
  }
});

test("there are no orphan theme blocks", () => {
  for (const key of parseBlocks(themesCss).keys()) {
    const id = key.split(":")[1];
    assert.ok(isWebThemeId(id), key);
    assert.notEqual(id, DEFAULT_WEB_THEME, key);
  }
});

test("every theme clears WCAG AA contrast for text and status tokens", () => {
  const blocks = parseBlocks(themesCss);
  for (const theme of WEB_THEMES) {
    if (theme.id === DEFAULT_WEB_THEME) continue;
    for (const mode of ["dark", "light"]) {
      const tokens = blocks.get(`${mode}:${theme.id}`);
      const bg = tokens["--bg"];
      for (const name of [
        "--text",
        "--text-dim",
        "--text-faint",
        "--link",
        "--focus",
        "--ok",
        "--warn",
        "--danger",
      ]) {
        const ratio = contrast(tokens[name], bg);
        assert.ok(
          ratio >= 4.5,
          `${theme.id} ${mode} ${name} contrast ${ratio.toFixed(2)}`,
        );
      }
      assert.ok(
        contrast(tokens["--send-fg"], tokens["--send-bg"]) >= 4.5,
        `${theme.id} ${mode} send contrast`,
      );
    }
  }
});

test("every TUI theme maps onto a registered web theme", async () => {
  const { themes } = await import("../../dist/cli/theme.js");
  const { webThemeNameFor } = await import("../../dist/web/server.js");
  const reached = new Set();
  for (const theme of themes) {
    const family = webThemeNameFor(theme.id);
    assert.ok(isWebThemeId(family), `${theme.id} -> ${family}`);
    reached.add(family);
  }
  assert.equal(reached.size, WEB_THEMES.length);
});

test("settings owns mode and theme; the /theme command and footer toggle are gone", () => {
  assert.match(indexHtml, /href="\/themes\.css"/);
  assert.ok(indexHtml.includes('data-theme-name="__ATOM_LITE_THEME_NAME__"'));
  assert.ok(indexHtml.includes('id="mode-control"'));
  assert.ok(indexHtml.includes('id="theme-grid"'));
  assert.ok(!indexHtml.includes('id="theme-toggle"'));
  assert.ok(!indexHtml.includes('id="theme-menu"'));
  assert.ok(appJs.includes('from "./themes.js"'));
  assert.ok(appJs.includes("function applyThemeName"));
  assert.ok(!appJs.includes('name: "theme"'));
});
