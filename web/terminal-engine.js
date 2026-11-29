// ghostty-web 0.4.0 is pinned because the published ESM build already exposes Ghostty.load(), Terminal and FitAddon,
// with the WASM embedded as a data URL. It matches the reference contract, so neither a git pin nor a vendored build is needed.

const ENTRY = "dist/ghostty-web.js";

let shared;

function engineUrl(subpath, token) {
  return `/engine/ghostty-web/${subpath}?token=${encodeURIComponent(token)}`;
}

export function loadTerminalEngine(token) {
  if (!shared) {
    shared = import(engineUrl(ENTRY, token))
      .then(async (mod) => ({ mod, ghostty: await mod.Ghostty.load() }))
      .catch((error) => {
        shared = undefined;
        throw error;
      });
  }
  return shared;
}
