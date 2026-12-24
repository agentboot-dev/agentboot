/**
 * No test may launch the `node_modules/.bin` shim without a shell.
 *
 * FOUR occurrences, and patch-per-instance failed twice:
 *
 *   1. `tests/setup.ts` — the shared setup. `spawnSync` against
 *      `node_modules/.bin/tsx` fails on Windows with ENOENT and empty output,
 *      and because every test file that needs a build goes through it, the
 *      branch's first Windows CI run reported **302 failures** across subsystems
 *      that were never reached.
 *   2. Fixed. Next run: `tests/hook-scaffold-node-guard.test.ts` — same shim,
 *      same ENOENT, `execFileSync` this time.
 *   3. Same run: `tests/lint-secret-parity.test.ts` — same shim, surfacing as
 *      `SyntaxError: Unexpected end of JSON input`, because the launch failure
 *      produced empty stdout and the caller parsed it.
 *   4. A grep-shaped discriminator written to count the remaining call sites
 *      MISSED #3, because that invocation spans two lines.
 *
 * The shim is an extensionless shell script. On Windows the executable is
 * `tsx.cmd`, and `spawnSync`/`execFileSync` without a shell can launch neither.
 * `execSync` survives because it goes through a shell, which is why 30-odd other
 * call sites are fine and these were not — the difference is invisible at a
 * glance, which is exactly why a person cannot be the check.
 *
 * So: one rule, asserted mechanically. Use `TSX_BIN` / `TSX_ARGS` from
 * `tests/setup.ts`, which run tsx's own entry under `process.execPath` — no
 * shim, no shell quoting, every platform.
 *
 * This is deliberately a SOURCE check rather than a behavioural one. The defect
 * only manifests on Windows, so a behavioural test would pass on every machine a
 * developer owns and fail only after a push — which is the round trip that made
 * this cost two days.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");
const TESTS = __dirname;

/** Every `*.test.ts` plus the shared setup. */
function testSources(): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      // This file's known-bad fixtures are string literals, not real calls;
      // scanning itself would flag its own proof material.
      else if (e.name === "no-bin-shim-spawn.test.ts") continue;
      else if (/\.test\.ts$/.test(e.name) || e.name === "setup.ts") out.push(p);
    }
  };
  walk(TESTS);
  return out;
}

/**
 * Shell-less launches of the `.bin` shim.
 *
 * Matched across newlines on purpose — occurrence #4 was a discriminator that
 * only looked at single lines and therefore under-reported, which is its own
 * instance of the class this file exists to close. `execSync` is excluded
 * because it goes through a shell and resolves `tsx.cmd` via PATHEXT.
 */
