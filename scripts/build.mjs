import path from "node:path";
import { spawn } from "node:child_process";
import { resolveVersion } from "./resolve-version.mjs";

const version = resolveVersion();
const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");

console.log(`[build] Baking version "${version}" into NEXT_PUBLIC_APP_VERSION`);

function runBuild() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [nextBin, "build"], {
      stdio: ["inherit", "pipe", "pipe"],
      env: {
        ...process.env,
        NEXT_PUBLIC_APP_VERSION: version,
      },
    });
    let stderr = "";
    child.stdout.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on("close", (status) => resolve({ status: status ?? 1, stderr }));
  });
}

let result = await runBuild();

// `next build` copies the traced file list into `.next/standalone`, and the middleware trace
// includes the live data dir. A dev server on the same checkout creates and removes short-lived
// store lock files, so a copy can race an unlink (ENOENT in copyfile) and fail an otherwise
// clean build. Retry only that signature; real build errors still fail.
if (result.status !== 0 && /copyfile/.test(result.stderr) && /ENOENT/.test(result.stderr)) {
  console.warn("[build] standalone copy raced a live file; rebuilding once");
  result = await runBuild();
}

process.exit(result.status);
