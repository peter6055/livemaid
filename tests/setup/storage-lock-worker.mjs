// Test worker: exercises the REAL `src/lib/api/storageFsLock.ts` implementation from a separate
// process. The lock module is dependency-free, so it is transpiled with the already-installed
// TypeScript and imported as ESM. This is not a fake mutex.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const sourceUrl = new URL("../../src/lib/api/storageFsLock.ts", import.meta.url);
const source = readFileSync(sourceUrl, "utf8");
const output = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const emitDir = mkdtempSync(join(tmpdir(), "livemaid-lock-worker-"));
const emitFile = join(emitDir, "storageFsLock.mjs");
writeFileSync(emitFile, output, "utf8");
const lock = await import(pathToFileURL(emitFile).href);

const [mode, dataDir, a, b] = process.argv.slice(2);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(file) {
  while (!existsSync(file)) await sleep(25);
}

try {
  if (mode === "hold") {
    await lock.withFsStoreLock(dataDir, async () => {
      writeFileSync(a, "acquired");
      await waitFor(b);
    });
    process.exit(0);
  }

  if (mode === "crash") {
    await lock.withFsStoreLock(dataDir, async () => {
      // Simulate a crash after admission: leave the durable lock behind and exit.
      process.exit(0);
    });
  }

  if (mode === "try") {
    try {
      await lock.withFsStoreLock(dataDir, async () => {});
      console.log(JSON.stringify({ ok: true }));
      process.exit(0);
    } catch (error) {
      console.log(JSON.stringify({ ok: false, name: error.name, code: error.code }));
      process.exit(0);
    }
  }

  console.error(`unknown mode: ${mode}`);
  process.exit(2);
} catch (error) {
  console.error(JSON.stringify({ ok: false, name: error.name, message: error.message }));
  process.exit(1);
}
