#!/usr/bin/env node
// Seal an AI plan to the app's plan key and add it to a plans index, ready to
// commit on the `ai-plans` branch. The app's Plans page fetches, opens,
// previews and (after password confirmation) runs it. See README-AI.md.
//
//   node scripts/plan-seal.mjs plan.json --key x25519:... --dir /path/to/ai-plans-checkout
//   node scripts/plan-seal.mjs plan.json --key-file plan-key.pub --dir .
//
// Writes <dir>/plans/<date>-<slug>.json (sealed) and updates <dir>/plans/index.json.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { PLAN_INDEX_PATH, keyId, parsePlan, planDigest, sealPlan } from "./lib/plan-core.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const planPath = args.find((arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"));
const key = flag("key") ?? (flag("key-file") ? readFileSync(flag("key-file"), "utf8").trim() : undefined);
const dir = flag("dir") ?? ".";
if (!planPath || !key) {
  console.error("Usage: node scripts/plan-seal.mjs plan.json (--key x25519:... | --key-file FILE) [--dir CHECKOUT]");
  process.exit(2);
}

const planText = readFileSync(planPath, "utf8");
const plan = parsePlan(planText); // structure only; the app checks actions and fields
const slug = plan.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "plan";
const file = `plans/${new Date().toISOString().slice(0, 10)}-${slug}-${planDigest(planText).slice(0, 8)}.json`;

mkdirSync(join(dir, "plans"), { recursive: true });
writeFileSync(join(dir, file), sealPlan(planText, key));
const indexPath = join(dir, PLAN_INDEX_PATH);
const index = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, "utf8")) : { plans: [] };
if (!index.plans.some((entry) => entry.file === file)) index.plans.push({ file, kid: keyId(key), addedAt: new Date().toISOString() });
writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
console.log(`Sealed "${plan.title}" (${plan.steps.length} steps) to key ${keyId(key)} -> ${file}`);
