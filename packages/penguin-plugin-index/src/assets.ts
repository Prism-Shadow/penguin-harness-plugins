/**
 * The card and readme assets the Pages site serves for each listed entry.
 *
 * An entry names no icon and no readme of its own: what the card draws and the detail view
 * shows is whatever the package itself carries — its `icon.svg` (the monochrome mark), its
 * `color-icon.svg` (the full-colour icon) and its `README.md` at the package root. The build
 * downloads the one tarball the entry's manifest pins (its channels all serve those same bytes;
 * the `integrity` is what they are checked against before anything is kept), reads those files,
 * and keeps them in the published tree, so a deployment's server fetches them from this site — a
 * cache of the package's own bytes — rather than from wherever the package happens to live. An
 * entry whose package ships none of them simply carries no URL.
 *
 * Both icons carry their pin — `iconIntegrity` and `colorIconIntegrity`, the sha512 of the bytes
 * served: a harness draws a remote index asset only when its URL is pinned that way. The mark
 * also says whether it paints with `currentColor` alone (`iconTint`): such a mark is drawn tinted
 * on the app's tile, and a harness listing an entry it has not fetched yet can only learn that
 * from the row.
 *
 * Downloads are cached under `.assets/` (gitignored), one directory per name and version: a
 * rebuild of an unchanged tree re-serves the files it already has and fetches nothing.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Manifest } from "@prismshadow/penguin-plugin-index";
import * as tar from "tar";
import { npmTarballUrl } from "./lib/channels.js";
import { downloadToFile } from "./lib/download.js";

/** The user agent the index repository's own fetches go out as (see lib/npm.ts's registry reads). */
const USER_AGENT = "penguin-harness-plugins (index build)";

/** The site's own base URL: where the published tree is served. */
export const PAGES_BASE_URL = (
  process.env.PAGES_BASE_URL ?? "https://prism-shadow.github.io/penguin-harness-plugins"
).replace(/\/+$/, "");

/**
 * The files an entry's card and detail view are drawn from, at the package root, each with its
 * per-file byte cap (matching the Go registry's asset limits). A file over its cap is not kept,
 * so the entry carries no URL for it and large plugins never buffer unbounded files.
 */
const WANTED = {
  "icon.svg": 512 * 1024,
  "README.md": 2 * 1024 * 1024,
  "color-icon.svg": 256 * 1024,
} as const;

export type WantedFile = keyof typeof WANTED;

function wantedFile(name: string | undefined): WantedFile | undefined {
  if (name === "icon.svg" || name === "README.md" || name === "color-icon.svg") return name;
  return undefined;
}

/**
 * Written into an entry's cache directory once an extraction has looked for every wanted file,
 * recording the pinned integrity and each wanted file's byte cap. A directory whose marker does
 * not match — one filled before `color-icon.svg` was wanted, before per-file caps were added, or
 * for a different integrity — is extracted again on the next build. Never published.
 */
const EXTRACTED_MARKER = ".extracted";
const WANTED_SPEC = Object.entries(WANTED)
  .map(([file, maxBytes]) => `${file}:${maxBytes}`)
  .join("\n");

function markerContent(manifest: Manifest): string {
  return `${manifest.integrity}\n${WANTED_SPEC}\n`;
}

export interface EntryAssets {
  /** URL of the served `icon.svg`, when the package carries one. */
  icon?: string;
  /** `sha512-<base64>` of exactly the bytes served at `icon`; present with it, never alone. */
  iconIntegrity?: string;
  /** `true` when the served `icon.svg` paints with `currentColor` alone; absent otherwise. */
  iconTint?: true;
  /** URL of the served `README.md`, when the package carries one. */
  readme?: string;
  /** URL of the served `color-icon.svg`, when the package carries one within its cap. */
  colorIcon?: string;
  /** `sha512-<base64>` of exactly the bytes served at `colorIcon`; present with it, never alone. */
  colorIconIntegrity?: string;
}

/** The properties that paint, as the harness reads them (its core `plugin/icon-svg.ts`). */
const PAINTS = "fill|stroke|color|stop-color|flood-color|lighting-color";
const PAINT_ATTRIBUTE = new RegExp(
  `(?:^|[\\s"'/])(?:${PAINTS})\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>/]+))`,
  "gi",
);
const PAINT_DECLARATION = new RegExp(`(?:^|[\\s;{"'])(?:${PAINTS})\\s*:\\s*([^;}"'<>]+)`, "gi");

