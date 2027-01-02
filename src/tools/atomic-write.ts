import { randomBytes } from "node:crypto";
import { chmod, rename, stat, unlink, writeFile } from "node:fs/promises";

/** Atomically replace `target` while preserving an existing file's mode. */
export async function replaceFileAtomically(
  target: string,
  data: Buffer | string,
): Promise<void> {
  let mode: number | undefined;
  try {
    mode = (await stat(target)).mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmp = `${target}.tmp-${suffix}`;
  try {
    await writeFile(tmp, data, mode === undefined ? undefined : { mode });
    if (mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}
