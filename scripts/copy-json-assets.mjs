import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const srcDir = join(root, "src");
const distDir = join(root, "dist");

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(path);
    } else if (entry.name.endsWith(".json")) {
      const dest = join(distDir, relative(srcDir, path));
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(path, dest);
    }
  }
}

walk(srcDir);
