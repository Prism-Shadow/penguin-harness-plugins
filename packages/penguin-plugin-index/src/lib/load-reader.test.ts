/**
 * Loading the readers that harness releases publish.
 *
 * - Every version published from the floor up is loaded, oldest first; an older one is not.
 * - Each is the release's own code, imported through its package's `exports` entry for the
 *   reader, unpacked from the tarball the registry serves.
 * - A tarball whose bytes are not the registry's integrity is never run: that version fails to
 *   load, named, and the others still load.
 * - A version whose package has no reader export fails to load, named.
 * - A release's files run as published, and the packages they import resolve to the checker's
 *   own copies; one the checker does not carry fails that version, naming the package and the
 *   file that imports it.
 * - A registry that cannot be read is a failure, not an empty list of readers.
 * - A reader in source loads from its file, with every module of its checkout it imports by the
 *   `.js` name its build emits, and the packages it imports from the checker's own dependencies.
 * - A reader in source that imports something neither its checkout nor the checker has fails to
 *   load, naming the import.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { filesUnder, packArchive } from "@prismshadow/penguin-plugin-index";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publishedReaders, sourceReader } from "./load-reader.js";

const PKG = "@acme/core";
const EXPORT = "./plugin-index";

const sha512 = (bytes: Uint8Array) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

const tarballUrl = (version: string) =>
  `https://registry.npmjs.org/@acme/core/-/core-${version}.tgz`;

/**
 * A published reader package as `npm pack` lays one out. By default its reader answers its own
 * version; `files` (path under the package to contents) lays out a different build instead.
 */
async function readerTarball(
  version: string,
  exports: unknown,
  files: Record<string, string> = {
    "dist/plugin/index-document.js":
      `export function parsePluginIndex(data, source, options) {\n` +
      `  return { reader: ${JSON.stringify(version)}, data, source, options };\n}\n`,
  },
): Promise<Buffer> {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-reader-pkg-"));
  fs.writeFileSync(
    path.join(staging, "package.json"),
    JSON.stringify({ name: PKG, version, type: "module", exports }),
  );
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(staging, name)), { recursive: true });
    fs.writeFileSync(path.join(staging, name), text);
  }
  const bytes = await packArchive(await filesUnder(staging, "package"));
  fs.rmSync(staging, { recursive: true, force: true });
  return bytes;
}

const READER_EXPORTS = {
  [EXPORT]: {
    types: "./dist/plugin/index-document.d.ts",
    import: "./dist/plugin/index-document.js",
  },
};

interface Published {
  bytes: Buffer;
  /** The integrity the registry reports, the bytes' own unless a test says otherwise. */
  integrity?: string;
}

/** The registry: the package's document and each version's tarball. */
function registry(published: Record<string, Published>): typeof fetch {
  const packument = {
    name: PKG,
    versions: Object.fromEntries(
      Object.entries(published).map(([version, { bytes, integrity }]) => [
        version,
        { version, dist: { tarball: tarballUrl(version), integrity: integrity ?? sha512(bytes) } },
      ]),
    ),
  };
  return (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `https://registry.npmjs.org/${encodeURIComponent(PKG)}`) {
      return new Response(JSON.stringify(packument));
    }
    const version = Object.keys(published).find((v) => tarballUrl(v) === url);
    return version === undefined
      ? new Response("not found", { status: 404 })
      : new Response(published[version]!.bytes);
  }) as typeof fetch;
}

