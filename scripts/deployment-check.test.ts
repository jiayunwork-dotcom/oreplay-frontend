import { spawn } from "node:child_process"
import { createServer, type Server } from "node:http"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  ANNOUNCEMENTS_PATH,
  buildExpectedTargets,
  checkTarget,
  parseCliArguments,
  sha256Bytes,
  waitForDeployment,
  type FetchLike,
} from "./deployment-check.ts"

const tempDirs: string[] = []
const servers: Server[] = []

const ENTRY_NAME = "assets/index-SAMEHASH.js"

const NEW_INDEX_HTML = `<!doctype html><html><body><script type="module" crossorigin src="/${ENTRY_NAME}"></script></body></html>`
const OLD_INDEX_HTML = NEW_INDEX_HTML

const NEW_ANNOUNCEMENTS = JSON.stringify({
  directUpload: { title: "New: upload XML files directly", body: "new wording" },
})
const OLD_ANNOUNCEMENTS = JSON.stringify({
  directUpload: { title: "Old title", body: "old wording" },
})

const newSwJs = (annRevision: string) =>
  `self.precacheAndRoute([{url:"index.html",revision:"html"},{url:"${ENTRY_NAME}",revision:null},{url:"${ANNOUNCEMENTS_PATH}",revision:"${annRevision}"}])`

const OLD_SW_JS = newSwJs("old-ann-revision")
const NEW_SW_JS = newSwJs("new-ann-revision")

async function createDist(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oreplay-deploy-check-"))
  tempDirs.push(dir)
  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = join(dir, relativePath)
    await mkdir(join(filePath, ".."), { recursive: true })
    await writeFile(filePath, content, "utf8")
  }
  return dir
}

function startStaticServer(
  handler: (url: string) => { body: string; status?: number } | null,
): Promise<{ origin: string; server: Server }> {
  const server = createServer((request, response) => {
    const url = request.url ?? "/"
    const result = handler(url.split("?")[0])
    if (!result) {
      response.writeHead(404)
      response.end("not found")
      return
    }
    response.writeHead(result.status ?? 200, { "content-type": "text/plain; charset=utf-8" })
    response.end(result.body)
  })
  servers.push(server)
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address && typeof address === "object") {
        resolve({ origin: `http://127.0.0.1:${address.port}`, server })
      }
    })
  })
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

describe("sha256Bytes and buildExpectedTargets", () => {
  it("hashes bytes deterministically", () => {
    expect(sha256Bytes(Buffer.from("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    )
  })

  it("fingerprints the four canonical paths with / sharing index.html", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })

    const targets = await buildExpectedTargets(distDir)
    expect(targets.map((target) => target.path)).toEqual([
      "/",
      "/index.html",
      "/sw.js",
      `/${ANNOUNCEMENTS_PATH}`,
    ])
    expect(targets[0].sha256).toBe(targets[1].sha256)
    expect(targets[2].sha256).toBe(sha256Bytes(Buffer.from(NEW_SW_JS)))
    expect(targets[3].sha256).toBe(sha256Bytes(Buffer.from(NEW_ANNOUNCEMENTS)))
  })

  it("fails fast when a required artifact is absent", async () => {
    const distDir = await createDist({ "index.html": NEW_INDEX_HTML })
    await expect(buildExpectedTargets(distDir)).rejects.toThrow()
  })
})

