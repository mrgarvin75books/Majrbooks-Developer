#!/usr/bin/env node
/**
 * Runs every in-memory database check in this folder (PGlite, no Docker).
 *   npm i --no-save @electric-sql/pglite
 *   npm run test:db-sim
 */
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
let failed = 0;
for (const f of readdirSync(dir).filter((n) => n.endsWith(".test.mjs")).sort()) {
  console.log(`\n=== ${f}`);
  const r = spawnSync(process.execPath, [join(dir, f)], { stdio: "inherit" });
  if (r.status !== 0) failed++;
}
console.log(failed ? `\n${failed} suite(s) failed` : "\nAll database suites passed");
process.exit(failed ? 1 : 0);
