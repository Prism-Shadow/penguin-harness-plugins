import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packageIntegrity, type Manifest, type NpmRunner } from "@prismshadow/penguin-plugin-index";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkAgainstNpm, checkChannels, entryPointOf, repositoryUrl } from "./npm.js";

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "npm-test-"));
afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }));

const NAME = "@acme/widgets";
const VERSION = "1.2.3";
const LOCK = "{}";

const GOOD_PACKAGE_JSON = JSON.stringify({
  name: NAME,
  version: VERSION,
  type: "module",
  main: "./dist/index.js",
});

const GOOD = {
  "node_modules/@acme/widgets/package.json": GOOD_PACKAGE_JSON,
  "node_modules/@acme/widgets/dist/index.js": "export function activate(ctx) {}\n",
};

function write(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, ...name.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

/** An npm that "installs" `files` into the prefix, as `npm ci` would lay them out. */
function fakeNpm(files: Record<string, string>): NpmRunner {
  return async (args, cwd) => {
    expect(args[0]).toBe("ci");
    write(cwd, files);
  };
}

/** The integrity `files` install to — computed the way a submitter's `pnpm new-entry` does. */
async function integrityOf(files: Record<string, string>): Promise<string> {
  const prefix = fs.mkdtempSync(path.join(workDir, "expected-"));
  write(prefix, files);
  return (await packageIntegrity(path.join(prefix, "node_modules/@acme/widgets"), prefix))
    .integrity;
}

let MANIFEST: Manifest;
beforeAll(async () => {
  MANIFEST = {
    name: NAME,
    version: VERSION,
    description: "Widget tools for PenguinHarness.",
    authors: ["Ada <@ada>"],
    license: "MIT",
    repository: "https://github.com/acme/widgets",
    categories: ["software-development"],
    owners: ["ada"],
    integrity: `sha512-${Buffer.from("ab".repeat(64), "hex").toString("base64")}`,
    channels: [{ kind: "npm" }],
  };
});

function registry(overrides: Record<string, unknown> = {}): typeof fetch {
  const version = {
    version: VERSION,
    description: MANIFEST.description,
    license: MANIFEST.license,
    repository: { type: "git", url: `git+${MANIFEST.repository}.git` },
    ...overrides,
  };
  const packument = { name: NAME, versions: { [VERSION]: version } };
  return (async () => new Response(JSON.stringify(packument), { status: 200 })) as typeof fetch;
}

describe("entryPointOf", () => {
  it("prefers exports over main and falls back to index.js", () => {
    expect(entryPointOf({ version: "1", exports: { ".": { import: "./a.js" } } })).toBe("./a.js");
    expect(entryPointOf({ version: "1", exports: "./b.js", main: "./c.js" })).toBe("./b.js");
    expect(entryPointOf({ version: "1", main: "./c.js" })).toBe("./c.js");
    expect(entryPointOf({ version: "1" })).toBe("index.js");
  });
});

describe("repositoryUrl", () => {
  it("normalizes npm's repository shapes and shorthands to a bare https URL", () => {
    const want = "https://github.com/acme/widgets";
    for (const value of [
      "github:acme/widgets",
      "acme/widgets",
      "git://github.com/acme/widgets.git",
      { type: "git", url: "git+https://github.com/acme/widgets.git" },
      "https://github.com/acme/widgets/",
    ]) {
      expect(repositoryUrl(value), JSON.stringify(value)).toBe(want);
    }
  });
});

describe("checkAgainstNpm", () => {
  it("passes an entry whose lock installs a loadable package", async () => {
    expect(
      await checkAgainstNpm(MANIFEST, LOCK, { fetchImpl: registry(), npm: fakeNpm(GOOD) }),
    ).toEqual([]);
  });

  it("counts a hoisted dependency as part of the package", async () => {
    const withDep = {
      ...GOOD,
      "node_modules/@acme/widgets/package.json": JSON.stringify({
        ...JSON.parse(GOOD_PACKAGE_JSON),
        dependencies: { left: "1.0.0" },
      }),
      "node_modules/left/package.json": JSON.stringify({ name: "left", version: "1.0.0" }),
    };
    expect(
      await checkAgainstNpm(MANIFEST, LOCK, { fetchImpl: registry(), npm: fakeNpm(withDep) }),
    ).toEqual([]);
  });

  it("reports an entry point missing from the package", async () => {
    const { "node_modules/@acme/widgets/dist/index.js": _entry, ...changed } = GOOD;
    const manifest = { ...MANIFEST, integrity: await integrityOf(changed) };
    expect(
      await checkAgainstNpm(manifest, LOCK, { fetchImpl: registry(), npm: fakeNpm(changed) }),
    ).toEqual([expect.stringContaining("is missing from the published package")]);
  });

  it("reports a lock npm cannot install", async () => {
    const npm: NpmRunner = async () => {
      throw new Error("npm ci failed: lock out of sync");
    };
    expect(await checkAgainstNpm(MANIFEST, LOCK, { fetchImpl: registry(), npm })).toEqual([
      expect.stringContaining("installing from package-lock.json failed"),
    ]);
  });

  it("accepts an entry that exports no activate function", async () => {
    const files = {
      ...GOOD,
      "node_modules/@acme/widgets/dist/index.js": "export default { modules: [] };\n",
    };
    const manifest = { ...MANIFEST, integrity: await integrityOf(files) };
    expect(
      await checkAgainstNpm(manifest, LOCK, { fetchImpl: registry(), npm: fakeNpm(files) }),
    ).toEqual([]);
  });

  it("reports a CommonJS package", async () => {
    const files = {
      "node_modules/@acme/widgets/package.json": JSON.stringify({
        name: NAME,
        main: "./dist/index.js",
      }),
      "node_modules/@acme/widgets/dist/index.js": "exports.value = 1;\n",
    };
    const manifest = { ...MANIFEST, integrity: await integrityOf(files) };
    expect(
      await checkAgainstNpm(manifest, LOCK, { fetchImpl: registry(), npm: fakeNpm(files) }),
    ).toEqual([expect.stringContaining('"type": "module"')]);
  });

  it("reports metadata drift against the published package", async () => {
    const problems = await checkAgainstNpm(MANIFEST, LOCK, {
      fetchImpl: registry({
        license: "Apache-2.0",
        description: "Something else.",
        deprecated: "moved",
      }),
      npm: fakeNpm(GOOD),
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining("deprecated"),
        expect.stringContaining("license mismatch"),
        expect.stringContaining("description does not match"),
      ]),
    );
  });

  it("passes a registry that serves the tarball where index.json says it does", async () => {
    const fetchImpl = registry({
      dist: { tarball: "https://registry.npmjs.org/@acme/widgets/-/widgets-1.2.3.tgz" },
    });
    expect(await checkAgainstNpm(MANIFEST, LOCK, { fetchImpl, npm: fakeNpm(GOOD) })).toEqual([]);
  });

  it("reports a registry that serves the tarball elsewhere than index.json says", async () => {
    const fetchImpl = registry({
      dist: { tarball: "https://registry.npmjs.org/@acme/widgets/-/widgets-1.2.3-moved.tgz" },
    });
    expect(await checkAgainstNpm(MANIFEST, LOCK, { fetchImpl, npm: fakeNpm(GOOD) })).toEqual([
      expect.stringContaining("the address index.json publishes for the npm channel"),
    ]);
  });

  it("reports a version that is not published", async () => {
    const problems = await checkAgainstNpm({ ...MANIFEST, version: "9.9.9" }, LOCK, {
      fetchImpl: registry(),
      npm: fakeNpm(GOOD),
    });
    expect(problems).toEqual([expect.stringContaining("is not published on npm")]);
  });
});