describe("checkTarget", () => {
  const target = {
    path: "/sw.js",
    file: "sw.js",
    sha256: sha256Bytes(Buffer.from(NEW_SW_JS)),
  }

  it("is ready when served bytes match the build", async () => {
    const fetchImpl: FetchLike = vi.fn(() =>
      Promise.resolve(new Response(NEW_SW_JS, { status: 200 })),
    )
    const result = await checkTarget(target, "https://example.com/", fetchImpl)
    expect(result.ready).toBe(true)
    expect(fetchImpl).toHaveBeenCalledWith("https://example.com/sw.js", expect.objectContaining({}))
  })

  it("rejects an old sw.js that still references the same entry name", async () => {
    const fetchImpl: FetchLike = vi.fn(() =>
      Promise.resolve(new Response(OLD_SW_JS, { status: 200 })),
    )
    const result = await checkTarget(target, "https://example.com", fetchImpl)
    expect(result.ready).toBe(false)
    expect(result.reason).toContain("does not match")
    expect(result.expectedSha).not.toBe(result.actualSha)
  })

  it("reports a non-success status", async () => {
    const fetchImpl: FetchLike = vi.fn(() => Promise.resolve(new Response("boom", { status: 503 })))
    const result = await checkTarget(target, "https://example.com", fetchImpl)
    expect(result.ready).toBe(false)
    expect(result.status).toBe(503)
    expect(result.reason).toContain("503")
  })

  it("turns a network failure into a not-ready result", async () => {
    const fetchImpl: FetchLike = vi.fn(() => Promise.reject(new TypeError("fetch failed")))
    const result = await checkTarget(target, "https://example.com", fetchImpl)
    expect(result.ready).toBe(false)
    expect(result.reason).toContain("request failed")
    expect(result.reason).toContain("fetch failed")
  })
})

