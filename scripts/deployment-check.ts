import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

/**
 * Polls the deployed site until every release artifact served at the canonical URLs is byte-for-byte
 * the build in `dist/`.
 *
 * The previous check only grepped the unchanged homepage entry name inside `/`, `/index.html` and
 * `/sw.js`. A content-only release (for example a changed `public/locales/en/announcements.json`)
 * keeps the same hashed entry name, so a site still serving the previous `sw.js` passed. This check
 * instead fingerprints the four files that define the release — the two HTML documents, the service
 * worker and the English announcements namespace — and compares the served bytes with the local
 * build artifacts. Any request failure, non-2xx status or content mismatch keeps the attempt pending;
 * after the opportunities are exhausted the unresolved addresses are reported and the process exits
 * non-zero.
 */

/** Number of polling attempts, matching the previous deployment check. */
export const DEFAULT_MAX_RETRIES = 12

/** Delay between attempts in milliseconds, matching the previous 10 second wait. */
export const DEFAULT_INTERVAL_MS = 10_000

/** Per-request timeout so a hung connection counts as a failed attempt. */
export const REQUEST_TIMEOUT_MS = 30_000

/** The namespace file whose content changes without changing the homepage entry name. */
export const ANNOUNCEMENTS_PATH = "locales/en/announcements.json"

/** The canonical addresses that must serve this build. `/` and `/index.html` share `index.html`. */
export const CHECK_PATHS = ["/", "/index.html", "/sw.js", `/${ANNOUNCEMENTS_PATH}`] as const

/** One local build artifact and the URL where it must be served. */
export interface BuildTarget {
  /** The public path to fetch, e.g. `/sw.js`. */
  readonly path: string
  /** The file inside `distDir` holding the expected bytes. */
  readonly file: string
  /** SHA-256 hex digest of the expected file bytes. */
  readonly sha256: string
}

/** Result of checking one address in one attempt. */
export interface TargetResult {
  /** The checked public path. */
  readonly path: string
  /** Whether the served bytes match this build's artifact. */
  readonly ready: boolean
  /** HTTP status when a response was received. */
  readonly status?: number
  /** Human-readable reason when the target is not ready. */
  readonly reason?: string
  /** Expected digest prefix on mismatch. */
  readonly expectedSha?: string
  /** Served digest prefix on mismatch. */
  readonly actualSha?: string
}

/** A fetch-compatible function, injectable for tests. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Computes the SHA-256 digest of binary content.
 *
 * @param data The file or response bytes.
 * @returns The lowercase hex digest.
 */
