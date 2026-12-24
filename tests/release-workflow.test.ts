/**
 * Release/CI workflow contract tests.
 *
 * The release pipeline is decoupled from merge: a release happens ONLY when a
 * merged PR deliberately bumped package.json's version past the latest v* tag.
 * The workflow never pushes commits back to main, queues stacked merges via a
 * concurrency group, checks out the exact triggering merge commit, and
 * publishes an SBOM whose completeness is guarded against the production
 * lockfile closure. These tests pin that contract so it cannot silently
 * regress; the CI gate (validate.yml) must likewise stay an honest gate with
 * pinned tooling.
 */

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";

const ROOT = path.resolve(__dirname, "..");

const releaseRaw = fs.readFileSync(
  path.join(ROOT, ".github/workflows/release.yml"),
  "utf8",
);
const validateRaw = fs.readFileSync(
  path.join(ROOT, ".github/workflows/validate.yml"),
  "utf8",
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const release = yaml.load(releaseRaw) as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const validate = yaml.load(validateRaw) as any;

const releaseSteps: Array<Record<string, unknown>> = release.jobs.release.steps;
const stepByName = (name: string) =>
  releaseSteps.find((s) => s.name === name) as Record<string, string> | undefined;

describe("release.yml — decoupled publish contract", () => {
  it("queues stacked merges instead of racing (concurrency group, no cancel)", () => {
    expect(release.concurrency).toEqual({
      group: "release",
      "cancel-in-progress": false,
    });
  });

  it("checks out the exact triggering commit with the default token", () => {
    const checkout = releaseSteps.find((s) =>
      String((s as { uses?: string }).uses ?? "").startsWith("actions/checkout@"),
    ) as { with: Record<string, unknown> };
    expect(checkout).toBeDefined();
    expect(String(checkout.with.ref)).toContain(
      "github.event.pull_request.merge_commit_sha",
    );
    expect(String(checkout.with.ref)).toContain("github.sha");
    // Tags must be reachable for the version-vs-tag comparison.
    expect(checkout.with["fetch-depth"]).toBe(0);
    // No PAT: the workflow no longer pushes commits to main, so the default
    // GITHUB_TOKEN suffices for checkout.
    expect(checkout.with.token).toBeUndefined();
  });

  it("has no auto-patch-bump path and never commits back to main", () => {
    expect(releaseRaw).not.toMatch(/auto-bump/i);
    expect(releaseRaw).not.toMatch(/npm version /);
    expect(releaseRaw).not.toMatch(/git push origin main/);
    const bumpStep = releaseSteps.find((s) =>
      String(s.name ?? "").toLowerCase().includes("bump"),
    );
    expect(bumpStep).toBeUndefined();
  });

  it("releases only on a deliberate version bump, else no-ops with a summary", () => {
    const version = stepByName("Determine release version");
    expect(version).toBeDefined();
    expect(version!.run).toContain("release=false");
    expect(version!.run).toContain("no version bump in this merge — no release");
    // Every publishing step is gated on the release output.
    for (const name of [
      "Tag the release commit",
      "Create GitHub Release",
      "Publish to npm",
      "Attach SBOM and checksums to the release",
      "Update Homebrew formula",
    ]) {
      const step = stepByName(name);
      expect(step, name).toBeDefined();
      expect(String(step!.if), name).toContain(
        "steps.version.outputs.release == 'true'",
      );
      expect(String(step!.if), name).toContain("!inputs.dry-run");
    }
  });

  it("keeps the merged-PR guard and drops the release-title guard", () => {
    const cond = String(release.jobs.release.if);
    expect(cond).toContain("github.event.pull_request.merged == true");
    expect(cond).not.toContain("chore: release v");
  });

  it("keeps the preflight gates (version strings, build/test, provenance)", () => {
    expect(stepByName("Verify release version strings")!.run).toContain(
      "check-version-strings.ts",
    );
    expect(stepByName("Build and test")!.run).toContain("npm test");
    expect(stepByName("Publish to npm")!.run).toContain("npm publish --provenance");
  });

  it("builds the SBOM from a prod-only resolution, not `npm sbom --omit dev`", () => {
    // npm's omit filter drops production packages that receive peer/dev edges
    // from dev-only packages (the tsx → esbuild runtime subtree was silently
    // missing from published SBOMs). The workflow must prune devDependencies
    // and SBOM the re-resolved prod-only lockfile instead.
    const sbom = stepByName("Attach SBOM and checksums to the release")!;
    expect(String(sbom.run)).not.toContain("--omit dev");
    expect(String(sbom.run)).not.toContain("--omit=dev");
    expect(String(sbom.run)).toContain("delete p.devDependencies");
    expect(String(sbom.run)).toContain("--package-lock-only");
    // Completeness guard: fail the release if the SBOM misses any prod package.
    expect(String(sbom.run)).toContain("SBOM incomplete");
    expect(String(sbom.run)).toMatch(/"tsx", "esbuild"/);
  });
});

/**
 * SECURITY.md's dependency-advisory register rests on ONE structural fact: the
 * docs-site tree never reaches a user, because `website/` is not in the
 * published tarball. Every "accepted — website only" disposition in that file is
 * void the moment that stops being true.
 *
 * It was asserted in prose and measured by hand. The prose also carried an exact
 * file count, which had already drifted (90 written, 95 actual) one release
 * later — the same reader/writer drift this release spent its budget closing,
 * in the document that argues against it. The count is gone; the claim that
 * carries the assurance is now a probe.
 */
describe("published tarball — the boundary SECURITY.md's dispositions rest on", () => {
  const packed = (() => {
    // `shell: true`, deliberately. On Windows the executable is `npm.cmd`, and
    // Node will not launch a `.cmd` without a shell — `spawnSync("npm", [...])`
    // fails there with ENOENT and EMPTY output, which is the exact shape that
    // produced 302 phantom Windows failures in this release via
    // `node_modules/.bin/tsx`. tests/no-bin-shim-spawn.test.ts guards that
    // specific shim and would not have caught this one, so the comment is the
    // guard here: any `npm`/`npx` launched from a test needs a shell.
    const r = spawnSync("npm pack --dry-run --json", {
      cwd: ROOT,
      encoding: "utf8",
      shell: true,
      timeout: 180_000,
    });
    if (r.status !== 0) {
      throw new Error(
        `npm pack --dry-run failed (status ${r.status}${r.error ? `, ${r.error.message}` : ""}): ` +
          `${r.stdout ?? ""}${r.stderr ?? ""}`,
      );
    }
    const start = r.stdout.indexOf("[");
    if (start < 0) throw new Error(`npm pack produced no JSON: ${r.stdout}`);
    const parsed = JSON.parse(r.stdout.slice(start)) as Array<{
      files: Array<{ path: string }>;
    }>;
    return parsed[0]!.files.map((f) => f.path.split(path.sep).join("/"));
  })();

  it("sees a real file list (an empty list would pass every assertion below)", () => {
    expect(packed.length).toBeGreaterThan(50);
    expect(packed).toContain("bin/agentboot.js");
  });

  it("ships nothing from website/", () => {
    const leaked = packed.filter((f) => f === "website" || f.startsWith("website/"));
    expect(
      leaked,
      `website/ reached the published tarball: ${leaked.join(", ")}\n` +
        `SECURITY.md accepts the image-size and uuid advisories BECAUSE that tree ` +
        `does not reach users. If this list is non-empty, those dispositions are ` +
        `wrong and must be re-decided before release.`,
    ).toEqual([]);
  });

  it("website/ is private, so a mis-set files[] cannot publish it either", () => {
    // Belt and braces: `files` in package.json is the mechanism, `private: true`
    // is the backstop. Losing both silently is what this pins.
    const sitePkg = JSON.parse(
      fs.readFileSync(path.join(ROOT, "website", "package.json"), "utf8"),
    ) as { private?: boolean };
    expect(sitePkg.private).toBe(true);
  });
});

describe("validate.yml — honest merge gate", () => {
  it("does not mask any matrix leg with continue-on-error", () => {
    expect(validateRaw).not.toContain("continue-on-error");
    expect(validate.jobs.validate["continue-on-error"]).toBeUndefined();
  });

  it("can be dispatched manually against an arbitrary ref", () => {
    // Without this, a branch that is neither main/release/** nor attached to an
    // open PR can only be tested by pushing a commit. Five empty commits went
    // into diagnosing the v0.21.0 Windows leg for exactly that reason.
    expect(Object.keys(validate.on)).toContain("workflow_dispatch");
  });

  it("takes no dispatch inputs that could narrow the matrix", () => {
    // A leg-selecting input would make the REQUIRED gate's matrix a computed
    // expression, whose failure mode is a PR running one leg and reporting
    // green. Narrow-scope diagnosis belongs in debug-runner.yml, which gates
    // nothing.
    expect(validate.on.workflow_dispatch ?? null).toBeNull();
    expect(validate.jobs.validate.strategy.matrix.os).toEqual([
      "ubuntu-latest",
      "windows-latest",
    ]);
  });

  it("pins external tools installed inside the gate to exact versions", () => {
    // A floating install inside a required check lets an upstream publish
    // change the gate's behavior. Both installs must carry an exact pin.
    expect(validateRaw).toMatch(
      /npm install -g @anthropic-ai\/claude-code@\d+\.\d+\.\d+/,
    );
    expect(validateRaw).not.toMatch(
      /npm install -g @anthropic-ai\/claude-code\s*$/m,
    );
    expect(validateRaw).toMatch(/npx -y skills-ref@\d+\.\d+\.\d+ validate/);
    expect(validateRaw).not.toMatch(/npx -y skills-ref validate/);
  });
});