describe("waitForDeployment", () => {
  it("succeeds on the first attempt when every address serves this build", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    const fetchImpl: FetchLike = vi.fn((url: string) => {
      if (url.endsWith("/sw.js")) return Promise.resolve(new Response(NEW_SW_JS))
      if (url.endsWith(`/${ANNOUNCEMENTS_PATH}`))
        return Promise.resolve(new Response(NEW_ANNOUNCEMENTS))
      return Promise.resolve(new Response(NEW_INDEX_HTML))
    })
    const logs: string[] = []

    const result = await waitForDeployment({
      origin: "https://example.com",
      distDir,
      maxRetries: 3,
      intervalMs: 0,
      sleep: () => undefined,
      fetchImpl,
      log: (message) => logs.push(message),
    })

    expect(result.ready).toBe(true)
    expect(result.attempts).toBe(1)
    expect(result.pending).toEqual([])
    expect(logs.some((line) => line.includes("serves this build"))).toBe(true)
  })

  it("does not report success while the same-named entry's sw.js or language file is stale", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })

    // The deployment under test is still the previous build: its index.html is byte-identical
    // because only the announcements namespace changed and the entry hash did not move.
    const requestsByPath = new Map<string, number>()
    const fetchImpl: FetchLike = vi.fn((url: string) => {
      const path = new URL(url).pathname
      const attemptForPath = (requestsByPath.get(path) ?? 0) + 1
      requestsByPath.set(path, attemptForPath)

      if (path === "/sw.js") {
        return Promise.resolve(new Response(attemptForPath === 1 ? OLD_SW_JS : NEW_SW_JS))
      }
      if (path === `/${ANNOUNCEMENTS_PATH}`) {
        return Promise.resolve(
          new Response(attemptForPath === 1 ? OLD_ANNOUNCEMENTS : NEW_ANNOUNCEMENTS),
        )
      }
      return Promise.resolve(new Response(OLD_INDEX_HTML))
    })
    const logs: string[] = []

    const result = await waitForDeployment({
      origin: "https://example.com",
      distDir,
      maxRetries: 4,
      intervalMs: 0,
      sleep: () => undefined,
      fetchImpl,
      log: (message) => logs.push(message),
    })

    expect(result.ready).toBe(true)
    expect(result.attempts).toBe(2)
    const firstAttemptLog = logs.find((line) => line.startsWith("Attempt 1/"))
    expect(firstAttemptLog).toContain("/sw.js")
    expect(firstAttemptLog).toContain(`/${ANNOUNCEMENTS_PATH}`)
    expect(firstAttemptLog).not.toContain("/index.html [")
    expect(firstAttemptLog).not.toContain("/ [")
  })

  it("retries after a transient request failure and then succeeds", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    let swRequests = 0
    const fetchImpl: FetchLike = vi.fn((url: string) => {
      const path = new URL(url).pathname
      if (path === "/sw.js") {
        swRequests += 1
        if (swRequests === 1) return Promise.reject(new Error("connection reset"))
        return Promise.resolve(new Response(NEW_SW_JS))
      }
      if (path === `/${ANNOUNCEMENTS_PATH}`) return Promise.resolve(new Response(NEW_ANNOUNCEMENTS))
      return Promise.resolve(new Response(NEW_INDEX_HTML))
    })

    const result = await waitForDeployment({
      origin: "https://example.com",
      distDir,
      maxRetries: 3,
      intervalMs: 0,
      sleep: () => undefined,
      fetchImpl,
    })

    expect(result.ready).toBe(true)
    expect(result.attempts).toBe(2)
  })

  it("fails when only the language file is still the previous version", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    const fetchImpl: FetchLike = vi.fn((url: string) => {
      const path = new URL(url).pathname
      if (path === "/sw.js") return Promise.resolve(new Response(NEW_SW_JS))
      if (path === `/${ANNOUNCEMENTS_PATH}`) return Promise.resolve(new Response(OLD_ANNOUNCEMENTS))
      return Promise.resolve(new Response(NEW_INDEX_HTML))
    })

    const result = await waitForDeployment({
      origin: "https://example.com",
      distDir,
      maxRetries: 1,
      intervalMs: 0,
      sleep: () => undefined,
      fetchImpl,
    })

    expect(result.ready).toBe(false)
    expect(result.pending.map((target) => target.path)).toEqual(["/locales/en/announcements.json"])
  })

  it("fails when only sw.js is still the previous version despite the same entry name", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    const fetchImpl: FetchLike = vi.fn((url: string) => {
      const path = new URL(url).pathname
      if (path === "/sw.js") return Promise.resolve(new Response(OLD_SW_JS))
      if (path === `/${ANNOUNCEMENTS_PATH}`) return Promise.resolve(new Response(NEW_ANNOUNCEMENTS))
      return Promise.resolve(new Response(NEW_INDEX_HTML))
    })

    const result = await waitForDeployment({
      origin: "https://example.com",
      distDir,
      maxRetries: 1,
      intervalMs: 0,
      sleep: () => undefined,
      fetchImpl,
    })

    expect(result.ready).toBe(false)
    expect(result.pending.map((target) => target.path)).toEqual(["/sw.js"])
  })

  it("exhausts the attempts and reports every still-unready address", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    const fetchImpl: FetchLike = vi.fn((url: string) => {
      const path = new URL(url).pathname
      if (path === "/sw.js") return Promise.resolve(new Response(OLD_SW_JS, { status: 200 }))
      if (path === `/${ANNOUNCEMENTS_PATH}`)
        return Promise.resolve(new Response(OLD_ANNOUNCEMENTS, { status: 200 }))
      if (path === "/index.html" || path === "/")
        return Promise.resolve(new Response(NEW_INDEX_HTML, { status: 200 }))
      return Promise.resolve(new Response("missing", { status: 404 }))
    })
    const logs: string[] = []

    const result = await waitForDeployment({
      origin: "https://prod.example",
      distDir,
      maxRetries: 2,
      intervalMs: 0,
      sleep: () => undefined,
      fetchImpl,
      log: (message) => logs.push(message),
    })

    expect(result.ready).toBe(false)
    expect(result.attempts).toBe(2)
    expect(result.pending.map((target) => target.path).sort()).toEqual([
      "/locales/en/announcements.json",
      "/sw.js",
    ])
    const failureLog = logs.join("\n")
    expect(failureLog).toContain("not ready")
    expect(failureLog).toContain("https://prod.example/sw.js")
    expect(failureLog).toContain("https://prod.example/locales/en/announcements.json")
    expect(failureLog).toContain("content does not match")
  })

  it("works end to end against a local HTTP server serving the build", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    const served = new Map<string, string>([
      ["/", NEW_INDEX_HTML],
      ["/index.html", NEW_INDEX_HTML],
      ["/sw.js", NEW_SW_JS],
      [`/${ANNOUNCEMENTS_PATH}`, NEW_ANNOUNCEMENTS],
    ])
    const { origin } = await startStaticServer((path) => {
      const body = served.get(path)
      return body === undefined ? null : { body }
    })

    const result = await waitForDeployment({
      origin,
      distDir,
      maxRetries: 2,
      intervalMs: 0,
      sleep: () => undefined,
    })

    expect(result.ready).toBe(true)
  })

  it("fails end to end against a server still serving the previous sw.js", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    const { origin } = await startStaticServer((path) => {
      if (path === "/sw.js") return { body: OLD_SW_JS }
      if (path === `/${ANNOUNCEMENTS_PATH}`) return { body: OLD_ANNOUNCEMENTS }
      return { body: NEW_INDEX_HTML }
    })

    const result = await waitForDeployment({
      origin,
      distDir,
      maxRetries: 1,
      intervalMs: 0,
      sleep: () => undefined,
    })

    expect(result.ready).toBe(false)
    expect(result.pending.map((target) => target.path)).toContain("/sw.js")
  })
})

