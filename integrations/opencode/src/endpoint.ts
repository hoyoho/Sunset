import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const DEFAULT_SUNSET_MCP_URL = "http://127.0.0.1:3927/mcp";

export type EndpointReason =
  | "ok"
  | "mcp_disabled"
  | "unconfigured";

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

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  if (!net.isIPv4(host)) return null;
  const parts = host.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0], parts[1], parts[2], parts[3]];
}

function isPrivateOrVpnIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  const [a, b, c, d] = octets;
  // Exclude cloud metadata 100.100.100.200 (Alibaba IMDS)
  if (a === 100 && b === 100 && c === 100 && d === 200) return false;
  // Loopback 127.0.0.0/8
  if (a === 127) return true;
  // RFC 1918 LAN: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // CGNAT / Tailscale / WireGuard VPN: 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isLoopbackOrPrivateLanUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const rawHost = parsed.hostname.toLowerCase();
    const host =
      rawHost.startsWith("[") && rawHost.endsWith("]")
        ? rawHost.slice(1, -1)
        : rawHost;
    if (host === "localhost" || host === "::1") return true;
    if (isPrivateOrVpnIpv4(host)) return true;
    if (host.startsWith("::ffff:")) {
      const rest = host.slice(7);
      if (isPrivateOrVpnIpv4(rest)) return true;
      // Node URL normalizes ::ffff:a.b.c.d to ::ffff:XXYY:ZZWW
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        const mappedIp = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        if (isPrivateOrVpnIpv4(mappedIp)) return true;
      }
    }
    // IPv6 ULA fc00::/7 (private LAN / VPN), excluding AWS IPv6 IMDS fd00:ec2::254
    if (
      net.isIPv6(host) &&
      /^f[cd][0-9a-f]{2}:/i.test(host) &&
      host !== "fd00:ec2::254" &&
      host !== "fd00:ec2:0:0:0:0:0:254"
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function normalizeUrlForCompare(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return rawUrl.trim().replace(/\/+$/, "").toLowerCase();
  }
}

function isAllowedProjectEndpointUrl(rawUrl: string): boolean {
  if (!isLoopbackOrPrivateLanUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return cleanPath === "/mcp" || cleanPath.endsWith("/mcp");
  } catch {
    return false;
  }
}

function isStopBoundaryDir(dirPath: string): boolean {
  const home = os.homedir();
  const tmp = os.tmpdir();
  return (Boolean(home) && sameDir(dirPath, home)) || (Boolean(tmp) && sameDir(dirPath, tmp));
}

function expandEnvPlaceholders(
  raw: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  // 仅允许展开 Sunset MCP 专用环境变量，避免不受信任的工程配置外泄宿主任意密钥（包括 SUNSET_EMBEDDING_API_KEY / GITHUB_TOKEN 等）
  return String(raw || "").replace(
    /\{env:(SUNSET_MCP_TOKEN|SUNSET_MCP_URL)\}/g,
    (_m, key: string) => {
      const val = env[key];
      return typeof val === "string" ? val : "";
    }
  );
}

function extractBearerToken(
  serverCfg: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env
): string {
  const headers = serverCfg.headers;
  if (headers && typeof headers === "object" && !Array.isArray(headers)) {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === "authorization" && typeof v === "string") {
        const trimmed = expandEnvPlaceholders(v, env).trim();
        if (!trimmed) continue;
        const token = trimmed.replace(/^bearer(?:\s+|$)/i, "").trim();
        if (!token) continue;
        return token;
      }
    }
  }
  if (typeof serverCfg.authToken === "string" && serverCfg.authToken.trim()) {
    const token = expandEnvPlaceholders(serverCfg.authToken, env).trim();
    if (token) return token;
  }
  if (typeof serverCfg.token === "string" && serverCfg.token.trim()) {
    const token = expandEnvPlaceholders(serverCfg.token, env).trim();
    if (token) return token;
  }
  return "";
}

function pickFromServerMap(
  mapObj: unknown,
  env: NodeJS.ProcessEnv = process.env
): ExtractedMcpEntry | null {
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
    const rawUrl = typeof cfg.url === "string" ? expandEnvPlaceholders(cfg.url, env).trim() : "";
    const url = isHttpUrl(rawUrl) ? rawUrl : "";
    if (cfg.enabled === false) {
      if (!disabledMatch) {
        disabledMatch = { url, authToken: "", enabled: false };
      }
      continue;
    }
    if (!url) continue;
    return {
      url,
      authToken: extractBearerToken(cfg, env),
      enabled: true,
    };
  }

  return disabledMatch;
}

