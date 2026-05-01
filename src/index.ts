import { type Plugin, tool } from "@opencode-ai/plugin"
import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/**
 * SonarQube plugin for OpenCode.
 *
 * Provides a custom tool `sonar_pr_issues` that fetches NEW issues
 * (issues introduced by the current PR) from a self-hosted SonarQube
 * instance.
 *
 * --- Configuration ---
 *
 * Resolution order for every option (first hit wins):
 *   1. Environment variable
 *   2. Project file:  <projectDir>/.opencode/sonar.json
 *   3. Global file:   ~/.config/opencode/sonar.json
 *
 * Recommended layout:
 *   - Global  : `~/.config/opencode/sonar.json` with `url` + `token`
 *               (chmod 600). Works regardless of which shell launched
 *               OpenCode - no ~/.bashrc plumbing needed.
 *   - Project : commit `<repo>/.opencode/sonar.json` with `projectKey`.
 *
 * Environment variables:
 *   SONAR_URL          base URL of your SonarQube instance
 *   SONAR_TOKEN        user token with "Browse" perm on the project
 *   SONAR_PROJECT_KEY  the Sonar projectKey (component key)
 *   SONAR_PR_KEY       override auto-detected PR number / key
 *   SONAR_BRANCH       override branch used for PR detection
 *   SONAR_PAGE_SIZE    page size for the issues API (default 500, max 500)
 *   SONAR_SEVERITIES   comma list (BLOCKER,CRITICAL,MAJOR,MINOR,INFO)
 *   SONAR_TYPES        comma list (BUG,VULNERABILITY,CODE_SMELL)
 *
 * .opencode/sonar.json schema (all keys optional):
 *   {
 *     "url": "https://sonarqube.mycompany.com",
 *     "token": "squ_xxx",            // not recommended - prefer env
 *     "projectKey": "myorg_my-repo",
 *     "severities": "BLOCKER,CRITICAL,MAJOR",
 *     "types": "BUG,VULNERABILITY",
 *     "pageSize": 500
 *   }
 */

interface SonarFileConfig {
  url?: string
  token?: string
  projectKey?: string
  severities?: string
  types?: string
  pageSize?: number
}

function readJson(path: string): SonarFileConfig | undefined {
  if (!existsSync(path)) return undefined
  try {
    const raw = readFileSync(path, "utf8")
    return (JSON.parse(raw) as SonarFileConfig) ?? {}
  } catch (err) {
    throw new Error(`Failed to parse ${path}: ${(err as Error).message}`)
  }
}

/**
 * Load layered config. Project values override global values.
 * Returns the merged effective config (env still wins on top).
 */
function loadFileConfig(directory: string): SonarFileConfig {
  const globalPath = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "opencode",
    "sonar.json",
  )
  const projectPaths = [
    join(directory, ".opencode", "sonar.json"),
    join(directory, "sonar.json"),
  ]

  const globalCfg = readJson(globalPath) ?? {}
  let projectCfg: SonarFileConfig = {}
  for (const p of projectPaths) {
    const found = readJson(p)
    if (found) {
      projectCfg = found
      break
    }
  }
  // Project keys override global keys
  return { ...globalCfg, ...projectCfg }
}

function pick(envVal: string | undefined, fileVal: string | undefined): string | undefined {
  const e = envVal?.trim()
  if (e) return e
  const f = fileVal?.toString().trim()
  return f || undefined
}

function required(
  name: string,
  envVal: string | undefined,
  fileVal: string | undefined,
  fileKey: string,
): string {
  const v = pick(envVal, fileVal)
  if (!v) {
    throw new Error(
      `Missing Sonar config: set env ${name} or "${fileKey}" in .opencode/sonar.json`,
    )
  }
  return v
}

type Severity = "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO"

interface SonarIssue {
  key: string
  rule: string
  severity: Severity
  component: string
  project: string
  line?: number
  hash?: string
  textRange?: { startLine: number; endLine: number; startOffset: number; endOffset: number }
  message: string
  type: string
  status: string
  effort?: string
  tags?: string[]
}

interface SonarSearchResponse {
  total: number
  p: number
  ps: number
  paging: { pageIndex: number; pageSize: number; total: number }
  issues: SonarIssue[]
  components: Array<{ key: string; path?: string; longName?: string }>
}

async function detectPrKey($: any): Promise<string> {
  if (process.env.SONAR_PR_KEY) return process.env.SONAR_PR_KEY.trim()

  // Try gh CLI first - most reliable
  try {
    const out = await $`gh pr view --json number -q .number`.quiet().text()
    const num = out.trim()
    if (num) return num
  } catch {
    // fall through
  }

  // Fallback: branch name
  const branch =
    process.env.SONAR_BRANCH ||
    (await $`git rev-parse --abbrev-ref HEAD`.quiet().text()).trim()

  throw new Error(
    `Could not auto-detect PR number for branch "${branch}". ` +
      `Install/auth the GitHub CLI (gh) or set SONAR_PR_KEY explicitly.`,
  )
}