function shimLaunches(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const hits: string[] = [];

  const shimVars = [...code.matchAll(/(?:const|let)\s+([A-Za-z0-9_]+)\s*=\s*path\.join\([^)]*["']\.bin["']\s*,\s*["']tsx["']\s*\)/g)]
    .map((m) => m[1]!);

  // ONLY the argv form: the shim is the FIRST ARGUMENT, so Node execs it
  // directly. `spawnSync(`"${TSX}" …`, { shell: true })` passes a command STRING
  // to a shell, which resolves `tsx.cmd` through PATHEXT and is correct on
  // Windows — four files use it and all four are fine.
  //
  // The first version of this detector allowed any 40 characters before the
  // variable and flagged all four. A check that fires on correct code is noise,
  // and noise is how a check gets switched off — so the anchor is strict:
  // whitespace only between the paren and the identifier, which still spans the
  // multi-line call that a single-line grep missed.
  for (const v of shimVars) {
    const re = new RegExp(`(spawnSync|execFileSync)\\(\\s*${v}\\s*,`, "g");
    for (const m of code.matchAll(re)) hits.push(`${m[1]}(${v}, …)`);
  }
  // The inline argv form, with no variable in between.
  for (const m of code.matchAll(/(spawnSync|execFileSync)\(\s*path\.join\([^)]*["']\.bin["']/g)) {
    hits.push(`${m[1]}(path.join(… ".bin" …))`);
  }
  return hits;
}

/**
 * The same defect, one level more general.
 *
 * `npm`, `npx`, `yarn` and `pnpm` are `.cmd` files on Windows, and Node will not
 * launch a `.cmd` without a shell — identical ENOENT, identical empty output.
 * `shimLaunches` above does not see them, because it looks for the `.bin/tsx`
 * path specifically.
 *
 * That gap is not hypothetical: on 2026-08-15, an hour after this file's class
 * was closed, a new probe in `tests/release-workflow.test.ts` was written as
 * `spawnSync("npm", ["pack", …])` — instance six, in a test added to prevent a
 * different drift. It was caught by reading, which is precisely the check this
 * file exists to replace.
 *
 * The command-STRING form (`spawnSync("npm pack --json", { shell: true })`) is
 * correct and must not be flagged; only a bare executable NAME as argv[0]
 * without `shell` is the defect.
 */
const WINDOWS_CMD_EXECUTABLES = ["npm", "npx", "yarn", "pnpm"];

/** The span of a call expression, from its open paren to the matching close. */
function callBody(code: string, openParenIdx: number): string {
  let depth = 0;
  for (let i = openParenIdx; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return code.slice(openParenIdx, i + 1);
    }
  }
  return code.slice(openParenIdx); // unbalanced — treat the rest as the call
}

function shelllessCmdLaunches(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const hits: string[] = [];
  const names = WINDOWS_CMD_EXECUTABLES.join("|");
  // argv[0] must be the bare name and nothing else — a command string like
  // "npm pack --json" contains a space and is deliberately not matched.
  const re = new RegExp(`(spawnSync|execFileSync)(\\()\\s*["'](${names})["']\\s*,`, "g");
  for (const m of code.matchAll(re)) {
    const body = callBody(code, m.index! + m[1]!.length);
    // The question is whether the author CONSIDERED the shell, not whether they
    // wrote a literal `true`. Requiring `true` flags
    // `shell: process.platform === "win32"` — the correct conditional form,
    // already used in tests/evaluator-journey.test.ts — and a check that fires
    // on correct code is noise, which is how a check gets switched off. This
    // detector's predecessor made exactly that mistake on the shell-string form.
    if (/\bshell\s*:\s*false\b/.test(body)) {
      hits.push(`${m[1]}("${m[3]}", …) with shell explicitly false`);
      continue;
    }
    if (/\bshell\s*:/.test(body)) continue;
    hits.push(`${m[1]}("${m[3]}", …) with no shell`);
  }
  return hits;
}

describe("no test launches a Windows .cmd executable without a shell", () => {
  it("the detector can fail, and does not fire on the correct forms", () => {
    expect(shelllessCmdLaunches(`spawnSync("npm", ["pack"]);`)).toHaveLength(1);
    expect(shelllessCmdLaunches(`execFileSync("npx", ["tsx", f]);`)).toHaveLength(1);
    // Multi-line argv form — the shape a single-line grep missed as occurrence #4.
    expect(
      shelllessCmdLaunches(`spawnSync(\n  "npm",\n  ["pack", "--json"],\n  { cwd: ROOT },\n);`),
    ).toHaveLength(1);

    // Correct forms, none of which may be flagged: a shell is present, or the
    // first argument is a command STRING rather than a bare name.
    expect(
      shelllessCmdLaunches(`spawnSync("npm", ["pack"], { cwd: ROOT, shell: true });`),
    ).toHaveLength(0);
    expect(
      shelllessCmdLaunches(`spawnSync("npm pack --dry-run --json", { shell: true });`),
    ).toHaveLength(0);
    expect(shelllessCmdLaunches(`execSync("npm pack --json", { cwd: ROOT });`)).toHaveLength(0);
    // Nested parens inside the options object must not end the call early.
    expect(
      shelllessCmdLaunches(
        `spawnSync("npm", ["pack"], { cwd: path.join(ROOT, "x"), shell: true });`,
      ),
    ).toHaveLength(0);
    // The conditional form, which is what this repo actually uses and which the
    // first draft of this detector wrongly flagged.
    expect(
      shelllessCmdLaunches(
        `spawnSync("npm", ["ci"], { cwd: d, shell: process.platform === "win32" });`,
      ),
    ).toHaveLength(0);
    // Explicitly disabled is a considered-and-wrong choice, and does get flagged.
    expect(
      shelllessCmdLaunches(`spawnSync("npm", ["pack"], { shell: false });`),
    ).toHaveLength(1);
  });

  for (const file of testSources()) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    it(`${rel} does not launch npm/npx/yarn/pnpm without a shell`, () => {
      const hits = shelllessCmdLaunches(fs.readFileSync(file, "utf-8"));
      expect(
        hits,
        `${rel}: ${hits.join(", ")}\n` +
          `On Windows these are .cmd files and Node cannot launch them without a ` +
          `shell — the call fails with ENOENT and EMPTY output, which reads as a ` +
          `broken product rather than a broken test. Pass a command string with ` +
          `{ shell: true }, or use execSync.`,
      ).toEqual([]);
    });
  }
});

describe("no test launches the .bin shim without a shell", () => {
  const sources = testSources();

  it("the scan sees the corpus (an empty scan proves nothing)", () => {
    expect(sources.length).toBeGreaterThan(50);
    expect(sources.some((f) => f.endsWith("setup.ts"))).toBe(true);
  });

  it("the detector can fail — it catches both the variable form and the inline form", () => {
    // Proven against known-bad input before it is trusted on the corpus. The
    // multi-line case is included because missing it is occurrence #4.
    const varForm = `const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");\nexecFileSync(TSX, [CLI]);`;
    const multiline = `const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");\nexecFileSync(\n  TSX,\n  [CLI],\n);`;
    const inline = `spawnSync(path.join(ROOT, "node_modules", ".bin", "tsx"), [CLI]);`;
    const shellOk = `const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");\nexecSync(\`\${TSX} scripts/x.ts\`);`;
    // The command-string form WITH a shell — used by four files in this repo and
    // correct on Windows. Flagging it was this detector's own first bug.
    const shellSpawn = `const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");\nspawnSync(\`"\${TSX}" "\${cli}" x\`, { shell: true });`;

    expect(shimLaunches(varForm)).toHaveLength(1);
    expect(shimLaunches(multiline)).toHaveLength(1);
    expect(shimLaunches(inline)).toHaveLength(1);
    // execSync goes through a shell and is fine — a detector that flags it would
    // be noise, and noise is how a check gets disabled.
    expect(shimLaunches(shellOk)).toHaveLength(0);
    expect(shimLaunches(shellSpawn)).toHaveLength(0);
  });

  for (const file of testSources()) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    it(`${rel} does not spawn the shim`, () => {
      const hits = shimLaunches(fs.readFileSync(file, "utf-8"));
      expect(
        hits,
        `${rel} launches node_modules/.bin/tsx without a shell: ${hits.join(", ")}\n` +
          `That shim is an extensionless script; Windows needs tsx.cmd and cannot ` +
          `launch either without a shell, so this fails there with ENOENT and EMPTY ` +
          `output. Use TSX_BIN / TSX_ARGS from tests/setup.ts.`,
      ).toEqual([]);
    });
  }
});