describe("checkChannels", () => {
  const CHANNEL_URL = "https://github.com/acme/widgets/releases/download/v1.2.3/widgets-1.2.3.tgz";

  function serving(body: Buffer | number): typeof fetch {
    return (async () =>
      new Response(typeof body === "number" ? "" : body, {
        status: typeof body === "number" ? body : 200,
      })) as typeof fetch;
  }

  it("passes a channel whose tarball hashes to its integrity and installs to the entry's content", async () => {
    const files = GOOD;
    const tarball = Buffer.from("fake tarball bytes");
    const manifest = {
      ...MANIFEST,
      integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
      channels: [{ kind: "github", url: CHANNEL_URL }],
    };
    const npm: NpmRunner = async (args, cwd) => {
      expect(args[0]).toBe("install");
      write(cwd, files);
    };
    expect(await checkChannels(manifest, { fetchImpl: serving(tarball), npm })).toEqual([]);
  });

  it("reports a tarball whose hash misses the channel's pin", async () => {
    const manifest = {
      ...MANIFEST,
      channels: [{ kind: "github", url: CHANNEL_URL }],
    };
    const problems = await checkChannels(manifest, {
      fetchImpl: serving(Buffer.from("x")),
      npm: async () => {},
    });
    expect(problems).toEqual([expect.stringContaining("the tarball's hash is")]);
  });

  it("reports a URL that does not answer", async () => {
    const manifest = {
      ...MANIFEST,
      channels: [{ kind: "github", url: CHANNEL_URL }],
    };
    const problems = await checkChannels(manifest, {
      fetchImpl: serving(404),
      npm: async () => {},
    });
    expect(problems).toEqual([expect.stringContaining("HTTP 404")]);
  });

  it("reports a tarball that installs to other content than the integrity names", async () => {
    const tarball = Buffer.from("fake tarball bytes");
    const manifest = {
      ...MANIFEST,
      integrity: `sha512-${createHash("sha512").update(Buffer.from("other bytes")).digest("base64")}`,
      channels: [{ kind: "github", url: CHANNEL_URL }],
    };
    const npm: NpmRunner = async (_args, cwd) => {
      write(cwd, GOOD);
    };
    const problems = await checkChannels(manifest, { fetchImpl: serving(tarball), npm });
    expect(problems).toEqual([expect.stringContaining("the tarball's hash is")]);
  });

  it("skips the npm channel — its checks live in checkAgainstNpm", async () => {
    const manifest = { ...MANIFEST, channels: [{ kind: "npm" }] };
    expect(await checkChannels(manifest, { fetchImpl: serving(404), npm: async () => {} })).toEqual(
      [],
    );
  });

  it("streams tarballs over 64 MiB and rejects hash mismatches before running npm", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    const tail = new Uint8Array(1024).fill(0x62);
    const fullChunks = 64;
    const totalBytes = fullChunks * chunk.byteLength + tail.byteLength;
    const hasher = createHash("sha512");
    for (let i = 0; i < fullChunks; i += 1) hasher.update(chunk);
    hasher.update(tail);
    const expectedIntegrity = `sha512-${hasher.digest("base64")}`;

    const streamOver64MiB = (async () => {
      let sent = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent < fullChunks) {
              sent += 1;
              controller.enqueue(chunk);
            } else if (sent === fullChunks) {
              sent += 1;
              controller.enqueue(tail);
            } else {
              controller.close();
            }
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    let installedSize = 0;
    const okManifest = {
      ...MANIFEST,
      integrity: expectedIntegrity,
      channels: [{ kind: "github", url: CHANNEL_URL }],
    };
    const okNpm: NpmRunner = async (_args, cwd) => {
      installedSize = fs.statSync(path.join(cwd, "package.tgz")).size;
      write(cwd, GOOD);
    };
    expect(await checkChannels(okManifest, { fetchImpl: streamOver64MiB, npm: okNpm })).toEqual([]);
    expect(installedSize).toBe(totalBytes);

    let npmCalled = 0;
    const badManifest = {
      ...MANIFEST,
      integrity: `sha512-${createHash("sha512").update("wrong").digest("base64")}`,
      channels: [{ kind: "github", url: CHANNEL_URL }],
    };
    const badProblems = await checkChannels(badManifest, {
      fetchImpl: streamOver64MiB,
      npm: async () => {
        npmCalled += 1;
      },
    });
    expect(badProblems).toEqual([expect.stringContaining("the tarball's hash is")]);
    expect(npmCalled).toBe(0);
  });

  it("aborts a stalled URL download when its deadline expires before running npm", async () => {
    const stalledFetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
          },
        }),
        { status: 200 },
      )) as typeof fetch;

    let npmCalled = 0;
    const manifest = { ...MANIFEST, channels: [{ kind: "github", url: CHANNEL_URL }] };
    const problems = await checkChannels(manifest, {
      fetchImpl: stalledFetch,
      timeoutMs: 25,
      npm: async () => {
        npmCalled += 1;
      },
    });
    expect(problems).toEqual([expect.stringMatching(/timeout|timed out/i)]);
    expect(npmCalled).toBe(0);
  });

  it("aborts a URL download when the caller signal cancels before running npm", async () => {
    let npmCalled = 0;
    const ac = new AbortController();
    ac.abort(new Error("caller cancelled"));
    const manifest = { ...MANIFEST, channels: [{ kind: "github", url: CHANNEL_URL }] };
    const problems = await checkChannels(manifest, {
      fetchImpl: serving(Buffer.from("unused")),
      signal: ac.signal,
      npm: async () => {
        npmCalled += 1;
      },
    });
    expect(problems).toEqual([expect.stringContaining("caller cancelled")]);
    expect(npmCalled).toBe(0);
  });
});

