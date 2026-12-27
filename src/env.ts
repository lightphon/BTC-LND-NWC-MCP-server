/**
 * Minimal .env support — zero dependencies.
 *
 * Loads `<package root>/.env` (if present) into process.env without
 * overriding variables that are already set, so values passed by the MCP
 * client config always win over the file.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute path to the package root (the directory containing package.json). */
export const packageRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const envFilePath = join(packageRoot, ".env");

/** "~/x" as a shell would read it: no shell sees the values of a .env file
 *  or an MCP client config. */
export const expandHome = (path: string): string =>
  path.replace(/^~(?=$|[\\/])/, () => homedir());

/** Where the spending ledger lives: outside the package, so that updating
 *  or reinstalling it doesn't reset the budget. */
export const dataDir = (env: NodeJS.ProcessEnv = process.env): string =>
  normalize(expandHome(env.BTC_MCP_DATA_DIR?.trim() || "~/.btc-mcp-srv"));

/** Parse the content of a .env file into key/value pairs. */
export function parseEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip optional surrounding quotes
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * `env` completed with the variables of a .env file, which never override
 * the ones already set. Reads the file every time and modifies nothing.
 */
export function withDotEnv(
  env: NodeJS.ProcessEnv,
  path = envFilePath,
): NodeJS.ProcessEnv {
  const merged = { ...env };
  if (!existsSync(path)) return merged;
  const parsed = parseEnv(readFileSync(path, "utf8"));
  for (const [key, value] of Object.entries(parsed)) {
    if (merged[key] == null || merged[key] === "") merged[key] = value;
  }
  return merged;
}

/** Load .env from the package root into process.env (non-overriding). */
export function loadDotEnv(path = envFilePath): void {
  Object.assign(process.env, withDotEnv(process.env, path));
}
