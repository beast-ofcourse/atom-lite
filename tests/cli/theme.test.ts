import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  ansiTheme,
  darkTheme,
  detectColorScheme,
  isNoColorEnabled,
  lightTheme,
  resolveTheme,
  resolveThemeName,
  themeLabel,
  themeNames,
  themes,
  THEME_TOKENS,
} from "../../dist/cli/theme.js";
import { Banner } from "../../dist/cli/banner.js";

test("theme registry exposes every definition plus the auto sentinel", () => {
  const ids = themes.map((theme) => theme.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(themeNames(), ["auto", ...ids]);
  for (const expected of [
    "dark",
    "light",
    "ansi",
    "dracula",
    "monokai",
    "nord",
    "solarized",
    "tokyo-night",
    "catppuccin-mocha",
    "gruvbox-dark",
    "rose-pine",
    "kanagawa",
    "everforest-dark",
    "one-dark",
    "catppuccin-latte",
    "gruvbox-light",
    "github-light",
    "rose-pine-dawn",
    "one-light",
    "high-contrast-dark",
    "high-contrast-light",
  ]) {
    assert.ok(ids.includes(expected), `missing theme ${expected}`);
  }
});

test("every theme resolves to itself and defines every token", () => {
  for (const theme of themes) {
    assert.equal(resolveTheme(theme.id, { env: {} }).id, theme.id);
    assert.equal(resolveThemeName(theme.id, { env: {} }), theme.id);
    assert.ok(theme.label.length > 0, `${theme.id}: missing label`);
    assert.ok(theme.description.length > 0, `${theme.id}: missing description`);
    assert.ok(
      ["dark", "light", "ansi"].includes(theme.mode),
      `${theme.id}: invalid mode`,
    );
    for (const token of THEME_TOKENS) {
      assert.equal(
        typeof theme.tokens[token],
        "function",
        `${theme.id}: ${token}`,
      );
      assert.equal(
        stripTerminalSequences(theme.tokens[token]("hello")),
        "hello",
        `${theme.id}: ${token}`,
      );
    }
  }
});

test("semantic tokens render text and differ between dark and light", () => {
  for (const theme of [darkTheme, lightTheme]) {
    assert.equal(stripTerminalSequences(theme.tokens.accent("hello")), "hello");
  }
  assert.notEqual(darkTheme.tokens.accent("x"), lightTheme.tokens.accent("x"));
});

test("resolveTheme maps built-ins and defaults unknown names to dark", () => {
  assert.equal(resolveTheme("dark", { env: {} }).id, "dark");
  assert.equal(resolveTheme("light", { env: {} }).id, "light");
  assert.equal(resolveTheme("ansi", { env: {} }).id, "ansi");
  assert.equal(resolveTheme("does-not-exist", { env: {} }).id, "dark");
});

test("NO_COLOR and --no-color force the no-colour theme", () => {
  assert.equal(isNoColorEnabled({ NO_COLOR: "1" }), true);
  assert.equal(isNoColorEnabled({ NO_COLOR: "" }), false);
  assert.equal(resolveTheme("dark", { env: { NO_COLOR: "1" } }).id, "ansi");
  assert.equal(resolveTheme("light", { noColor: true }).id, "ansi");
  assert.equal(resolveThemeName("dark", { noColor: true }), "ansi");
});

test("auto detects the background from COLORFGBG then defaults to dark", () => {
  assert.equal(detectColorScheme({ COLORFGBG: "15;0" }), "dark");
  assert.equal(detectColorScheme({ COLORFGBG: "0;15" }), "light");
  assert.equal(detectColorScheme({ COLORFGBG: "0;7" }), "light");
  assert.equal(detectColorScheme({ COLORFGBG: "bogus" }), undefined);
  assert.equal(detectColorScheme({}), undefined);

  assert.equal(resolveTheme("auto", { env: {} }).id, "dark");
  assert.equal(
    resolveTheme("auto", { env: { COLORFGBG: "0;15" } }).id,
    "light",
  );
  assert.equal(
    resolveTheme("auto", { env: { COLORFGBG: "15;0" }, scheme: "light" }).id,
    "light",
  );
});

test("every themed palette exposes tool surfaces and diff tints", () => {
  for (const theme of themes) {
    if (theme.mode === "ansi") {
      for (const value of Object.values(theme.backgrounds)) {
        assert.equal(value, "");
      }
      continue;
    }
    const backgrounds = theme.backgrounds;
    for (const value of Object.values(backgrounds)) {
      assert.ok(value.startsWith("\x1b[48;"), `${theme.id}: ${value}`);
    }
    assert.notEqual(backgrounds.diffAdded, backgrounds.diffRemoved);
  }
  assert.notEqual(
    darkTheme.backgrounds.toolSuccess,
    lightTheme.backgrounds.toolSuccess,
  );
});

test("theme labels include mode metadata", () => {
  assert.equal(themeLabel("auto"), "auto (detect)");
  assert.equal(themeLabel("ansi"), "ansi (no colour)");
  assert.match(themeLabel("nord"), /Nord · dark/);
  assert.match(themeLabel("solarized"), /Solarized Light · light/);
});

test("no-colour tokens and banner emit no escape sequences", () => {
  assert.equal(ansiTheme.tokens.banner("atom"), "atom");
  const rows = new Banner(ansiTheme).render(80);
  for (const row of rows) {
    assert.equal(stripTerminalSequences(row), row);
  }
});
