#!/usr/bin/env node
// pre-commit check: the 5 hardcoded version locations must all agree with
// package.json. Catches a partial/manual version edit before it's committed.
//
// Keep this list in step with scripts/bump-version.mjs — if a version string moves file, both
// have to follow it, or bump writes one place and this checks another.
import { readFileSync } from "fs";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const version = pkg.version;

const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const serverTs = readFileSync("src/server.ts", "utf8");
const gremlinTs = readFileSync("src/client/gremlin.ts", "utf8");
const plugin = JSON.parse(readFileSync("plugin/.claude-plugin/plugin.json", "utf8"));

const checks = [
  ["package-lock.json (root \"version\")", lock.version],
  ['package-lock.json (packages[""].version)', lock.packages?.[""]?.version],
  ["src/server.ts", serverTs.match(/SERVER_VERSION\s*=\s*['"]([\d.]+)['"]/)?.[1]],
  ["src/client/gremlin.ts", gremlinTs.match(/@gremlin\/gremlin-mcp\/([\d.]+)/)?.[1]],
  ["plugin/.claude-plugin/plugin.json", plugin.version],
];

const mismatches = checks.filter(([, v]) => v !== version);

if (mismatches.length > 0) {
  console.error(`\n✖ Version mismatch: package.json is ${version}, but:`);
  for (const [name, v] of mismatches) {
    console.error(`  - ${name}: ${v ?? "(not found)"}`);
  }
  console.error(`\n  Run: make bump VERSION=<major|minor|patch>, or fix manually to ${version}.\n`);
  process.exit(1);
}