describe("publishedReaders", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-readers-"));
  });
  afterEach(() => fs.rmSync(workDir, { recursive: true, force: true }));

  it("loads every version from the floor up, oldest first, each through its reader export", async () => {
    const fetchImpl = registry({
      "0.2.20": { bytes: await readerTarball("0.2.20", READER_EXPORTS) },
      "0.2.18": { bytes: await readerTarball("0.2.18", READER_EXPORTS) },
      "0.2.19": { bytes: await readerTarball("0.2.19", READER_EXPORTS) },
      "0.2.19-rc.1": { bytes: await readerTarball("0.2.19-rc.1", READER_EXPORTS) },
    });
    const { readers, failures } = await publishedReaders(PKG, EXPORT, "0.2.19", workDir, {
      fetchImpl,
    });
    expect(failures).toEqual([]);
    expect(readers.map((reader) => reader.label)).toEqual([
      "@acme/core@0.2.19",
      "@acme/core@0.2.20",
    ]);
    expect(readers.map((reader) => reader.parse([], "index.json", { icons: "drop" }))).toEqual([
      { reader: "0.2.19", data: [], source: "index.json", options: { icons: "drop" } },
      { reader: "0.2.20", data: [], source: "index.json", options: { icons: "drop" } },
    ]);
  });

  it("never runs a tarball that is not the registry's, and still loads the others", async () => {
    const fetchImpl = registry({
      "0.2.19": {
        bytes: await readerTarball("0.2.19", READER_EXPORTS),
        integrity: sha512(new Uint8Array([1, 2, 3])),
      },
      "0.2.20": { bytes: await readerTarball("0.2.20", READER_EXPORTS) },
    });
    const { readers, failures } = await publishedReaders(PKG, EXPORT, "0.2.19", workDir, {
      fetchImpl,
    });
    expect(readers.map((reader) => reader.label)).toEqual(["@acme/core@0.2.20"]);
    expect(failures).toEqual([
      { label: "@acme/core@0.2.19", error: expect.stringContaining("the registry pins") },
    ]);
    expect(fs.existsSync(path.join(workDir, "0.2.19"))).toBe(false);
  });

  it("names a version whose package has no reader export", async () => {
    const fetchImpl = registry({
      "0.2.19": { bytes: await readerTarball("0.2.19", { ".": "./dist/index.js" }) },
    });
    expect(await publishedReaders(PKG, EXPORT, "0.2.19", workDir, { fetchImpl })).toEqual({
      readers: [],
      failures: [
        { label: "@acme/core@0.2.19", error: '@acme/core@0.2.19 has no "./plugin-index" export' },
      ],
    });
  });

  /** A reader built the way core builds one: its entry re-exports a chunk shared with the rest. */
  const chunkedReader = (chunk: string) => ({
    "dist/plugin/index-document.js": 'export { parsePluginIndex } from "../chunk-4F2K.js";\n',
    "dist/chunk-4F2K.js": chunk,
  });

  it("runs a release whose reader imports a package, with the checker's copy of it", async () => {
    const fetchImpl = registry({
      "0.2.22": {
        bytes: await readerTarball(
          "0.2.22",
          READER_EXPORTS,
          chunkedReader(
            'import semver from "semver";\n' +
              "export function parsePluginIndex(data) {\n" +
              '  return data.filter((row) => semver.satisfies(row.version, ">=0.2.19"));\n}\n',
          ),
        ),
      },
    });
    const { readers, failures } = await publishedReaders(PKG, EXPORT, "0.2.19", workDir, {
      fetchImpl,
    });
    expect(failures).toEqual([]);
    expect(readers.map((reader) => reader.label)).toEqual(["@acme/core@0.2.22"]);
    const rows = [{ version: "0.2.18" }, { version: "0.2.19" }, { version: "1.0.0" }];
    expect(readers[0]!.parse(rows, "index.json")).toEqual([
      { version: "0.2.19" },
      { version: "1.0.0" },
    ]);
  });

  it("names the package and the file when a release imports one the checker lacks", async () => {
    const fetchImpl = registry({
      "0.2.21": { bytes: await readerTarball("0.2.21", READER_EXPORTS) },
      "0.2.22": {
        bytes: await readerTarball(
          "0.2.22",
          READER_EXPORTS,
          chunkedReader(
            'import { rule } from "@acme/not-installed";\n' +
              "export function parsePluginIndex(data) {\n  return { rule, data };\n}\n",
          ),
        ),
      },
    });
    const { readers, failures } = await publishedReaders(PKG, EXPORT, "0.2.19", workDir, {
      fetchImpl,
    });
    expect(readers.map((reader) => reader.label)).toEqual(["@acme/core@0.2.21"]);
    expect(failures).toEqual([
      {
        label: "@acme/core@0.2.22",
        error: expect.stringMatching(/@acme\/not-installed.*chunk-4F2K\.js/s),
      },
    ]);
  });

  it("fails, rather than finding no reader, when the registry cannot be read", async () => {
    const down = (async () => new Response("unavailable", { status: 503 })) as typeof fetch;
    expect(await publishedReaders(PKG, EXPORT, "0.2.19", workDir, { fetchImpl: down })).toEqual({
      readers: [],
      failures: [{ label: "@acme/core@>=0.2.19", error: expect.stringContaining("HTTP 503") }],
    });
  });
});

