/**
 * The asset cache the published tree carries: each listed entry's `icon.svg`, `README.md`
 * and `color-icon.svg`, read out of the one tarball the entry's manifest pins and served from
 * this site.
 *
 * - A tarball whose bytes are not what the manifest's `integrity` names is refused, and
 *   the refusal names the entry: the cache must hold the package's own files, not
 *   whatever answered the URL.
 * - The files come from the package root (`package/icon.svg`, `package/README.md`,
 *   `package/color-icon.svg`); a package that ships none yields none.
 * - The colour icon is served with the sha512 of its served bytes, and only up to 256 KiB:
 *   a larger one is not served at all.
 * - The mark (`icon.svg`) is served with the sha512 of its served bytes too, and says it is a
 *   mark the host tints (`iconTint`) when every paint it names is `currentColor` or `none`; a
 *   drawing in colours of its own, or one that names no paint, says nothing.
 * - The cache is addressed by name and version: a second call for an entry whose files are
 *   already cached fetches nothing, while an entry cached before the colour icon was
 *   extracted fetches its tarball once more and gains it.
 * - The published tree holds the extracted files and nothing of the cache's own.
 * - The tarball comes from the first channel that names an address; an entry with only the
 *   npm channel is fetched from the registry's address of its name and version.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { filesUnder, packArchive, type Manifest } from "@prismshadow/penguin-plugin-index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGES_BASE_URL, collectAssets, publishAssets } from "./assets.js";

const MANIFEST: Manifest = {
  name: "@acme/widgets",
  version: "1.2.3",
  description: "Widgets.",
  authors: ["Ada <@ada>"],
  license: "MIT",
  repository: "https://github.com/acme/widgets",
  categories: ["software-development"],
  owners: ["ada"],
  integrity: "",
  channels: [],
};

/** A tarball shaped like `npm pack`'s: everything under `package/`, gzipped. */
async function tarballOf(files: Record<string, string>): Promise<Buffer> {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-assets-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(staging, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const bytes = await packArchive(await filesUnder(staging, "package"));
  fs.rmSync(staging, { recursive: true, force: true });
  return bytes;
}

/** A fetch that answers every call with one body, and counts them. */
function serving(body: Buffer): { fetch: typeof fetch; calls: { url: string }[] } {
  const calls: { url: string }[] = [];
  const impl = async (input: string | URL | Request): Promise<Response> => {
    calls.push({ url: input instanceof Request ? input.url : String(input) });
    return new Response(body);
  };
  return { fetch: impl as typeof fetch, calls };
}

const sha512 = (bytes: Uint8Array) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/** An SVG document of exactly `bytes` bytes. */
const svgOfSize = (bytes: number) => `<svg>${" ".repeat(bytes - "<svg></svg>".length)}</svg>`;

interface RawTarEntry {
  name: string;
  content?: string | Buffer;
  typeflag?: string;
  linkname?: string;
}

/** Builds a minimal gzipped ustar archive with arbitrary paths and entry types. */
function rawTarball(entries: RawTarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data =
      entry.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write(entry.typeflag ?? "0", 156, 1, "ascii");
    if (entry.linkname !== undefined) header.write(entry.linkname, 157, 100, "utf8");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const COLOR_ICON = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" fill="#f4a"/></svg>`;

describe("collectAssets", () => {
  let cache: string;
  beforeEach(() => {
    cache = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-assets-cache-"));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(cache, { recursive: true, force: true });
  });

  it("extracts the package's icon and readme and answers the URLs this site serves them at", async () => {
    const bytes = await tarballOf({
      "icon.svg": "<svg></svg>",
      "README.md": "# Widgets",
      "package.json": '{"name":"@acme/widgets"}',
    });
    const manifest = { ...MANIFEST, integrity: sha512(bytes) };
    const { fetch, calls } = serving(bytes);
    const assets = await collectAssets(manifest, cache, { fetchImpl: fetch });
    expect(assets).toEqual({
      icon: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/icon.svg`,
      iconIntegrity: sha512(Buffer.from("<svg></svg>")),
      readme: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/README.md`,
    });
    expect(calls).toHaveLength(1);
    expect(fs.readFileSync(path.join(cache, "@acme/widgets/1.2.3/icon.svg"), "utf8")).toBe(
      "<svg></svg>",
    );
    expect(fs.readFileSync(path.join(cache, "@acme/widgets/1.2.3/README.md"), "utf8")).toBe(
      "# Widgets",
    );
  });

  it("answers neither URL when the package ships neither file", async () => {
    const bytes = await tarballOf({ "package.json": '{"name":"@acme/widgets"}' });
    const manifest = { ...MANIFEST, integrity: sha512(bytes) };
    const { fetch } = serving(bytes);
    expect(await collectAssets(manifest, cache, { fetchImpl: fetch })).toEqual({});
  });

  it("refuses a tarball the manifest does not pin, naming the entry", async () => {
    const bytes = await tarballOf({ "README.md": "tampered" });
    const manifest = { ...MANIFEST, integrity: sha512(new Uint8Array([1, 2, 3])) };
    const { fetch } = serving(bytes);
    await expect(collectAssets(manifest, cache, { fetchImpl: fetch })).rejects.toThrow(
      /@acme\/widgets@1\.2\.3/,
    );
    expect(fs.existsSync(path.join(cache, "@acme"))).toBe(false);
  });

  it("refuses a source that answers an error status", async () => {
    const dead = (async () => new Response("gone", { status: 404 })) as typeof fetch;
    await expect(
      collectAssets({ ...MANIFEST, integrity: sha512(new Uint8Array([1])) }, cache, {
        fetchImpl: dead,
      }),
    ).rejects.toThrow(/HTTP 404/);
  });

  it("fetches an npm-only entry's tarball from the registry's address of its version", async () => {
    const bytes = await tarballOf({ "README.md": "# Widgets" });
    const manifest = { ...MANIFEST, integrity: sha512(bytes), channels: [{ kind: "npm" }] };
    const { fetch, calls } = serving(bytes);
    await collectAssets(manifest, cache, { fetchImpl: fetch });
    expect(calls).toEqual([
      { url: "https://registry.npmjs.org/@acme/widgets/-/widgets-1.2.3.tgz" },
    ]);
  });

  it("copies from the cache instead of fetching again for an entry it already has", async () => {
    const bytes = await tarballOf({ "README.md": "# Widgets" });
    const manifest = { ...MANIFEST, integrity: sha512(bytes) };
    const { fetch, calls } = serving(bytes);
    await collectAssets(manifest, cache, { fetchImpl: fetch });
    expect(calls).toHaveLength(1);
    const again = await collectAssets(manifest, cache, { fetchImpl: fetch });
    expect(again).toEqual({
      readme: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/README.md`,
    });
    expect(calls).toHaveLength(1);
  });

  describe("the mark", () => {
    const MARK = `<svg xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor"><path d="M4 4h16"/></svg>`;
    const DRAWING = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" rx="14" fill="#2b3a55"/><path d="M8 8h4" stroke="currentColor"/></svg>`;

    it("publishes icon.svg with the sha512 of the bytes it serves, and says a currentColor mark is tinted", async () => {
      const bytes = await tarballOf({ "icon.svg": MARK });
      const manifest = { ...MANIFEST, integrity: sha512(bytes) };
      const assets = await collectAssets(manifest, cache, { fetchImpl: serving(bytes).fetch });
      expect(assets).toEqual({
        icon: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/icon.svg`,
        iconIntegrity: sha512(Buffer.from(MARK)),
        iconTint: true,
      });
      const served = fs.readFileSync(path.join(cache, "@acme/widgets/1.2.3/icon.svg"));
      expect(sha512(served)).toBe(assets.iconIntegrity);
    });

    it("says nothing of tint for an icon in colours of its own, or one that names no paint", async () => {
      for (const [version, svg] of [
        ["1.2.3", DRAWING],
        ["1.2.4", "<svg></svg>"],
      ] as const) {
        const bytes = await tarballOf({ "icon.svg": svg });
        const assets = await collectAssets(
          { ...MANIFEST, version, integrity: sha512(bytes) },
          cache,
          {
            fetchImpl: serving(bytes).fetch,
          },
        );
        expect(assets.iconIntegrity).toBe(sha512(Buffer.from(svg)));
        expect(assets).not.toHaveProperty("iconTint");
      }
    });

    it("pins and tints an icon cached by an earlier build without fetching it again", async () => {
      const bytes = await tarballOf({ "icon.svg": MARK });
      const manifest = { ...MANIFEST, integrity: sha512(bytes) };
      const { fetch, calls } = serving(bytes);
      await collectAssets(manifest, cache, { fetchImpl: fetch });
      const again = await collectAssets(manifest, cache, { fetchImpl: fetch });
      expect(calls).toHaveLength(1);
      expect(again.iconIntegrity).toBe(sha512(Buffer.from(MARK)));
      expect(again.iconTint).toBe(true);
    });
  });

  describe("the colour icon", () => {
    it("publishes the package's color-icon.svg with the sha512 of the bytes it serves", async () => {
      const bytes = await tarballOf({
        "icon.svg": "<svg></svg>",
        "color-icon.svg": COLOR_ICON,
        "package.json": '{"name":"@acme/widgets"}',
      });
      const manifest = { ...MANIFEST, integrity: sha512(bytes) };
      const assets = await collectAssets(manifest, cache, { fetchImpl: serving(bytes).fetch });
      expect(assets).toEqual({
        icon: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/icon.svg`,
        iconIntegrity: sha512(Buffer.from("<svg></svg>")),
        colorIcon: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/color-icon.svg`,
        colorIconIntegrity: sha512(Buffer.from(COLOR_ICON)),
      });
      const served = fs.readFileSync(path.join(cache, "@acme/widgets/1.2.3/color-icon.svg"));
      expect(served.toString("utf8")).toBe(COLOR_ICON);
      expect(sha512(served)).toBe(assets.colorIconIntegrity);
    });

    it("publishes neither colour-icon field for a package without color-icon.svg", async () => {
      const bytes = await tarballOf({ "icon.svg": "<svg></svg>", "README.md": "# Widgets" });
      const manifest = { ...MANIFEST, integrity: sha512(bytes) };
      const assets = await collectAssets(manifest, cache, { fetchImpl: serving(bytes).fetch });
      expect(assets.icon).toBeDefined();
      expect(assets).not.toHaveProperty("colorIcon");
      expect(assets).not.toHaveProperty("colorIconIntegrity");
    });

    it("serves one of at most 256 KiB and drops a larger one, keeping the package's other files", async () => {
      const atCap = await tarballOf({ "color-icon.svg": svgOfSize(256 * 1024) });
      const atCapAssets = await collectAssets({ ...MANIFEST, integrity: sha512(atCap) }, cache, {
        fetchImpl: serving(atCap).fetch,
      });
      expect(atCapAssets.colorIconIntegrity).toBe(sha512(Buffer.from(svgOfSize(256 * 1024))));

      const over = await tarballOf({
        "icon.svg": "<svg></svg>",
        "color-icon.svg": svgOfSize(256 * 1024 + 1),
      });
      const overAssets = await collectAssets(
        { ...MANIFEST, version: "1.2.4", integrity: sha512(over) },
        cache,
        { fetchImpl: serving(over).fetch },
      );
      expect(overAssets).toEqual({
        icon: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.4/icon.svg`,
        iconIntegrity: sha512(Buffer.from("<svg></svg>")),
      });
      expect(fs.existsSync(path.join(cache, "@acme/widgets/1.2.4/color-icon.svg"))).toBe(false);
    });

    it("reaches an entry cached before colour icons were extracted, fetching its tarball once", async () => {
      // What a build from before colour icons left behind: the icon and readme, nothing else.
      const dir = path.join(cache, "@acme/widgets/1.2.3");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "icon.svg"), "<svg></svg>");
      fs.writeFileSync(path.join(dir, "README.md"), "# Widgets");

      const bytes = await tarballOf({
        "icon.svg": "<svg></svg>",
        "README.md": "# Widgets",
        "color-icon.svg": COLOR_ICON,
      });
      const manifest = { ...MANIFEST, integrity: sha512(bytes) };
      const { fetch, calls } = serving(bytes);
      const rebuilt = await collectAssets(manifest, cache, { fetchImpl: fetch });
      expect(rebuilt.colorIcon).toBe(`${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/color-icon.svg`);
      expect(rebuilt.colorIconIntegrity).toBe(sha512(Buffer.from(COLOR_ICON)));
      expect(calls).toHaveLength(1);

      expect(await collectAssets(manifest, cache, { fetchImpl: fetch })).toEqual(rebuilt);
      expect(calls).toHaveLength(1);
    });
  });

  it("drops icon.svg over 512 KiB and README.md over 2 MiB while keeping bounded assets", async () => {
    const bytes = await tarballOf({
      "icon.svg": svgOfSize(512 * 1024 + 1),
      "README.md": "a".repeat(2 * 1024 * 1024 + 1),
      "color-icon.svg": COLOR_ICON,
    });
    const assets = await collectAssets({ ...MANIFEST, integrity: sha512(bytes) }, cache, {
      fetchImpl: serving(bytes).fetch,
    });
    expect(assets).toEqual({
      colorIcon: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/color-icon.svg`,
      colorIconIntegrity: sha512(Buffer.from(COLOR_ICON)),
    });
    expect(fs.existsSync(path.join(cache, "@acme/widgets/1.2.3/icon.svg"))).toBe(false);
    expect(fs.existsSync(path.join(cache, "@acme/widgets/1.2.3/README.md"))).toBe(false);
  });

  it("extracts ./package assets without writing unrelated tarball entries to the cache", async () => {
    const bytes = rawTarball([
      { name: "package/bin/large.bin", content: Buffer.alloc(1024 * 1024, 0x58) },
      { name: "./package/icon.svg", content: "<svg></svg>" },
    ]);
    const assets = await collectAssets({ ...MANIFEST, integrity: sha512(bytes) }, cache, {
      fetchImpl: serving(bytes).fetch,
    });
    expect(assets).toEqual({
      icon: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/icon.svg`,
      iconIntegrity: sha512(Buffer.from("<svg></svg>")),
    });
    expect(fs.readdirSync(path.join(cache, "@acme/widgets/1.2.3")).sort()).toEqual([
      ".extracted",
      "icon.svg",
    ]);
  });

  it("ignores traversal paths, symlinks, hardlinks, and linked package roots", async () => {
    const unsafeEntries = rawTarball([
      { name: "../package/icon.svg", content: "<svg>escape</svg>" },
      { name: "/package/icon.svg", content: "<svg>abs</svg>" },
      { name: "package/sub/../icon.svg", content: "<svg>dotdot</svg>" },
      { name: "package/README.md", typeflag: "2", linkname: "/etc/passwd" },
      { name: "package/color-icon.svg", typeflag: "1", linkname: "package/other.svg" },
    ]);
    expect(
      await collectAssets(
        { ...MANIFEST, version: "1.2.3", integrity: sha512(unsafeEntries) },
        cache,
        { fetchImpl: serving(unsafeEntries).fetch },
      ),
    ).toEqual({});

    const linkedRoot = rawTarball([
      { name: "package", typeflag: "2", linkname: "/tmp" },
      { name: "package/icon.svg", content: "<svg></svg>" },
    ]);
    expect(
      await collectAssets({ ...MANIFEST, version: "1.2.4", integrity: sha512(linkedRoot) }, cache, {
        fetchImpl: serving(linkedRoot).fetch,
      }),
    ).toEqual({});
  });

  it("invalidates pre-cap extraction markers and clears stale oversized files and past extras", async () => {
    const dir = path.join(cache, "@acme/widgets/1.2.3");
    seed(dir, {
      ".extracted": "icon.svg\nREADME.md\ncolor-icon.svg\n",
      ".markers": "legacy",
      "extra.txt": "stale",
      "icon.svg": svgOfSize(512 * 1024 + 1),
      "README.md": "a".repeat(2 * 1024 * 1024 + 1),
    });

    const bytes = await tarballOf({
      "icon.svg": svgOfSize(512 * 1024 + 1),
      "color-icon.svg": COLOR_ICON,
    });
    const manifest = { ...MANIFEST, integrity: sha512(bytes) };
    const { fetch, calls } = serving(bytes);
    const assets = await collectAssets(manifest, cache, { fetchImpl: fetch });
    expect(calls).toHaveLength(1);
    expect(assets).toEqual({
      colorIcon: `${PAGES_BASE_URL}/assets/@acme/widgets/1.2.3/color-icon.svg`,
      colorIconIntegrity: sha512(Buffer.from(COLOR_ICON)),
    });
    expect(fs.readdirSync(dir).sort()).toEqual([".extracted", "color-icon.svg"]);
    expect(await collectAssets(manifest, cache, { fetchImpl: fetch })).toEqual(assets);
    expect(calls).toHaveLength(1);
  });
});

function seed(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
}

describe("publishAssets", () => {
  let cache: string;
  let out: string;
  beforeEach(() => {
    cache = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-assets-cache-"));
    out = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-assets-out-"));
  });
  afterEach(() => {
    fs.rmSync(cache, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  });

  it("publishes only bounded regular wanted files and skips markers, extras, symlinks, and oversized leftovers", async () => {
    const scopedDir = path.join(cache, "@acme/widgets/1.2.3");
    seed(scopedDir, {
      "icon.svg": "<svg></svg>",
      "README.md": "# Widgets",
      "color-icon.svg": COLOR_ICON,
      ".extracted": "marker",
      ".markers": "legacy",
      "extra.txt": "stale",
    });
    seed(path.join(cache, "widgets/1.0.0"), {
      "icon.svg": "<svg></svg>",
      ".extracted": "old",
      "package.json": "{}",
    });
    const staleDir = path.join(cache, "@acme/widgets/1.2.4");
    seed(staleDir, {
      "icon.svg": svgOfSize(512 * 1024 + 1),
      "README.md": "a".repeat(2 * 1024 * 1024 + 1),
    });
    if (process.platform !== "win32") {
      fs.symlinkSync(path.join(scopedDir, "color-icon.svg"), path.join(staleDir, "color-icon.svg"));
    }

    publishAssets(cache, path.join(out, "assets"));
    expect(fs.readdirSync(path.join(out, "assets/@acme/widgets/1.2.3")).sort()).toEqual([
      "README.md",
      "color-icon.svg",
      "icon.svg",
    ]);
    expect(fs.readdirSync(path.join(out, "assets/widgets/1.0.0")).sort()).toEqual(["icon.svg"]);
    expect(fs.existsSync(path.join(out, "assets/@acme/widgets/1.2.4"))).toBe(false);
  });
});