describe("checkChannels official Node-only Linux x64 runtime", () => {
  const RT_NAME = "@prismshadow/penguin-runtime-node-linux-x64";
  const RT_VERSION = "24.18.0";
  const RT_URL =
    "https://github.com/Prism-Shadow/penguin-harness/releases/download/plugins/runtime-node/24.18.0/prismshadow-penguin-runtime-node-linux-x64-24.18.0.tgz";
  const RT_TARBALL = Buffer.from("official-runtime-tarball");

  function rtManifest(overrides: Partial<Manifest> = {}): Manifest {
    return {
      ...MANIFEST,
      name: RT_NAME,
      version: RT_VERSION,
      license: "Apache-2.0",
      repository: "https://github.com/Prism-Shadow/penguin-harness",
      integrity: `sha512-${createHash("sha512").update(RT_TARBALL).digest("base64")}`,
      channels: [{ kind: "github", url: RT_URL }],
      ...overrides,
    };
  }

  function installRuntime(
    pkgOverrides: Record<string, unknown> = {},
    mutate?: (pkgDir: string) => void,
  ): NpmRunner {
    return async (_args, cwd) => {
      const pkgDir = path.join(cwd, "node_modules", ...RT_NAME.split("/"));
      fs.mkdirSync(path.join(pkgDir, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: RT_NAME,
          version: RT_VERSION,
          license: "Apache-2.0",
          os: ["linux"],
          cpu: ["x64"],
          penguin: {
            kind: "runtime",
            runtime: "node",
            executable: "bin/node",
            os: ["linux"],
            arch: ["x64"],
          },
          ...pkgOverrides,
        }),
      );
      fs.writeFileSync(path.join(pkgDir, "LICENSE"), "Apache-2.0\n");
      fs.writeFileSync(path.join(pkgDir, "NODE-LICENSE"), "MIT\n");
      const nodeBin = path.join(pkgDir, "bin", "node");
      fs.writeFileSync(nodeBin, "binary");
      fs.chmodSync(nodeBin, 0o755);
      mutate?.(pkgDir);
    };
  }

  const serveRuntime = (async () =>
    new Response(new Uint8Array(RT_TARBALL), { status: 200 })) as typeof fetch;

  it("admits the official M1 runtime at its exact GitHub release URL", async () => {
    expect(
      await checkChannels(rtManifest(), { fetchImpl: serveRuntime, npm: installRuntime() }),
    ).toEqual([]);
  });

  it("rejects wrong URLs, mirrors, extra channels, and npm-only channels before fetching", async () => {
    let fetches = 0;
    const fetchImpl = (async () => {
      fetches += 1;
      return new Response("", { status: 200 });
    }) as typeof fetch;
    for (const channels of [
      [{ kind: "tarball", url: RT_URL }],
      [{ kind: "github", url: RT_URL.replace("Prism-Shadow", "evil") }],
      [{ kind: "github", url: RT_URL.replace("24.18.0", "24.19.0") }],
      [
        { kind: "github", url: RT_URL },
        { kind: "tarball", url: "https://mirror.example/x.tgz" },
      ],
      [{ kind: "npm" }],
    ]) {
      const problems = await checkChannels(rtManifest({ channels }), {
        fetchImpl,
        npm: async () => {},
      });
      expect(problems).toEqual([expect.stringContaining("must use only github channel")]);
    }
    expect(fetches).toBe(0);
  });

  it("rejects non-official names, mismatched metadata, JS entries/scripts/deps, symlinks, and non-exec bin/node", async () => {
    // Another package name cannot bypass the ordinary ESM probe even with runtime metadata.
    const impostor: NpmRunner = async (_args, cwd) => {
      await installRuntime({ name: "@prismshadow/fake-runtime" })([], cwd);
      fs.renameSync(
        path.join(cwd, "node_modules", ...RT_NAME.split("/")),
        path.join(cwd, "node_modules", "@prismshadow", "fake-runtime"),
      );
    };
    expect(
      await checkChannels(rtManifest({ name: "@prismshadow/fake-runtime" }), {
        fetchImpl: serveRuntime,
        npm: impostor,
      }),
    ).toEqual(expect.arrayContaining([expect.stringContaining('"type": "module"')]));

    // Malformed runtime packages under the official name are rejected statically.
    const badCases: Array<[string, NpmRunner]> = [
      ["must match", installRuntime({ version: "24.19.0" })],
      ["M1 Node runtime metadata", installRuntime({ os: ["darwin"] })],
      ["JS entry points", installRuntime({ scripts: { postinstall: "true" } })],
      ["JS entry points", installRuntime({ dependencies: { left: "1.0.0" } })],
      ["JS entry points", installRuntime({ type: "module", main: "./index.js" })],
      [
        "regular file",
        installRuntime({}, (dir) => {
          fs.unlinkSync(path.join(dir, "bin", "node"));
          fs.symlinkSync(path.join(dir, "LICENSE"), path.join(dir, "bin", "node"));
        }),
      ],
      [
        "symlinks",
        installRuntime({}, (dir) => {
          fs.rmSync(path.join(dir, "bin"), { recursive: true, force: true });
          fs.symlinkSync(dir, path.join(dir, "bin"));
        }),
      ],
      ["NODE-LICENSE", installRuntime({}, (dir) => fs.unlinkSync(path.join(dir, "NODE-LICENSE")))],
    ];
    if (process.platform !== "win32") {
      badCases.push([
        "must be executable",
        installRuntime({}, (dir) => fs.chmodSync(path.join(dir, "bin", "node"), 0o644)),
      ]);
    }
    for (const [needle, npm] of badCases) {
      const problems = await checkChannels(rtManifest(), { fetchImpl: serveRuntime, npm });
      expect(problems.join(" ")).toContain(needle);
    }
  });
});