export function sha256Bytes(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

/**
 * Builds the expected targets from the local `dist` tree.
 *
 * `/` is served by Azure Static Web Apps from `index.html`, so it shares that file's fingerprint.
 *
 * @param distDir The build output directory containing the deployed artifact set.
 * @returns One target per canonical check path.
 * @throws When any required artifact is missing; the release cannot be verified without it.
 */
export async function buildExpectedTargets(distDir: string): Promise<BuildTarget[]> {
  const root = resolve(distDir)
  const indexHtml = await readFile(`${root}/index.html`)
  const swJs = await readFile(`${root}/sw.js`)
  const announcements = await readFile(`${root}/${ANNOUNCEMENTS_PATH}`)

  const indexHash = sha256Bytes(indexHtml)
  return [
    { path: "/", file: "index.html", sha256: indexHash },
    { path: "/index.html", file: "index.html", sha256: indexHash },
    { path: "/sw.js", file: "sw.js", sha256: sha256Bytes(swJs) },
    {
      path: `/${ANNOUNCEMENTS_PATH}`,
      file: ANNOUNCEMENTS_PATH,
      sha256: sha256Bytes(announcements),
    },
  ]
}

/**
 * Checks a single address against its expected artifact.
 *
 * Network errors, aborted requests and non-2xx responses produce a not-ready result instead of
 * throwing, so the polling loop can retry uniformly.
 *
 * @param target The expected path and fingerprint.
 * @param origin The site origin without a trailing slash.
 * @param fetchImpl The fetch implementation to use.
 * @param timeoutMs Per-request timeout.
 * @returns The per-address result.
 */
export async function checkTarget(
  target: BuildTarget,
  origin: string,
  fetchImpl: FetchLike = fetch,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<TargetResult> {
  const normalizedOrigin = origin.replace(/\/+$/, "")
  const url = new URL(target.path, `${normalizedOrigin}/`).toString()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetchImpl(url, { signal: controller.signal })
    if (!response.ok) {
      return {
        path: target.path,
        ready: false,
        status: response.status,
        reason: `non-success HTTP status ${response.status}`,
      }
    }

    const actualHash = sha256Bytes(Buffer.from(await response.arrayBuffer()))
    if (actualHash !== target.sha256) {
      return {
        path: target.path,
        ready: false,
        status: response.status,
        reason: "content does not match this build",
        expectedSha: target.sha256.slice(0, 12),
        actualSha: actualHash.slice(0, 12),
      }
    }

    return { path: target.path, ready: true, status: response.status }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      path: target.path,
      ready: false,
      reason: `request failed: ${message}`,
    }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Formats pending target results for a log line.
 *
 * @param results The not-ready results of one attempt.
 * @returns A comma-separated `path [reason]` list.
 */
export function formatPendingResults(results: readonly TargetResult[]): string {
  return results.map((result) => `${result.path} [${result.reason ?? "not ready"}]`).join(", ")
}

/** Options for {@link waitForDeployment}. */
export interface DeploymentCheckOptions {
  /** The site origin to poll. */
  readonly origin: string
  /** The local build output directory whose artifacts define the expected content. */
  readonly distDir: string
  /** Maximum number of attempts. */
  readonly maxRetries?: number
  /** Delay before each attempt, in milliseconds. */
  readonly intervalMs?: number
  /** Sleep implementation (injectable for tests). */
  readonly sleep?: (milliseconds: number) => Promise<void> | void
  /** Fetch implementation (injectable for tests). */
  readonly fetchImpl?: FetchLike
  /** Logger for progress lines. */
  readonly log?: (message: string) => void
}

/** Outcome of the polling check. */
export interface DeploymentCheckResult {
  /** Whether every canonical address served this build before the opportunities ran out. */
  readonly ready: boolean
  /** The attempt on which readiness was observed (or the last attempt number on failure). */
  readonly attempts: number
  /** The addresses still not ready after the final attempt. */
  readonly pending: TargetResult[]
}

/**
 * Polls the canonical addresses until they all serve the local build or the attempt budget is spent.
 *
 * Each attempt waits the configured interval first (preserving the previous check's cadence), then
 * checks all four addresses. A failed request, non-2xx status or mismatch keeps its address pending
 * and triggers the next attempt. On exhaustion the unresolved addresses and reasons are logged.
 *
 * @param options Origin, dist directory and polling knobs.
 * @returns The final readiness result.
 */
export async function waitForDeployment(
  options: DeploymentCheckOptions,
): Promise<DeploymentCheckResult> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolveSleep) => setTimeout(resolveSleep, milliseconds)))
  const log = options.log ?? console.log
  const targets = await buildExpectedTargets(options.distDir)

  log(
    `Deployment check: ${CHECK_PATHS.join(" ")} on ${options.origin} ` +
      `(up to ${maxRetries} attempts, ${intervalMs}ms apart)`,
  )

  let lastResults: TargetResult[] = []
  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    await sleep(intervalMs)
    lastResults = await Promise.all(
      targets.map((target) => checkTarget(target, options.origin, options.fetchImpl)),
    )
    const pending = lastResults.filter((result) => !result.ready)

    if (pending.length === 0) {
      log(`Attempt ${attempt}: ${options.origin} serves this build on all checked addresses`)
      return { ready: true, attempts: attempt, pending: [] }
    }

    log(`Attempt ${attempt}/${maxRetries}: waiting on ${formatPendingResults(pending)}`)
  }

  const pending = lastResults.filter((result) => !result.ready)
  log(
    `Deployment check failed after ${maxRetries} attempts; the following addresses are not ready:`,
  )
  for (const result of pending) {
    const status = result.status === undefined ? "" : ` (HTTP ${result.status})`
    const digests =
      result.expectedSha && result.actualSha
        ? ` — expected ${result.expectedSha}, served ${result.actualSha}`
        : ""
    log(`  - ${options.origin}${result.path}: ${result.reason ?? "not ready"}${status}${digests}`)
  }

  return { ready: false, attempts: maxRetries, pending }
}