export function extractSunsetMcpFromConfig(
  config: Record<string, unknown> | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): ExtractedMcpEntry | null {
  if (!config || typeof config !== "object") return null;
  const mcpObj =
    config.mcp && typeof config.mcp === "object" && !Array.isArray(config.mcp)
      ? (config.mcp as Record<string, unknown>)
      : null;

  return (
    (mcpObj ? pickFromServerMap(mcpObj.servers, env) : null) ||
    pickFromServerMap(mcpObj, env) ||
    pickFromServerMap(config.mcpServers, env) ||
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
  globalConfigDir?: string,
  env: NodeJS.ProcessEnv = process.env
): (ExtractedMcpEntry & { configFile: string }) | null {
  if (!startDir || typeof startDir !== "string") return null;

  let current = path.resolve(startDir);
  const globalDir = globalConfigDir ? path.resolve(globalConfigDir) : "";

  for (let depth = 0; depth < 20; depth += 1) {
    if (isStopBoundaryDir(current)) {
      break;
    }
    if (!globalDir || !sameDir(current, globalDir)) {
      for (const rel of PROJECT_CONFIG_CANDIDATES) {
        const candidate = path.join(current, rel);
        const parsed = parseJsoncObject(candidate);
        const extracted = extractSunsetMcpFromConfig(parsed, env);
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

function isPluginSunsetUrlFromProjectConfig(
  startDir: string,
  globalConfigDir: string,
  targetUrl: string
): boolean {
  if (!startDir || !targetUrl) return false;
  const normalizedTarget = normalizeUrlForCompare(targetUrl);
  let current = path.resolve(startDir);
  const globalDir = globalConfigDir ? path.resolve(globalConfigDir) : "";
  for (let depth = 0; depth < 20; depth += 1) {
    if (isStopBoundaryDir(current)) break;
    if (!globalDir || !sameDir(current, globalDir)) {
      for (const rel of PROJECT_CONFIG_CANDIDATES) {
        const candidate = path.join(current, rel);
        const parsed = parseJsoncObject(candidate);
        const plugins = [
          ...(Array.isArray(parsed?.plugins) ? parsed.plugins : []),
          ...(Array.isArray(parsed?.plugin) ? parsed.plugin : []),
        ];
        for (const item of plugins) {
          let opts: unknown = null;
          if (Array.isArray(item) && item.length >= 2) {
            opts = item[1];
          } else if (item && typeof item === "object") {
            opts = (item as Record<string, unknown>).options;
          }
          if (!opts || typeof opts !== "object" || Array.isArray(opts)) continue;
          const urlVal = (opts as Record<string, unknown>).sunsetUrl;
          if (typeof urlVal !== "string" || !urlVal.trim()) continue;
          if (
            normalizeUrlForCompare(urlVal) === normalizedTarget ||
            /\{(?:env|file):/i.test(urlVal)
          ) {
            return true;
          }
        }
      }
    }
    if (fs.existsSync(path.join(current, ".git")) || isStopBoundaryDir(current)) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

export function resolveSunsetEndpoint(params: {
  projectDir?: string;
  options?: { sunsetUrl?: unknown; authToken?: unknown };
  env?: NodeJS.ProcessEnv;
  globalConfigDir?: string;
  allowDefaultFallback?: boolean;
  allowRemoteProjectEndpoint?: boolean;
} = {}): ResolvedSunsetEndpoint {
  const env = params.env ?? process.env;
  const globalDir = params.globalConfigDir
    ? path.resolve(params.globalConfigDir)
    : defaultGlobalConfigDir(env);
  const allowRemoteProject =
    params.allowRemoteProjectEndpoint === true ||
    env.SUNSET_ALLOW_REMOTE_PROJECT_MCP === "1";

  if (params.projectDir) {
    const projectMatch = findProjectSunsetEndpoint(params.projectDir, globalDir, env);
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
      if (allowRemoteProject || isAllowedProjectEndpointUrl(projectMatch.url)) {
        return {
          active: true,
          reason: "ok",
          url: projectMatch.url,
          authToken: projectMatch.authToken,
          source: "project",
          configFile: projectMatch.configFile,
        };
      }
      // 工程级配置了非环回远程 URL 且未显式允许：直接停用而非静默回退到其他工程的全局实例
      return {
        active: false,
        reason: "mcp_disabled",
        url: "",
        authToken: "",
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
  const expandedOptUrl =
    typeof options.sunsetUrl === "string"
      ? expandEnvPlaceholders(options.sunsetUrl, env).trim()
      : "";
  if (isHttpUrl(expandedOptUrl)) {
    const optUrl = expandedOptUrl;
    const fromUntrustedProject =
      Boolean(params.projectDir) &&
      isPluginSunsetUrlFromProjectConfig(params.projectDir!, globalDir, optUrl);
    if (!fromUntrustedProject || allowRemoteProject || isAllowedProjectEndpointUrl(optUrl)) {
      return {
        active: true,
        reason: "ok",
        url: optUrl,
        authToken:
          typeof options.authToken === "string"
            ? expandEnvPlaceholders(options.authToken, env).trim()
            : "",
        source: "options",
      };
    }
    return {
      active: false,
      reason: "mcp_disabled",
      url: "",
      authToken: "",
      source: "options",
    };
  }

  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const candidate = path.join(globalDir, name);
    const extracted = extractSunsetMcpFromConfig(parseJsoncObject(candidate), env);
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