describe("sourceReader", () => {
  let checkout: string;
  let workDir: string;
  beforeEach(() => {
    checkout = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-reader-src-"));
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "penguin-readers-"));
  });
  afterEach(() => {
    fs.rmSync(checkout, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  /** Writes `files` (relative path to TypeScript source) into the checkout. */
  function sources(files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(checkout, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }

  const reader = () => path.join(checkout, "plugin/index-document.ts");

  it("loads the reader a harness checkout carries in source", async () => {
    sources({
      "plugin/index-document.ts":
        "export function parsePluginIndex(data: unknown): unknown {\n  return { main: data };\n}\n",
    });
    const loaded = await sourceReader("penguin-harness main", reader(), workDir);
    expect(loaded.label).toBe("penguin-harness main");
    expect(loaded.parse([1], "index.json")).toEqual({ main: [1] });
  });

  it("brings along the modules the reader imports by their built .js names", async () => {
    sources({
      "plugin/index-document.ts":
        'import { compatible } from "./compatibility.js";\n' +
        'import { rowName } from "../shared/rows.js";\n' +
        "export function parsePluginIndex(data: unknown[]): unknown {\n" +
        "  return data.map((row) => ({ row: rowName(row), compatible: compatible(row) }));\n}\n",
      "plugin/compatibility.ts":
        "export const compatible = (row: unknown): boolean => typeof row === 'string';\n",
      "shared/rows.ts": "export const rowName = (row: unknown): string => `row ${String(row)}`;\n",
    });
    const loaded = await sourceReader("penguin-harness main", reader(), workDir);
    expect(loaded.parse(["a", 2], "index.json")).toEqual([
      { row: "row a", compatible: true },
      { row: "row 2", compatible: false },
    ]);
  });

  it("resolves a package the reader imports from the checker's own dependencies", async () => {
    sources({
      "plugin/index-document.ts":
        'import semver from "semver";\n' +
        "export function parsePluginIndex(data: string[]): unknown {\n" +
        '  return data.filter((version) => semver.satisfies(version, ">=0.2.19"));\n}\n',
    });
    const loaded = await sourceReader("penguin-harness main", reader(), workDir);
    expect(loaded.parse(["0.2.18", "0.2.19", "0.3.0"], "index.json")).toEqual(["0.2.19", "0.3.0"]);
  });

  it("fails naming an import that neither the checkout nor the checker has", async () => {
    sources({
      "plugin/index-document.ts":
        'import { compatible } from "./compatibility.js";\n' +
        'import { rule } from "@acme/not-installed";\n' +
        "export function parsePluginIndex(data: unknown): unknown {\n" +
        "  return { compatible, rule, data };\n}\n",
    });
    const load = sourceReader("penguin-harness main", reader(), workDir);
    await expect(load).rejects.toThrow(/Could not resolve "\.\/compatibility\.js"/);
    await expect(load).rejects.toThrow(/Could not resolve "@acme\/not-installed"/);
  });
});
