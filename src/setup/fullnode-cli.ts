#!/usr/bin/env node
/**
 * CLI variant of the full-node stack generator — for people who don't
 * want the GUI:
 *
 *   npm run fullnode -- --network signet --prune 20000 --no-alby --alias "my node"
 *   npm run fullnode -- --datadir E:/bitcoin-data   # store the blockchain elsewhere
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  generateFullNodeStack,
  parseFullNodeArgs,
  type FullNodeOptions,
} from "./fullnode.js";
import { packageRoot } from "../env.js";

let options: FullNodeOptions;
try {
  options = parseFullNodeArgs(process.argv.slice(2));
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  console.error(
    "Usage: npm run fullnode -- [--network mainnet|testnet4|signet] " +
      "[--prune <MB>] [--no-alby] [--alias <name>] [--datadir <path>]",
  );
  process.exit(1);
}
const stack = generateFullNodeStack(options);

const dir = join(packageRoot, "fullnode");
for (const file of stack.files) {
  const abs = join(dir, file.relPath);
  const existed = existsSync(abs);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, file.content, { mode: file.mode ?? 0o644 });
  console.log(`${existed ? "regenerated" : "created"}  ${abs}`);
}

console.log("\nNext steps:");
for (const c of stack.commands) console.log(`  ${c}`);
console.log("\nNotes:");
for (const n of stack.notes) console.log(`  - ${n}`);
