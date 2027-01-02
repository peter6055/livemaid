#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// Validates the Windows batch-argument injection fixes for cross-spawn
// (GHSA-ghv9-86vm-4v8m / GHSA-w3gc-668g-rf8f / GHSA-m6qr-m48x-3xhh).
// Checks the patched root copy and the Next.js embedded copy.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("module");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));
const IS_WINDOWS = process.platform === "win32";
const SPAWN_TIMEOUT_MS = 5000;
const NEXT_SOURCE_RELATIVE = "node_modules/next/dist/compiled/cross-spawn/index.js";
const COPY_ROOT = "root-cross-spawn";
const COPY_NEXT = "next-embedded-cross-spawn";

const results = [];

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

function throwsTypeError(fn) {
  try {
    fn();
    return false;
  } catch (error) {
    return error instanceof TypeError;
  }
}

function record(copy, check, passed, details) {
  const entry = { copy, check, passed };
  if (details !== undefined) entry.details = details;
  results.push(entry);
}

function runCheck(copy, check, fn) {
  let passed = false;
  let details;
  try {
    const outcome = fn();
    if (outcome && typeof outcome === "object" && typeof outcome.passed === "boolean") {
      passed = outcome.passed;
      details = outcome.details;
    } else {
      passed = Boolean(outcome);
    }
  } catch (error) {
    passed = false;
    details = { error: error && error.message ? error.message : String(error) };
  }
  record(copy, check, passed, details);
  return passed;
}

function ensureEqual(actual, expected, label) {
  ensure(
    actual === expected,
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

function ensureLineBreakRejection(fn, label) {
  ensure(
    throwsTypeError(() => fn("a\nb")),
    `${label} accepted LF`,
  );
  ensure(
    throwsTypeError(() => fn("a\rb")),
    `${label} accepted CR`,
  );
}

function formatSpawnFailure(result) {
  const stderr = result.stderr ? ` stderr=${JSON.stringify(result.stderr)}` : "";
  return `exitCode=${result.code} signal=${result.signal}${stderr}`;
}

function ensureEcho(result, expected, label) {
  const actual = JSON.parse(result.stdout || "[]");
  ensure(result.code === 0, `${label} failed: ${formatSpawnFailure(result)}`);
  ensure(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label} argv mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

async function runAsyncCheck(copy, check, fn) {
  try {
    await fn();
    record(copy, check, true);
  } catch (error) {
    record(copy, check, false, { error: error.message });
  }
}

function spawnToCompletion(spawner, command, args, options) {
  return new Promise((resolve, reject) => {
    let child;
    let timer;
    let settled = false;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      callback(value);
    };

    try {
      child = spawner(command, args, Object.assign({}, options, { windowsHide: true }));
    } catch (error) {
      reject(error);
      return;
    }

    if (!child || !child.stdout || !child.stderr) {
      try {
        if (child) child.kill();
      } catch {}
      reject(new Error("spawn did not return a child process with stdout/stderr"));
      return;
    }

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 100000) stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 100000) stderr += chunk.toString();
    });
    child.on("error", (error) => settle(reject, error));
    child.on("close", (code, signal) => settle(resolve, { code, signal, stdout, stderr }));
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      settle(reject, new Error(`child process timed out after ${SPAWN_TIMEOUT_MS}ms`));
    }, SPAWN_TIMEOUT_MS);
  });
}

async function spawnExpectTypeError(spawner, command, args, cwd) {
  let child = null;
  let thrown = null;
  try {
    child = spawner(command, args, { cwd, windowsHide: true });
  } catch (error) {
    thrown = error;
  }
  if (child) {
    child.on("error", () => {});
    if (child.stdout) child.stdout.on("error", () => {});
    if (child.stderr) child.stderr.on("error", () => {});
    const closed = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 500);
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      child.once("close", finish);
      child.once("error", finish);
    });
    try {
      child.kill();
    } catch {}
    await closed;
  }
  return thrown;
}