/** Parsed command-line arguments. */
export interface CliArguments {
  /** Site origin. */
  readonly origin?: string
  /** Build output directory. */
  readonly distDir: string
  /** Maximum attempts. */
  readonly maxRetries: number
  /** Delay between attempts in milliseconds. */
  readonly intervalMs: number
  /** Whether help was requested. */
  readonly help: boolean
}

const HELP_TEXT = [
  "Usage: node scripts/deployment-check.ts --origin <url> [options]",
  "",
  "Verifies that /, /index.html, /sw.js and /locales/en/announcements.json",
  "serve the build in --dist by comparing SHA-256 fingerprints.",
  "",
  "Options:",
  "  --origin <url>        Site origin, e.g. https://www.oreplay.es (required)",
  "  --dist <dir>          Build output directory (default: dist)",
  "  --max-retries <n>     Number of attempts (default: 12)",
  "  --interval-ms <n>     Delay between attempts in ms (default: 10000)",
  "  -h, --help            Show this help",
].join("\n")

/**
 * Parses the CLI arguments.
 *
 * @param argv Arguments after the script path.
 * @returns The parsed arguments; numeric options fall back to defaults when omitted.
 * @throws {Error} When a numeric option is not a positive integer.
 */
export function parseCliArguments(argv: readonly string[]): CliArguments {
  let origin: string | undefined
  let distDir = "dist"
  let maxRetries = DEFAULT_MAX_RETRIES
  let intervalMs = DEFAULT_INTERVAL_MS
  let help = false

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const value = argv[index + 1]
    const requireValue = (name: string): string => {
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Option ${name} requires a value`)
      }
      index += 1
      return value
    }

    switch (argument) {
      case "--help":
      case "-h":
        help = true
        break
      case "--origin":
        origin = requireValue(argument)
        break
      case "--dist":
        distDir = requireValue(argument)
        break
      case "--max-retries": {
        const parsed = Number.parseInt(requireValue(argument), 10)
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error("--max-retries must be a positive integer")
        }
        maxRetries = parsed
        break
      }
      case "--interval-ms": {
        const parsed = Number.parseInt(requireValue(argument), 10)
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new Error("--interval-ms must be a non-negative integer")
        }
        intervalMs = parsed
        break
      }
      default:
        throw new Error(`Unknown argument: ${argument}`)
    }
  }

  return { origin, distDir, maxRetries, intervalMs, help }
}

/**
 * Runs the CLI: parses arguments, polls the deployment and exits with the status.
 *
 * @param argv The process arguments after the script path.
 * @param log Logger used for progress output (defaults to stdout).
 * @returns The process exit code.
 */
export async function runCli(
  argv: readonly string[],
  log: (message: string) => void = console.log,
): Promise<number> {
  let args: CliArguments
  try {
    args = parseCliArguments(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(HELP_TEXT)
    return 2
  }

  if (args.help) {
    log(HELP_TEXT)
    return 0
  }
  if (!args.origin) {
    console.error("--origin is required, e.g. --origin https://www.oreplay.es")
    return 2
  }

  try {
    const result = await waitForDeployment({
      origin: args.origin,
      distDir: args.distDir,
      maxRetries: args.maxRetries,
      intervalMs: args.intervalMs,
      log,
    })
    return result.ready ? 0 : 1
  } catch (error) {
    console.error(
      `Deployment check could not read the build artifacts in ${args.distDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return 2
  }
}

const invokedScript = process.argv[1]
if (invokedScript && pathToFileURL(resolve(invokedScript)).href === import.meta.url) {
  runCli(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    })
}