/**
 * Whether an SVG is a mark the host tints: it names at least one paint, and every paint it names
 * is `currentColor` or `none` — the harness's own rule, so the row says what the harness would
 * decide once it had the file.
 */
export function isTintableSvg(text: string): boolean {
  const values: string[] = [];
  for (const m of text.matchAll(PAINT_ATTRIBUTE)) values.push(m[1] ?? m[2] ?? m[3] ?? "");
  for (const m of text.matchAll(PAINT_DECLARATION)) values.push(m[1] ?? "");
  const normal = values.map((v) =>
    v
      .replace(/!important/i, "")
      .trim()
      .toLowerCase(),
  );
  return (
    normal.includes("currentcolor") && normal.every((v) => v === "currentcolor" || v === "none")
  );
}

/** sha512 as npm's integrity spells it, of the bytes the channel serves. */
function integrityOf(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** The tarball URL: the channel's own when one is listed, else the registry's. */
function tarballUrl(manifest: Manifest): string {
  const channel = manifest.channels.find((c) => c.url !== undefined);
  if (channel !== undefined) return channel.url as string;
  return npmTarballUrl(manifest.name, manifest.version);
}

/** Whether `dir` holds an extraction matching this manifest's integrity and current asset caps. */
function extracted(dir: string, manifest: Manifest): boolean {
  try {
    const full = path.join(dir, EXTRACTED_MARKER);
    if (!fs.lstatSync(full).isFile()) return false;
    return fs.readFileSync(full, "utf8") === markerContent(manifest);
  } catch {
    return false;
  }
}

/** Splits a POSIX tar path into clean segments, rejecting absolute, backslash, NUL, and `..` paths. */
function tarPathSegments(rawName: string): string[] | null {
  if (
    rawName === "" ||
    rawName.includes("\0") ||
    rawName.includes("\\") ||
    rawName.startsWith("/")
  ) {
    return null;
  }
  const parts = rawName.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  return parts;
}

/**
 * Lists a verified `.tgz` archive with `tar.t` and collects only bounded regular
 * `package/<wanted>` files in memory, letting `tar` discard skipped entries without touching disk.
 */
async function extractWantedFromTarball(tgzPath: string): Promise<Map<WantedFile, Buffer>> {
  const found = new Map<WantedFile, Buffer>();
  let packageRootBlocked = false;

  await tar.t({
    file: tgzPath,
    strict: true,
    async onEntry(entry) {
      const parts = tarPathSegments(entry.path);
      if (
        parts !== null &&
        parts.length === 1 &&
        parts[0] === "package" &&
        entry.type !== "Directory"
      ) {
        packageRootBlocked = true;
        found.clear();
        return;
      }

      if (packageRootBlocked || parts === null || parts.length !== 2 || parts[0] !== "package") {
        return;
      }

      const file = wantedFile(parts[1]);
      if (file === undefined) return;

      const maxBytes = WANTED[file];
      const isRegular = entry.type === "File" && !entry.path.endsWith("/");
      if (
        !isRegular ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        entry.size > maxBytes
      ) {
        found.delete(file);
        return;
      }

      const data = Buffer.from(await entry.bytes());
      if (data.byteLength > maxBytes) {
        found.delete(file);
        return;
      }
      found.set(file, data);
    },
  });

  return found;
}

/**
 * Streams the entry's tarball to a scratch file, verifies its SHA-512 against `manifest.integrity`
 * before opening it, extracts only bounded regular package-root wanted files into `dest`, clears
 * any stale files or past markers in `dest`, and writes the current extraction marker.
 */
async function downloadAndExtract(
  manifest: Manifest,
  dest: string,
  { fetchImpl = fetch, signal, timeoutMs }: AssetOptions,
): Promise<void> {
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-index-assets-"));
  try {
    const tgzPath = path.join(staging, "asset.tgz");
    const { size, integrity } = await downloadToFile(tarballUrl(manifest), tgzPath, {
      fetchImpl,
      headers: { "user-agent": USER_AGENT },
      redirect: "follow",
      ...(signal !== undefined ? { signal } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    if (size === 0 || integrity !== manifest.integrity) {
      throw new Error(
        `${manifest.name}@${manifest.version}: the served tarball is not the one the manifest pins`,
      );
    }
    const extractedFiles = await extractWantedFromTarball(tgzPath);
    const destStat = await fsp.lstat(dest).catch(() => undefined);
    if (destStat !== undefined && !destStat.isDirectory()) {
      await fsp.rm(dest, { force: true });
    }
    await fsp.mkdir(dest, { recursive: true });
    for (const entry of await fsp.readdir(dest)) {
      await fsp.rm(path.join(dest, entry), { recursive: true, force: true });
    }
    for (const [file, data] of extractedFiles) {
      await fsp.writeFile(path.join(dest, file), data);
    }
    await fsp.writeFile(path.join(dest, EXTRACTED_MARKER), markerContent(manifest));
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
}

async function isBoundedFile(full: string, file: WantedFile): Promise<boolean> {
  const stat = await fsp.lstat(full).catch(() => undefined);
  return stat?.isFile() === true && stat.size <= WANTED[file];
}

/** Reads a cached wanted file only when it is a regular file within its cap. */
async function readBounded(dir: string, file: WantedFile): Promise<Buffer | null> {
  const full = path.join(dir, file);
  return (await isBoundedFile(full, file)) ? fsp.readFile(full) : null;
}

export interface AssetOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Fills the published tree's asset cache for one entry and answers the URLs it will be
 * served at. The cache directory is the entry's name and version, so a rebuild of an
 * unchanged entry copies what it already has; one whose extraction predates a wanted file,
 * cap change, or integrity (see EXTRACTED_MARKER) downloads its tarball once more.
 */
export async function collectAssets(
  manifest: Manifest,
  cacheRoot: string,
  options: AssetOptions = {},
): Promise<EntryAssets> {
  const dir = path.join(cacheRoot, manifest.name, manifest.version);
  if (!extracted(dir, manifest)) {
    await downloadAndExtract(manifest, dir, options);
  }
  const base = `${PAGES_BASE_URL}/assets/${manifest.name}/${manifest.version}`;
  const mark = await readBounded(dir, "icon.svg");
  const hasReadme = await isBoundedFile(path.join(dir, "README.md"), "README.md");
  const colorIcon = await readBounded(dir, "color-icon.svg");
  return {
    ...(mark !== null
      ? {
          icon: `${base}/icon.svg`,
          iconIntegrity: integrityOf(mark),
          ...(isTintableSvg(mark.toString("utf8")) ? { iconTint: true as const } : {}),
        }
      : {}),
    ...(hasReadme ? { readme: `${base}/README.md` } : {}),
    ...(colorIcon !== null
      ? {
          colorIcon: `${base}/color-icon.svg`,
          colorIconIntegrity: integrityOf(colorIcon),
        }
      : {}),
  };
}

/**
 * Copies only allowlisted, bounded regular asset files from the cache into the published tree,
 * skipping all dot-files/markers, symlinks, extra files, and oversized leftovers.
 */
export function publishAssets(cacheRoot: string, dest: string): void {
  if (fs.lstatSync(cacheRoot, { throwIfNoEntry: false })?.isDirectory() !== true) return;

  const visit = (srcDir: string, relParts: string[], leafDepth: number): void => {
    for (const name of fs.readdirSync(srcDir)) {
      if (name.startsWith(".")) continue;
      const srcPath = path.join(srcDir, name);
      const stat = fs.lstatSync(srcPath);
      if (relParts.length < leafDepth) {
        if (stat.isDirectory()) {
          const nextLeaf = relParts.length === 0 ? (name.startsWith("@") ? 3 : 2) : leafDepth;
          visit(srcPath, [...relParts, name], nextLeaf);
        }
        continue;
      }
      const file = wantedFile(name);
      if (file === undefined || !stat.isFile() || stat.size > WANTED[file]) continue;
      const targetDir = path.join(dest, ...relParts);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.copyFileSync(srcPath, path.join(targetDir, file));
    }
  };

  visit(cacheRoot, [], 2);
}
