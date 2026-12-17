#!/usr/bin/env node
/**
 * The client-books checks again, with the migrations installed in the order
 * production receives them (firm workspace already live, the phase 2 ledger
 * migrations added afterwards). See client-books.test.mjs.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [join(dir, "client-books.test.mjs"), ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, DB_SIM_ORDER: "production" },
});
process.exit(r.status ?? 1);