async function fetchAllIssues(
  baseUrl: string,
  token: string,
  projectKey: string,
  prKey: string,
  filters: { severities?: string; types?: string; pageSize: number },
): Promise<{ issues: SonarIssue[]; components: SonarSearchResponse["components"] }> {
  const auth = "Basic " + Buffer.from(`${token}:`).toString("base64")
  const allIssues: SonarIssue[] = []
  const componentMap = new Map<string, SonarSearchResponse["components"][number]>()

  let page = 1
  // Sonar caps the iterable result set at 10000 items (page * pageSize <= 10000)
  while (true) {
    const params = new URLSearchParams({
      componentKeys: projectKey,
      pullRequest: prKey,
      resolved: "false",
      ps: String(filters.pageSize),
      p: String(page),
    })
    if (filters.severities) params.set("severities", filters.severities)
    if (filters.types) params.set("types", filters.types)

    const url = `${baseUrl.replace(/\/$/, "")}/api/issues/search?${params.toString()}`
    const res = await fetch(url, { headers: { Authorization: auth, Accept: "application/json" } })
    if (!res.ok) {
      const body = await res.text().catch(() => "")
      throw new Error(`SonarQube API error ${res.status} ${res.statusText}: ${body.slice(0, 500)}`)
    }
    const data = (await res.json()) as SonarSearchResponse
    allIssues.push(...data.issues)
    for (const c of data.components || []) componentMap.set(c.key, c)

    const fetched = page * filters.pageSize
    if (fetched >= data.total || data.issues.length === 0 || fetched >= 10000) break
    page += 1
  }

  return { issues: allIssues, components: Array.from(componentMap.values()) }
}

export const SonarPlugin: Plugin = async ({ $, client, directory }) => {
  return {
    tool: {
      sonar_pr_issues: tool({
        description:
          "Fetch NEW SonarQube issues introduced by the current pull request. " +
          "Auto-detects the PR from the current git branch via the GitHub CLI. " +
          "Returns a JSON payload with issue keys, rule, severity, file path, line number and message. " +
          "Requires SONAR_URL, SONAR_TOKEN and SONAR_PROJECT_KEY environment variables.",
        args: {
          severities: tool.schema
            .string()
            .optional()
            .describe(
              "Optional comma-separated severities to include (BLOCKER,CRITICAL,MAJOR,MINOR,INFO). Overrides SONAR_SEVERITIES.",
            ),
          types: tool.schema
            .string()
            .optional()
            .describe(
              "Optional comma-separated issue types (BUG,VULNERABILITY,CODE_SMELL). Overrides SONAR_TYPES.",
            ),
          pr: tool.schema
            .string()
            .optional()
            .describe("Optional PR number/key. Overrides auto-detection."),
        },
        async execute(args) {
          const fileCfg = loadFileConfig(directory)

          const baseUrl = required("SONAR_URL", process.env.SONAR_URL, fileCfg.url, "url")
          const token = required("SONAR_TOKEN", process.env.SONAR_TOKEN, fileCfg.token, "token")
          const projectKey = required(
            "SONAR_PROJECT_KEY",
            process.env.SONAR_PROJECT_KEY,
            fileCfg.projectKey,
            "projectKey",
          )

          const prKey = args.pr?.trim() || (await detectPrKey($))
          const severities =
            args.severities ?? pick(process.env.SONAR_SEVERITIES, fileCfg.severities)
          const types = args.types ?? pick(process.env.SONAR_TYPES, fileCfg.types)
          const pageSizeRaw =
            process.env.SONAR_PAGE_SIZE ??
            (fileCfg.pageSize !== undefined ? String(fileCfg.pageSize) : "500")
          const pageSize = Math.min(500, Math.max(1, parseInt(pageSizeRaw, 10) || 500))

          await client.app.log({
            body: {
              service: "sonar-plugin",
              level: "info",
              message: "Fetching Sonar PR issues",
              extra: { projectKey, prKey, severities, types },
            },
          })

          const { issues, components } = await fetchAllIssues(baseUrl, token, projectKey, prKey, {
            severities,
            types,
            pageSize,
          })

          // Build a path lookup so the agent gets workspace-relative file paths
          const pathByKey = new Map<string, string>()
          for (const c of components) if (c.path) pathByKey.set(c.key, c.path)

          const simplified = issues.map((i) => ({
            key: i.key,
            rule: i.rule,
            severity: i.severity,
            type: i.type,
            file: pathByKey.get(i.component) || i.component,
            line: i.line ?? i.textRange?.startLine ?? null,
            message: i.message,
            effort: i.effort,
            tags: i.tags,
          }))

          // Group counts by severity for a quick summary
          const bySeverity: Record<string, number> = {}
          const byRule: Record<string, number> = {}
          for (const i of simplified) {
            bySeverity[i.severity] = (bySeverity[i.severity] || 0) + 1
            byRule[i.rule] = (byRule[i.rule] || 0) + 1
          }

          const sonarUrl = `${baseUrl.replace(/\/$/, "")}/project/issues?id=${encodeURIComponent(
            projectKey,
          )}&pullRequest=${encodeURIComponent(prKey)}&resolved=false`

          return JSON.stringify(
            {
              project: projectKey,
              pullRequest: prKey,
              total: simplified.length,
              bySeverity,
              byRule,
              sonarUrl,
              issues: simplified,
            },
            null,
            2,
          )
        },
      }),
    },
  }
}