function createFixtures(tempDir) {
  const echoScript = path.join(tempDir, "echo.js");
  const forwardCmd = path.join(tempDir, "forward.cmd");
  const forwardBat = path.join(tempDir, "forward.bat");
  const batchBody = `@echo off\r\n"${process.execPath}" "${echoScript}" %*\r\n`;

  fs.writeFileSync(echoScript, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\r\n");
  fs.writeFileSync(forwardCmd, batchBody);
  fs.writeFileSync(forwardBat, batchBody);

  return {
    tempDir,
    echoScript,
    forwardCmd,
    forwardBat,
    markerPath: path.join(tempDir, "marker.txt"),
  };
}

async function exerciseCopyOnWindows(copyName, spawner, fixtures) {
  const { tempDir, echoScript, forwardCmd, forwardBat, markerPath } = fixtures;
  const runtimeChecks = [
    "win32.exe.args",
    "win32.batch.benign",
    "win32.batch.hostileArgs",
    "win32.batch.noInjectionMarker",
    "win32.batch.rejectsLineBreaks",
  ];
  if (typeof spawner !== "function") {
    for (const check of runtimeChecks) {
      record(copyName, check, false, { error: "spawn function unavailable" });
    }
    return;
  }

  const exeArgs = ["plain", "with space", 'quote"inside', "%PATH%", "a&b"];
  await runAsyncCheck(copyName, "win32.exe.args", async () => {
    const result = await spawnToCompletion(spawner, process.execPath, [echoScript, ...exeArgs], {
      cwd: tempDir,
    });
    ensureEcho(result, exeArgs, "exe positive");
  });

  await runAsyncCheck(copyName, "win32.batch.benign", async () => {
    for (const [label, command, args] of [
      ["cmd", forwardCmd, ["alpha", "beta gamma"]],
      ["bat", forwardBat, ["gamma", "delta"]],
    ]) {
      const result = await spawnToCompletion(spawner, command, args, { cwd: tempDir });
      ensureEcho(result, args, `${label} benign`);
    }
  });

  const hostileArgs = [
    "with spaces",
    "trailing dot.",
    "trailing space ",
    "%PATH%",
    "!VAR!",
    'embedded"quote',
    'backslashes\\\\"quote',
    "trailing backslash\\",
    "a&b",
    "a|b",
    "a<b",
    "a>b",
    "a^b",
    "x & echo injected > marker.txt",
    'x " & echo injected > marker.txt',
  ];
  try {
    if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
  } catch {}
  await runAsyncCheck(copyName, "win32.batch.hostileArgs", async () => {
    const result = await spawnToCompletion(spawner, forwardCmd, hostileArgs, { cwd: tempDir });
    ensureEcho(result, hostileArgs, "batch hostile");
  });
  const markerAbsent = !fs.existsSync(markerPath);
  record(
    copyName,
    "win32.batch.noInjectionMarker",
    markerAbsent,
    markerAbsent ? undefined : { error: "injection payload created marker.txt" },
  );
  if (!markerAbsent) {
    try {
      fs.unlinkSync(markerPath);
    } catch {}
  }

  await runAsyncCheck(copyName, "win32.batch.rejectsLineBreaks", async () => {
    const errors = [];
    for (const arg of ["line1\nline2", "line1\rline2"]) {
      errors.push(await spawnExpectTypeError(spawner, forwardCmd, [arg], tempDir));
    }
    ensure(
      errors.every((error) => error instanceof TypeError),
      `line-break arguments should throw TypeError synchronously, got ${errors
        .map((error) => (error ? error.constructor.name : "no throw"))
        .join(", ")}`,
    );
  });
}

async function runWindowsSpawnTests(copies) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "windows-spawn-security-"));
  try {
    const fixtures = createFixtures(tempDir);
    for (const copy of copies) {
      await exerciseCopyOnWindows(copy.name, copy.spawner, fixtures);
    }
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

function checkEscapeCommandHelpers(escape, label) {
  const escapeCommand = escape[label];
  ensureEqual(escapeCommand(String.raw`C:\dir\run.cmd`), String.raw`"C:\dir\run.cmd"`, label);
  ensureEqual(escapeCommand("50% done"), String.raw`"50%%cd:~,% done"`, label);
  ensureLineBreakRejection(escapeCommand, label);
  return true;
}

function runRootEscapeChecks(rootSpawn, rootEscape) {
  const rootVersion = requireFromRepo("cross-spawn/package.json").version;
  const BS = "\\";

  runCheck(COPY_ROOT, "apiShape", () => {
    ensure(typeof rootSpawn === "function", 'require("cross-spawn") is not a function');
    ensure(
      typeof rootSpawn.spawn === "function" && typeof rootSpawn.sync === "function",
      "missing .spawn/.sync",
    );
    for (const helper of ["command", "argument", "batchCommand", "batchArgument"]) {
      ensure(typeof rootEscape[helper] === "function", `missing escape helper ${helper}`);
    }
    return { passed: true, details: { version: rootVersion } };
  });

  runCheck(COPY_ROOT, "escape.batchArgument", () => {
    const batchArgument = rootEscape.batchArgument;
    ensureEqual(
      batchArgument("a & b | c < d > e ^ f"),
      String.raw`"a & b | c < d > e ^ f"`,
      "batchArgument meta chars",
    );
    ensureEqual(
      batchArgument('say "hi"'),
      String.raw`"say ""hi"""`,
      "batchArgument embedded quotes",
    );
    ensureEqual(
      batchArgument("percent %PATH%"),
      String.raw`"percent %%cd:~,%PATH%%cd:~,%"`,
      "batchArgument percent",
    );
    ensureEqual(batchArgument("!VAR!"), '"!VAR!"', "batchArgument delayed expansion");
    ensureLineBreakRejection(batchArgument, "batchArgument");
    return true;
  });

  runCheck(COPY_ROOT, "escape.argument", () => {
    const argument = rootEscape.argument;
    ensureEqual(
      argument("a & b | c < d > e ^ f"),
      String.raw`^"a^ ^&^ b^ ^|^ c^ ^<^ d^ ^>^ e^ ^^^ f^"`,
      "argument meta chars",
    );
    ensureEqual(argument('a"b'), String.raw`^"a\^"b^"`, "argument embedded quote");
    ensureEqual(argument("trailing" + BS), String.raw`^"trailing\\^"`, "argument trailing slash");
    ensureEqual(
      argument("back" + BS + '"quote'),
      String.raw`^"back\\\^"quote^"`,
      "argument slash before quote",
    );
    ensureEqual(
      argument("percent %PATH%"),
      String.raw`^"percent^ %%cd:~,%PATH%%cd:~,%^"`,
      "argument percent",
    );
    ensureLineBreakRejection(argument, "argument");
    return true;
  });

  runCheck(COPY_ROOT, "escape.command", () => checkEscapeCommandHelpers(rootEscape, "command"));
  runCheck(COPY_ROOT, "escape.batchCommand", () =>
    checkEscapeCommandHelpers(rootEscape, "batchCommand"),
  );

  runCheck(COPY_ROOT, "source.provenance", () => {
    const parseSource = fs.readFileSync(
      path.join(REPO_ROOT, "node_modules/cross-spawn/lib/parse.js"),
      "utf8",
    );
    ensure(parseSource.includes("/e:on"), "cross-spawn parse.js missing /e:on");
    ensure(parseSource.includes("/v:off"), "cross-spawn parse.js missing /v:off");
    return { passed: true, details: { version: rootVersion, flags: ["/e:on", "/v:off"] } };
  });
}

function loadVendoredHash() {
  try {
    const file = path.join(REPO_ROOT, "tests/setup/vendored-dependencies.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const entry = (data.vendored || []).find((item) => item.id === "next-compiled-cross-spawn");
    return entry || null;
  } catch {
    return null;
  }
}

function runNextChecks(nextSpawn) {
  const sourcePath = path.join(REPO_ROOT, NEXT_SOURCE_RELATIVE);

  runCheck(COPY_NEXT, "apiShape", () => {
    ensure(typeof nextSpawn === "function", "embedded cross-spawn is not a function");
    ensure(typeof nextSpawn.spawn === "function", "embedded cross-spawn missing .spawn");
    ensure(typeof nextSpawn.sync === "function", "embedded cross-spawn missing .sync");
    return { passed: true, details: { path: NEXT_SOURCE_RELATIVE } };
  });

  runCheck(COPY_NEXT, "source.patchedProvenance", () => {
    const source = fs.readFileSync(sourcePath, "utf8");
    const sha256 = crypto.createHash("sha256").update(source).digest("hex");
    const vendored = loadVendoredHash();
    const shellFlagsPresent = source.includes("/e:on") && source.includes("/v:off");
    const percentTrickPresent = source.includes("%cd:~,%");
    const batchHelperNamesPresent = /batch(?:Argument|Command)/i.test(source);
    const batchEscapingPresent = percentTrickPresent && batchHelperNamesPresent;
    const oldBinShimRegexPresent =
      source.includes("node_modules[\\\\/]") && source.includes(".bin");
    const matchesVulnerableHash = Boolean(
      vendored && vendored.status === "vulnerable" && vendored.sha256 === sha256,
    );
    const blockers = [];
    if (!shellFlagsPresent) blockers.push("missing /e:on and /v:off shell flags");
    if (!batchEscapingPresent) {
      blockers.push("missing robust batch escaping for .cmd/.bat arguments");
    }
    if (oldBinShimRegexPresent) {
      blockers.push("retains legacy node_modules/.bin-only batch detection");
    }
    if (matchesVulnerableHash) {
      blockers.push(`matches known-vulnerable vendored cross-spawn hash ${sha256}`);
    }
    return {
      passed: blockers.length === 0,
      details: {
        path: NEXT_SOURCE_RELATIVE,
        sha256,
        vendoredSha256: vendored ? vendored.sha256 : null,
        vendoredStatus: vendored ? vendored.status : null,
        vendoredHashMatches: vendored ? vendored.sha256 === sha256 : null,
        shellFlagsPresent,
        percentTrickPresent,
        batchHelperNamesPresent,
        batchEscapingPresent,
        oldBinShimRegexPresent,
        blockers,
      },
    };
  });
}

function buildSummary() {
  const copies = {};
  for (const result of results) {
    if (!copies[result.copy]) {
      copies[result.copy] = { checks: {}, passed: true, blockers: [] };
    }
    const copy = copies[result.copy];
    const check = { passed: result.passed };
    if (result.details !== undefined) check.details = result.details;
    copy.checks[result.check] = check;
    if (!result.passed) {
      copy.passed = false;
      copy.blockers.push(result.check);
    }
  }
  const passed = results.length > 0 && results.every((result) => result.passed);
  return {
    platform: process.platform,
    mode: IS_WINDOWS ? "static+escape+spawn" : "static+escape",
    copies,
    passed,
    exitCode: passed ? 0 : 1,
  };
}

async function main() {
  const rootSpawn = requireFromRepo("cross-spawn");
  const rootEscape = requireFromRepo("cross-spawn/lib/util/escape.js");

  let nextSpawn;
  let nextLoadError = null;
  try {
    nextSpawn = require(path.join(REPO_ROOT, NEXT_SOURCE_RELATIVE));
  } catch (error) {
    nextLoadError = error;
  }

  if (nextLoadError) {
    record(COPY_NEXT, "moduleLoad", false, { error: nextLoadError.message });
  }
  runRootEscapeChecks(rootSpawn, rootEscape);
  runNextChecks(nextSpawn);

  if (IS_WINDOWS) {
    await runWindowsSpawnTests([
      { name: COPY_ROOT, spawner: rootSpawn },
      { name: COPY_NEXT, spawner: nextSpawn },
    ]);
  } else {
    console.log(
      "NOTE: Non-Windows platform: Windows cmd.exe spawn execution tests were NOT run. " +
        "Only patched source provenance and cross-spawn escape-helper semantics were checked. " +
        "The Next.js embedded cross-spawn copy is expected to fail its patched semantics/provenance check.",
    );
  }

  for (const result of results) {
    console.log(JSON.stringify(Object.assign({ event: "check" }, result)));
  }
  const summary = buildSummary();
  console.log(JSON.stringify(Object.assign({ event: "summary" }, summary)));
  process.exitCode = summary.exitCode;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
