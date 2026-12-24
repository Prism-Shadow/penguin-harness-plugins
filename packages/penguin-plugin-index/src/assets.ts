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
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Manifest } from "@prismshadow/penguin-plugin-index";
import { npmTarballUrl } from "./lib/channels.js";

const execFileAsync = promisify(execFile);

const FETCH_TIMEOUT_MS = 60_000;
/** A tarball worth opening: at most the size CI already accepts for a whole entry. */
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;

/** The user agent the index repository's own fetches go out as (see lib/npm.ts's registry reads). */
const USER_AGENT = "penguin-harness-plugins (index build)";

/** The site's own base URL: where the published tree is served. */
export const PAGES_BASE_URL = (
  process.env.PAGES_BASE_URL ?? "https://prism-shadow.github.io/penguin-harness-plugins"
).replace(/\/+$/, "");

/**
 * The files an entry's card and detail view are drawn from, at the package root, each with the
 * most bytes this site serves of it (`Infinity`: no cap of its own). A file over its cap is not
 * kept, so the entry carries no URL for it.
 */
const WANTED = {
  "icon.svg": Infinity,
  "README.md": Infinity,
  "color-icon.svg": 256 * 1024,
} as const;

export type WantedFile = keyof typeof WANTED;

/**
 * Written into an entry's cache directory once an extraction has looked for every wanted file,
 * naming them. A directory whose marker does not name exactly the files wanted now — one filled
 * before `color-icon.svg` was wanted has no marker at all — is extracted again on the next
 * build, so a file added to the list reaches the entries cached before it. Never published.
 */
const EXTRACTED_MARKER = ".extracted";
const MARKER_CONTENT = `${Object.keys(WANTED).join("\n")}\n`;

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

async function download(url: string, fetchImpl: typeof fetch): Promise<Uint8Array> {
  const res = await fetchImpl(url, {
    headers: { "user-agent": USER_AGENT },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_TARBALL_BYTES) throw new Error(`${url} is over the size limit`);
  return bytes;
}

/** Whether `dir` holds an extraction that looked for every file wanted now. */
function extracted(dir: string): boolean {
  try {
    return fs.readFileSync(path.join(dir, EXTRACTED_MARKER), "utf8") === MARKER_CONTENT;
  } catch {
    return false;
  }
}

/**
 * Opens the tarball and copies the wanted package-root files into `dest` — regular files
 * within their cap only — then marks the directory extracted. A wanted file the tarball does
 * not carry (or carries over its cap) is removed from `dest`, so the directory holds exactly
 * what this tarball serves.
 */
async function extract(bytes: Uint8Array, dest: string): Promise<void> {
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), "penguin-index-assets-"));
  try {
    // Relative file names and a cwd: a Windows path carries a drive letter, which GNU tar
    // reads as a remote host name.
    await fsp.writeFile(path.join(staging, "asset.tgz"), bytes);
    await execFileAsync("tar", ["-xzf", "asset.tgz", "package"], { cwd: staging });
    await fsp.mkdir(dest, { recursive: true });
    for (const [file, maxBytes] of Object.entries(WANTED)) {
      const from = path.join(staging, "package", file);
      const stat = await fsp.lstat(from).catch(() => undefined);
      if (stat?.isFile() === true && stat.size <= maxBytes) {
        await fsp.copyFile(from, path.join(dest, file));
      } else {
        await fsp.rm(path.join(dest, file), { force: true });
      }
    }
    await fsp.writeFile(path.join(dest, EXTRACTED_MARKER), MARKER_CONTENT);
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
}

export interface AssetOptions {
  fetchImpl?: typeof fetch;
}

/**
 * Fills the published tree's asset cache for one entry and answers the URLs it will be
 * served at. The cache directory is the entry's name and version, so a rebuild of an
 * unchanged entry copies what it already has; one whose extraction predates a wanted file
 * (see EXTRACTED_MARKER) downloads its tarball once more.
 */
export async function collectAssets(
  manifest: Manifest,
  cacheRoot: string,
  { fetchImpl = fetch }: AssetOptions = {},
): Promise<EntryAssets> {
  const dir = path.join(cacheRoot, manifest.name, manifest.version);
  if (!extracted(dir)) {
    const bytes = await download(tarballUrl(manifest), fetchImpl);
    if (bytes.byteLength === 0 || integrityOf(bytes) !== manifest.integrity) {
      throw new Error(
        `${manifest.name}@${manifest.version}: the served tarball is not the one the manifest pins`,
      );
    }
    await extract(bytes, dir);
  }
  const have = (file: WantedFile) => fs.existsSync(path.join(dir, file));
  const base = `${PAGES_BASE_URL}/assets/${manifest.name}/${manifest.version}`;
  const mark = have("icon.svg") ? await fsp.readFile(path.join(dir, "icon.svg")) : null;
  return {
    ...(mark !== null
      ? {
          icon: `${base}/icon.svg`,
          iconIntegrity: integrityOf(mark),
          ...(isTintableSvg(mark.toString("utf8")) ? { iconTint: true as const } : {}),
        }
      : {}),
    ...(have("README.md") ? { readme: `${base}/README.md` } : {}),
    ...(have("color-icon.svg")
      ? {
          colorIcon: `${base}/color-icon.svg`,
          colorIconIntegrity: integrityOf(await fsp.readFile(path.join(dir, "color-icon.svg"))),
        }
      : {}),
  };
}

/**
 * Copies the asset cache into the published tree: the extracted files, never the cache's own
 * markers.
 */
export function publishAssets(cacheRoot: string, dest: string): void {
  if (!fs.existsSync(cacheRoot)) return;
  fs.cpSync(cacheRoot, dest, {
    recursive: true,
    filter: (src) => path.basename(src) !== EXTRACTED_MARKER,
  });
}
