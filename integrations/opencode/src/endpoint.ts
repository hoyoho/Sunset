import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_SUNSET_MCP_URL = "http://127.0.0.1:3927/mcp";

export type EndpointReason =
  | "ok"
  | "mcp_disabled"
  | "unconfigured"
  | "plugin_disabled";

export interface ResolvedSunsetEndpoint {
  active: boolean;
  reason: EndpointReason;
  url: string;
  authToken: string;
  source: "project" | "env" | "options" | "global" | "default" | "none";
  configFile?: string;
}

export interface ExtractedMcpEntry {
  url: string;
  authToken: string;
  enabled: boolean;
}

export function stripJsonc(input: string): string {
  const text = String(input ?? "");
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n" || ch === "\r") {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  let cleaned = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }

  return cleaned;
}

function parseJsoncObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const stripped = stripJsonc(raw).trim();
    if (!stripped) return null;
    const parsed = JSON.parse(stripped);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function extractBearerToken(serverCfg: Record<string, unknown>): string {
  const headers = serverCfg.headers;
  if (headers && typeof headers === "object" && !Array.isArray(headers)) {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === "authorization" && typeof v === "string") {
        const trimmed = v.trim();
        if (!trimmed) continue;
        return trimmed.replace(/^bearer\s+/i, "").trim();
      }
    }
  }
  if (typeof serverCfg.authToken === "string" && serverCfg.authToken.trim()) {
    return serverCfg.authToken.trim();
  }
  if (typeof serverCfg.token === "string" && serverCfg.token.trim()) {
    return serverCfg.token.trim();
  }
  return "";
}

function pickFromServerMap(mapObj: unknown): ExtractedMcpEntry | null {
  if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) {
    return null;
  }
  const entries = Object.entries(mapObj as Record<string, unknown>);
  const sorted = [
    ...entries.filter(([name]) => name.toLowerCase() === "sunset"),
    ...entries.filter(
      ([name]) => name.toLowerCase() !== "sunset" && /sunset/i.test(name)
    ),
  ];

  let disabledMatch: ExtractedMcpEntry | null = null;
  for (const [, rawCfg] of sorted) {
    if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) {
      continue;
    }
    const cfg = rawCfg as Record<string, unknown>;
    const url = isHttpUrl(cfg.url) ? cfg.url.trim() : "";
    if (cfg.enabled === false) {
      if (!disabledMatch) {
        disabledMatch = { url, authToken: "", enabled: false };
      }
      continue;
    }
    if (!url) continue;
    return {
      url,
      authToken: extractBearerToken(cfg),
      enabled: true,
    };
  }

  return disabledMatch;
}

export function extractSunsetMcpFromConfig(
  config: Record<string, unknown> | null | undefined
): ExtractedMcpEntry | null {
  if (!config || typeof config !== "object") return null;
  const mcpObj =
    config.mcp && typeof config.mcp === "object" && !Array.isArray(config.mcp)
      ? (config.mcp as Record<string, unknown>)
      : null;

  return (
    (mcpObj ? pickFromServerMap(mcpObj.servers) : null) ||
    pickFromServerMap(mcpObj) ||
    pickFromServerMap(config.mcpServers) ||
    null
  );
}

export function defaultGlobalConfigDir(
  env: NodeJS.ProcessEnv = process.env
): string {
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()) {
    return path.join(path.resolve(env.XDG_CONFIG_HOME.trim()), "opencode");
  }
  return path.join(os.homedir(), ".config", "opencode");
}

function sameDir(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

const PROJECT_CONFIG_CANDIDATES = [
  "opencode.jsonc",
  "opencode.json",
  path.join(".opencode", "opencode.jsonc"),
  path.join(".opencode", "opencode.json"),
];

export function findProjectSunsetEndpoint(
  startDir: string,
  globalConfigDir?: string
): (ExtractedMcpEntry & { configFile: string }) | null {
  if (!startDir || typeof startDir !== "string") return null;

  let current = path.resolve(startDir);
  const globalDir = globalConfigDir ? path.resolve(globalConfigDir) : "";

  for (let depth = 0; depth < 20; depth += 1) {
    if (!globalDir || !sameDir(current, globalDir)) {
      for (const rel of PROJECT_CONFIG_CANDIDATES) {
        const candidate = path.join(current, rel);
        const parsed = parseJsoncObject(candidate);
        const extracted = extractSunsetMcpFromConfig(parsed);
        if (extracted) {
          return {
            ...extracted,
            configFile: candidate,
          };
        }
      }
    }

    if (fs.existsSync(path.join(current, ".git"))) {
      break;
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return null;
}

export function resolveSunsetEndpoint(params: {
  projectDir?: string;
  options?: { sunsetUrl?: unknown; authToken?: unknown };
  env?: NodeJS.ProcessEnv;
  globalConfigDir?: string;
  allowDefaultFallback?: boolean;
} = {}): ResolvedSunsetEndpoint {
  const env = params.env ?? process.env;
  const globalDir = params.globalConfigDir
    ? path.resolve(params.globalConfigDir)
    : defaultGlobalConfigDir(env);

  if (params.projectDir) {
    const projectMatch = findProjectSunsetEndpoint(params.projectDir, globalDir);
    if (projectMatch) {
      if (!projectMatch.enabled) {
        return {
          active: false,
          reason: "mcp_disabled",
          url: "",
          authToken: "",
          source: "project",
          configFile: projectMatch.configFile,
        };
      }
      return {
        active: true,
        reason: "ok",
        url: projectMatch.url,
        authToken: projectMatch.authToken,
        source: "project",
        configFile: projectMatch.configFile,
      };
    }
  }

  if (isHttpUrl(env.SUNSET_MCP_URL)) {
    return {
      active: true,
      reason: "ok",
      url: env.SUNSET_MCP_URL.trim(),
      authToken:
        typeof env.SUNSET_MCP_TOKEN === "string"
          ? env.SUNSET_MCP_TOKEN.trim()
          : "",
      source: "env",
    };
  }

  const options = params.options ?? {};
  if (isHttpUrl(options.sunsetUrl)) {
    return {
      active: true,
      reason: "ok",
      url: options.sunsetUrl.trim(),
      authToken:
        typeof options.authToken === "string" ? options.authToken.trim() : "",
      source: "options",
    };
  }

  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const candidate = path.join(globalDir, name);
    const extracted = extractSunsetMcpFromConfig(parseJsoncObject(candidate));
    if (extracted) {
      if (!extracted.enabled) {
        return {
          active: false,
          reason: "mcp_disabled",
          url: "",
          authToken: "",
          source: "global",
          configFile: candidate,
        };
      }
      return {
        active: true,
        reason: "ok",
        url: extracted.url,
        authToken: extracted.authToken,
        source: "global",
        configFile: candidate,
      };
    }
  }

  if (params.allowDefaultFallback) {
    return {
      active: true,
      reason: "ok",
      url: DEFAULT_SUNSET_MCP_URL,
      authToken: "",
      source: "default",
    };
  }

  return {
    active: false,
    reason: "unconfigured",
    url: "",
    authToken: "",
    source: "none",
  };
}