describe("parseCliArguments", () => {
  it("parses all options with defaults", () => {
    expect(parseCliArguments(["--origin", "https://example.com", "--dist", "build"])).toEqual({
      origin: "https://example.com",
      distDir: "build",
      maxRetries: 12,
      intervalMs: 10_000,
      help: false,
    })
  })

  it("parses retry knobs and help", () => {
    expect(parseCliArguments(["--help"])).toMatchObject({ help: true })
    expect(
      parseCliArguments([
        "--origin",
        "https://example.com",
        "--max-retries",
        "3",
        "--interval-ms",
        "250",
      ]),
    ).toMatchObject({ maxRetries: 3, intervalMs: 250 })
  })

  it("rejects invalid numeric values", () => {
    expect(() => parseCliArguments(["--origin", "x", "--max-retries", "0"])).toThrow()
    expect(() => parseCliArguments(["--origin", "x", "--interval-ms", "-1"])).toThrow()
    expect(() => parseCliArguments(["--bogus"])).toThrow()
  })
})

describe("deployment-check CLI subprocess", () => {
  const scriptPath = resolve(process.cwd(), "scripts", "deployment-check.ts")

  function runCli(args: string[]): Promise<{ code: number; output: string }> {
    return new Promise((resolve) => {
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
      child.on("exit", (code) => resolve({ code: code ?? -1, output }))
    })
  }

  it("exits 0 when the server serves the expected build", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    const { origin } = await startStaticServer((path) => {
      if (path === "/sw.js") return { body: NEW_SW_JS }
      if (path === `/${ANNOUNCEMENTS_PATH}`) return { body: NEW_ANNOUNCEMENTS }
      return { body: NEW_INDEX_HTML }
    })

    const { code, output } = await runCli([
      "--origin",
      origin,
      "--dist",
      distDir,
      "--max-retries",
      "1",
      "--interval-ms",
      "1",
    ])

    expect(code).toBe(0)
    expect(output).toContain("serves this build")
  })

  it("exits 1 and names the stale addresses after exhausting attempts", async () => {
    const distDir = await createDist({
      "index.html": NEW_INDEX_HTML,
      "sw.js": NEW_SW_JS,
      [ANNOUNCEMENTS_PATH]: NEW_ANNOUNCEMENTS,
    })
    const { origin } = await startStaticServer((path) => {
      if (path === "/sw.js") return { body: OLD_SW_JS }
      if (path === `/${ANNOUNCEMENTS_PATH}`) return { body: OLD_ANNOUNCEMENTS }
      return { body: NEW_INDEX_HTML }
    })

    const { code, output } = await runCli([
      "--origin",
      origin,
      "--dist",
      distDir,
      "--max-retries",
      "1",
      "--interval-ms",
      "1",
    ])

    expect(code).toBe(1)
    expect(output).toContain(`${origin}/sw.js`)
    expect(output).toContain(`${origin}/locales/en/announcements.json`)
  })

  it("exits 2 when the origin is missing", async () => {
    const { code } = await runCli(["--dist", tmpdir()])
    expect(code).toBe(2)
  })
})
