#!/usr/bin/env node
/**
 * The upgrade regression again, replaying the installer files that were
 * pasted into production (supabase/install) instead of the migrations.
 * See upgrade-regression.test.mjs.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const r = spawnSync(process.execPath, [join(dir, "upgrade-regression.test.mjs"), ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, DB_SIM_INSTALLER: "1" },
});
process.exit(r.status ?? 1);
