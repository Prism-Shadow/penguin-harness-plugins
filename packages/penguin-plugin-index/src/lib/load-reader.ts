/**
 * Loading a PenguinHarness plugin-index reader to run: the `parsePluginIndex` a published release
 * ships, or the one a harness checkout carries in source.
 *
 * A published reader is the release's own bytes. The version's tarball is fetched from the
 * registry and checked against the registry's `dist.integrity` before anything in it runs,
 * unpacked into a scratch directory, and imported through the package's own `exports` entry —
 * the file a deployment of that release imports. Its files run as published. Nothing is
 * installed: the packages they import (`semver`, in the chunk a reader built since
 * penguin-harness#2037 shares with the rest of core) resolve to this checker's own copies,
 * through a `node_modules` beside the unpacked package that is the checker's.
 *
 * A reader in source is a module of a checkout's TypeScript, which imports its siblings by the
 * `.js` names its build emits (`./compatibility.js` for `compatibility.ts`) and may import
 * packages the checkout has not installed. It is bundled into one module before it runs, so every
 * file it reaches in the checkout comes along, whatever it is named and wherever it sits; the
 * packages it imports resolve to this checker's own copies, as a published reader's do.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build, type BuildFailure } from "esbuild";
import semver from "semver";
import { fetchPackument, type Packument } from "./npm.js";

const execFileAsync = promisify(execFile);

const FETCH_TIMEOUT_MS = 60_000;

/** The reader's signature, as every release so far exports it. */
export type ParsePluginIndex = (
  data: unknown,
  source: string,
  options?: { icons?: "keep" | "drop" },
) => unknown;

/** One reader to judge the document with. */
export interface Reader {
  /** Who is reading, for every line that reports on it: `@prismshadow/penguin-core@0.2.19`. */
  label: string;
  parse: ParsePluginIndex;
}

/** A reader the gate could not load: the gate cannot vouch for a reader it cannot run. */
export interface LoadFailure {
  label: string;
  error: string;
}

/** The versions of a package published from `floor` up, oldest first. */
export function versionsFrom(packument: Packument, floor: string): string[] {
  return Object.keys(packument.versions ?? {})
    .filter((version) => semver.valid(version) !== null && semver.gte(version, floor))
    .sort(semver.compare);
}

/**
 * The file an `exports` entry resolves to for an ESM import under Node: a string target, or the
 * first of an object's keys (in its own order, as Node walks it) that is a condition Node matches.
 */
function exportTarget(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  for (const [condition, target] of Object.entries(entry)) {
    if (condition === "node" || condition === "import" || condition === "default") {
      const resolved = exportTarget(target);
      if (resolved !== null) return resolved;
    }
  }
  return null;
}

/** Imports `file` and answers its `parsePluginIndex`, or throws naming what is missing. */
async function importReader(file: string): Promise<ParsePluginIndex> {
  const module = (await import(pathToFileURL(file).href)) as { parsePluginIndex?: unknown };
  if (typeof module.parsePluginIndex !== "function") {
    throw new Error(`${file} exports no parsePluginIndex function`);
  }
  return module.parsePluginIndex as ParsePluginIndex;
}

/**
 * Where a reader's package imports resolve. Neither a harness checkout nor an unpacked release has
 * its dependencies installed, so they come from this checker's own, which carries each package a
 * harness reader imports as a direct dependency: a reader that imports one the checker does not
 * carry fails to load, naming the package and the file that imports it.
 */
const CHECKER_MODULES = fileURLToPath(new URL("../../node_modules", import.meta.url));

/** esbuild's errors, one line each, located in the file that raised them. */
function buildErrors(err: unknown): string {
  const errors = (err as Partial<BuildFailure>).errors;
  if (!Array.isArray(errors) || errors.length === 0) return errorText(err);
  return errors
    .map(({ text, location }) => (location ? `${location.file}:${location.line}: ${text}` : text))
    .join("; ");
}

/**
 * The reader a harness checkout carries in source, bundled from `file` with everything it imports
 * into one module under `workDir`, then imported from there.
 */
