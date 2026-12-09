import { spawn } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  PublicDistVerificationError,
  extractEntryScript,
  extractPrecacheUrls,
  findCheckoutPathLeaks,
  normalizeAssetPath,
  sanitizePublicDist,
  stripSourceMappingReferences,
} from "./public-dist.ts"

const tempDirs: string[] = []

async function createTempDist(
  files: Record<string, string>,
): Promise<{ distDir: string; mapsDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "oreplay-public-dist-"))
  tempDirs.push(root)
  const distDir = join(root, "dist")
  const mapsDir = join(root, "sourcemaps")
  await mkdir(distDir, { recursive: true })
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = join(distDir, relativePath)
    await mkdir(join(filePath, ".."), { recursive: true })
    await writeFile(filePath, content, "utf8")
  }
  return { distDir, mapsDir }
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head><title>O-Replay</title></head>
  <body>
    <div id="root"></div>
    <script type="module" crossorigin src="/assets/index-SAMEHASH.js"></script>
    <script src="/registerSW.js"></script>
  </body>
</html>
`

const SW_JS = `define(["./workbox-abc"], function(s){
  s.precacheAndRoute([
    {url:"registerSW.js",revision:"rev-register"},
    {url:"index.html",revision:"rev-html"},
    {url:"assets/index-SAMEHASH.js",revision:null},
    {url:"assets/lazy-chunk-other.js",revision:null},
    {url:"locales/en/announcements.json",revision:"ann-rev-old"}
  ])
})
//# sourceMappingURL=sw.js.map
//# sourceMappingURL=sw.js.map
`

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("stripSourceMappingReferences", () => {
  it("removes the JavaScript line directive and keeps the code", () => {
    const source = "const entry = 1\n//# sourceMappingURL=index-abc.js.map\n"
    expect(stripSourceMappingReferences(source)).toBe("const entry = 1\n")
  })

  it("removes the CSS block directive", () => {
    const source = "body{color:red}\n/*# sourceMappingURL=styles.css.map */"
    expect(stripSourceMappingReferences(source)).toBe("body{color:red}\n")
  })

  it("removes duplicated directives like the ones emitted for sw.js", () => {
    const source =
      "self.skipWaiting()\n//# sourceMappingURL=sw.js.map\n//# sourceMappingURL=sw.js.map\n"
    expect(stripSourceMappingReferences(source)).not.toContain("sourceMappingURL")
    expect(stripSourceMappingReferences(source)).toContain("self.skipWaiting()")
  })

  it("removes inline data-URI map directives", () => {
    const source =
      "console.log(1)\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ=="
    expect(stripSourceMappingReferences(source)).not.toContain("sourceMappingURL")
  })

  it("leaves source code that merely mentions source maps untouched", () => {
    const source = 'const note = "sourceMappingURL is a comment directive"\n'
    expect(stripSourceMappingReferences(source)).toBe(source)
  })
})

describe("extractEntryScript", () => {
  it("extracts the built hashed entry from index.html", () => {
    expect(extractEntryScript(INDEX_HTML)).toBe("assets/index-SAMEHASH.js")
  })

  it("ignores the unbuilt dev entry /src/main.tsx", () => {
    const devHtml = '<script type="module" src="/src/main.tsx"></script>'
    expect(extractEntryScript(devHtml)).toBeNull()
  })

  it("returns null when no built entry is present", () => {
    expect(extractEntryScript("<html></html>")).toBeNull()
  })
})

describe("extractPrecacheUrls", () => {
  it("reads every manifest URL including null revisions and nested paths", () => {
    expect(extractPrecacheUrls(SW_JS)).toEqual([
      "registerSW.js",
      "index.html",
      "assets/index-SAMEHASH.js",
      "assets/lazy-chunk-other.js",
      "locales/en/announcements.json",
    ])
  })

  it("returns an empty list when sw.js has no manifest", () => {
    expect(extractPrecacheUrls("addEventListener('install', () => {})")).toEqual([])
  })

  it("tolerates the empty options object Workbox appends after the manifest", () => {
    const realShape =
      's.precacheAndRoute([{url:"index.html",revision:"h"},' +
      '{url:"assets/index-X.js",revision:null},' +
      '{url:"locales/en/announcements.json",revision:"r"}],{}),s.cleanupOutdatedCaches()'
    expect(extractPrecacheUrls(realShape)).toEqual([
      "index.html",
      "assets/index-X.js",
      "locales/en/announcements.json",
    ])
  })
})

describe("normalizeAssetPath", () => {
  it("strips leading slashes", () => {
    expect(normalizeAssetPath("/assets/index-x.js")).toBe("assets/index-x.js")
    expect(normalizeAssetPath("locales/en/a.json")).toBe("locales/en/a.json")
  })
})

describe("findCheckoutPathLeaks", () => {
  const files = [
    { relativePath: "assets/index-x.js", content: "const x = 1" },
    {
      relativePath: "sw.js.map",
      content:
        '{"sourcesContent":["import x from \\"/home/runner/work/repo/repo/node_modules/x\\""]}',
    },
    { relativePath: "locales/en/a.json", content: '{"title":"ok"}' },
  ]

  it("reports only files embedding a checkout root", () => {
    expect(findCheckoutPathLeaks(files, ["/home/runner/work/repo/repo"])).toEqual(["sw.js.map"])
  })

  it("matches forward-slash and native separators", () => {
    expect(findCheckoutPathLeaks(files, ["//home//runner//work//repo//repo"])).toEqual([
      "sw.js.map",
    ])
  })

  it("returns no leaks for a clean tree", () => {
    expect(findCheckoutPathLeaks(files.slice(0, 2), ["/other/checkout"])).toEqual([])
  })
})

describe("sanitizePublicDist", () => {
  it("removes maps from dist, relocates them outside it and strips references", async () => {
    const { distDir, mapsDir } = await createTempDist({
      "index.html": INDEX_HTML,
      "sw.js": SW_JS,
      "assets/index-SAMEHASH.js":
        "const entry = true\n//# sourceMappingURL=index-SAMEHASH.js.map\n",
      "assets/index-SAMEHASH.js.map": JSON.stringify({
        version: 3,
        sources: ["/build/checkout/src/main.tsx"],
        sourcesContent: ["export const entry = true"],
        mappings: "AAAA",
      }),
      "assets/styles.css": "body{}\n/*# sourceMappingURL=styles.css.map */",
      "assets/styles.css.map": JSON.stringify({ version: 3, sources: ["styles.css"] }),
      "sw.js.map": JSON.stringify({
        version: 3,
        sources: ["../tmp/build/sw.js"],
        sourcesContent: [],
      }),
      "locales/en/announcements.json": JSON.stringify({ note: "new announcement" }),
    })

    const result = await sanitizePublicDist({
      distDir,
      mapsDir,
      checkoutRoot: "/build/checkout",
      requiredPrecacheUrls: ["locales/en/announcements.json"],
    })

    expect(result.relocatedMaps.sort()).toEqual([
      "assets/index-SAMEHASH.js.map",
      "assets/styles.css.map",
      "sw.js.map",
    ])
    expect(result.strippedFiles.sort()).toEqual([
      "assets/index-SAMEHASH.js",
      "assets/styles.css",
      "sw.js",
    ])
    expect(result.entryScript).toBe("assets/index-SAMEHASH.js")

    const distFiles = await readdir(distDir, { recursive: true })
    expect(distFiles.some((name) => name.endsWith(".map"))).toBe(false)

    const entryJs = await readFile(join(distDir, "assets/index-SAMEHASH.js"), "utf8")
    expect(entryJs).not.toContain("sourceMappingURL")
    expect(entryJs).toContain("const entry = true")

    const relocatedEntryMap = await readFile(join(mapsDir, "assets/index-SAMEHASH.js.map"), "utf8")
    expect(relocatedEntryMap).toContain("/build/checkout/src/main.tsx")

    const swAfter = await readFile(join(distDir, "sw.js"), "utf8")
    expect(swAfter).not.toContain("sourceMappingURL")
    expect(swAfter).toContain("precacheAndRoute")
  })

  it("fails when the homepage entry is not precached", async () => {
    const swWithoutEntry = SW_JS.replace(
      '{url:"assets/index-SAMEHASH.js",revision:null},\n    ',
      "",
    )
    const { distDir, mapsDir } = await createTempDist({
      "index.html": INDEX_HTML,
      "sw.js": swWithoutEntry,
      "locales/en/announcements.json": "{}",
    })

    await expect(
      sanitizePublicDist({
        distDir,
        mapsDir,
        checkoutRoot: "/build/checkout",
        requiredPrecacheUrls: ["locales/en/announcements.json"],
      }),
    ).rejects.toMatchObject({
      name: "PublicDistVerificationError",
      problems: { missingPrecacheUrls: ["assets/index-SAMEHASH.js"] },
    })
  })

  it("fails when the announcements namespace is not precached", async () => {
    const swWithoutAnnouncements = SW_JS.replace(
      /,\n\s*\{url:"locales\/en\/announcements\.json"[^\n]+\}/,
      "",
    )
    const { distDir, mapsDir } = await createTempDist({
      "index.html": INDEX_HTML,
      "sw.js": swWithoutAnnouncements,
      "locales/en/announcements.json": "{}",
    })

    await expect(
      sanitizePublicDist({
        distDir,
        mapsDir,
        checkoutRoot: "/build/checkout",
        requiredPrecacheUrls: ["locales/en/announcements.json"],
      }),
    ).rejects.toThrow(/locales\/en\/announcements\.json/)
  })

  it("fails when a public file embeds the checkout path", async () => {
    const { distDir, mapsDir } = await createTempDist({
      "index.html": INDEX_HTML,
      "sw.js": SW_JS,
      "assets/leak.js": 'const path = "/build/checkout/node_modules/pkg/index.js"\n',
      "locales/en/announcements.json": "{}",
    })

    await expect(
      sanitizePublicDist({
        distDir,
        mapsDir,
        checkoutRoot: "/build/checkout",
        requiredPrecacheUrls: ["locales/en/announcements.json"],
      }),
    ).rejects.toMatchObject({
      problems: { checkoutPathLeaks: ["assets/leak.js"] },
    })
  })

  it("formats every verification problem in the build error", () => {
    const error = new PublicDistVerificationError({
      mapReferences: ["assets/old.js"],
      checkoutPathLeaks: ["sw.js"],
      missingPrecacheUrls: ["locales/en/announcements.json"],
      entryScript: "assets/index-x.js",
    })

    expect(error.name).toBe("PublicDistVerificationError")
    expect(error.message).toContain("assets/old.js")
    expect(error.message).toContain("sw.js")
    expect(error.message).toContain("locales/en/announcements.json")
    expect(error.problems.entryScript).toBe("assets/index-x.js")
  })
})

describe("public-dist CLI", () => {
  const scriptPath = resolve(process.cwd(), "scripts", "public-dist.ts")

  function runCli(args: string[]): Promise<{ code: number; output: string }> {
    return new Promise((resolvePromise) => {
      const child = spawn(process.execPath, [scriptPath, ...args], {
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      })
      let output = ""
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString()
      })
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString()
      })
      child.on("exit", (code) => resolvePromise({ code: code ?? -1, output }))
    })
  }

  it("sanitizes a fixture dist and exits 0 through the node TypeScript entry", async () => {
    const root = await mkdtemp(join(tmpdir(), "oreplay-public-dist-cli-"))
    tempDirs.push(root)
    const distDir = join(root, "dist")
    const mapsDir = join(root, "sourcemaps")
    await mkdir(join(distDir, "assets"), { recursive: true })
    await writeFile(
      join(distDir, "index.html"),
      '<script type="module" src="/assets/index-CLI.js"></script>',
    )
    await writeFile(
      join(distDir, "sw.js"),
      'precacheAndRoute([{url:"index.html",revision:"h"},{url:"assets/index-CLI.js",revision:null},{url:"locales/en/announcements.json",revision:"a"}])\n//# sourceMappingURL=sw.js.map\n',
    )
    await writeFile(
      join(distDir, "assets/index-CLI.js"),
      "const x=1\n//# sourceMappingURL=index-CLI.js.map\n",
    )
    await writeFile(
      join(distDir, "assets/index-CLI.js.map"),
      JSON.stringify({ sources: ["/cli/build/checkout/src/main.tsx"] }),
    )
    await mkdir(join(distDir, "locales", "en"), { recursive: true })
    await writeFile(join(distDir, "locales", "en", "announcements.json"), "{}")

    const { code, output } = await runCli([
      "--dist",
      distDir,
      "--maps-dir",
      mapsDir,
      "--checkout-root",
      "/cli/build/checkout",
    ])

    expect(code).toBe(0)
    expect(output).toContain("oreplay-public-dist")
    const remainingMaps = await readdir(distDir, { recursive: true })
    expect(remainingMaps.some((name) => name.endsWith(".map"))).toBe(false)
    const entry = await readFile(join(distDir, "assets/index-CLI.js"), "utf8")
    expect(entry).not.toContain("sourceMappingURL")
    const relocated = await readFile(join(mapsDir, "assets/index-CLI.js.map"), "utf8")
    expect(relocated).toContain("/cli/build/checkout/src/main.tsx")
  })

  it("exits 1 and names the missing precached resource when verification fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "oreplay-public-dist-cli-bad-"))
    tempDirs.push(root)
    const distDir = join(root, "dist")
    const mapsDir = join(root, "sourcemaps")
    await mkdir(distDir, { recursive: true })
    await writeFile(
      join(distDir, "index.html"),
      '<script type="module" src="/assets/index-CLI.js"></script>',
    )
    await writeFile(
      join(distDir, "sw.js"),
      'precacheAndRoute([{url:"index.html",revision:"h"},{url:"assets/index-CLI.js",revision:null}])',
    )

    const { code, output } = await runCli([
      "--dist",
      distDir,
      "--maps-dir",
      mapsDir,
      "--checkout-root",
      root,
    ])

    expect(code).toBe(1)
    expect(output).toContain("locales/en/announcements.json")
  })
})