export async function sourceReader(label: string, file: string, workDir: string): Promise<Reader> {
  let code: string;
  try {
    const result = await build({
      entryPoints: [path.resolve(file)],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node24",
      nodePaths: [CHECKER_MODULES],
      write: false,
      logLevel: "silent",
    });
    code = result.outputFiles[0]!.text;
  } catch (err) {
    throw new Error(`${file} could not be bundled: ${buildErrors(err)}`);
  }
  const dir = await fsp.mkdtemp(path.join(workDir, "source-"));
  const bundled = path.join(dir, "reader.mjs");
  await fsp.writeFile(bundled, code);
  return { label, parse: await importReader(bundled) };
}

/**
 * Gives an unpacked package this checker's `node_modules`, so the package imports in its files
 * resolve to the checker's copies while the files themselves run as published. A junction on
 * Windows, which takes no privilege to create; a symbolic link elsewhere. A package that ships its
 * own `node_modules` (bundled dependencies) keeps it.
 */
async function linkCheckerModules(root: string): Promise<void> {
  try {
    await fsp.symlink(CHECKER_MODULES, path.join(root, "node_modules"), "junction");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}

/** Downloads, verifies and unpacks one published version, and imports its reader. */
async function publishedReader(
  pkg: string,
  exportPath: string,
  version: string,
  packument: Packument,
  workDir: string,
  fetchImpl: typeof fetch,
): Promise<Reader> {
  const label = `${pkg}@${version}`;
  const dist = packument.versions?.[version]?.dist;
  if (typeof dist?.tarball !== "string" || typeof dist.integrity !== "string") {
    throw new Error(`the registry names no tarball and sha512 integrity for ${label}`);
  }
  const res = await fetchImpl(dist.tarball, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${dist.tarball} answered HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const served = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (served !== dist.integrity) {
    throw new Error(`the tarball's hash is ${served}, the registry pins ${dist.integrity}`);
  }

  // Relative names and a cwd, as assets.ts unpacks: a Windows path's drive letter reads to GNU
  // tar as a remote host.
  const dir = path.join(workDir, version);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, "reader.tgz"), bytes);
  await execFileAsync("tar", ["-xzf", "reader.tgz", "package"], { cwd: dir });
  const root = path.join(dir, "package");
  await linkCheckerModules(root);

  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
    exports?: Record<string, unknown>;
  };
  const target = exportTarget(manifest.exports?.[exportPath]);
  if (target === null) throw new Error(`${label} has no "${exportPath}" export`);
  const file = path.resolve(root, target);
  if (!file.startsWith(root + path.sep)) {
    throw new Error(`${label}'s "${exportPath}" export points outside the package`);
  }
  return { label, parse: await importReader(file) };
}

/**
 * The reader of every version of `pkg` published from `floor` up, oldest first, each imported
 * through its `exportPath` export. A version that will not load is a failure in its own right —
 * the gate cannot vouch for it — and does not stop the others from loading.
 */
export async function publishedReaders(
  pkg: string,
  exportPath: string,
  floor: string,
  workDir: string,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): Promise<{ readers: Reader[]; failures: LoadFailure[] }> {
  let packument: Packument;
  try {
    packument = await fetchPackument(pkg, fetchImpl);
  } catch (err) {
    return {
      readers: [],
      failures: [{ label: `${pkg}@>=${floor}`, error: errorText(err) }],
    };
  }
  const versions = versionsFrom(packument, floor);
  if (versions.length === 0) {
    return {
      readers: [],
      failures: [
        { label: `${pkg}@>=${floor}`, error: `the registry lists no version from ${floor} up` },
      ],
    };
  }
  const readers: Reader[] = [];
  const failures: LoadFailure[] = [];
  for (const version of versions) {
    try {
      readers.push(await publishedReader(pkg, exportPath, version, packument, workDir, fetchImpl));
    } catch (err) {
      failures.push({ label: `${pkg}@${version}`, error: errorText(err) });
    }
  }
  return { readers, failures };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
