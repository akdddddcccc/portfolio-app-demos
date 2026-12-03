import fs from "node:fs";
import path from "node:path";
import { packageManagerCommand, readRegistry, repoRoot, run } from "./lib.mjs";

const registry = readRegistry();
run("node", ["scripts/validate-registry.mjs"], repoRoot);

const outputRoot = path.join(repoRoot, "dist");
fs.rmSync(outputRoot, { recursive: true, force: true });
fs.mkdirSync(outputRoot, { recursive: true });

for (const app of registry.apps) {
  const appRoot = path.join(repoRoot, app.path);
  const [command, args] = packageManagerCommand(app.packageManager).build;
  console.log(`\nBuilding ${app.title} at ${app.publicPath}`);
  run(command, args, appRoot, { PORTFOLIO_APP_PUBLIC_PATH: app.publicPath });

  const source = path.join(appRoot, app.buildOutput);
  const destination = path.join(outputRoot, app.slug);
  const entry = path.join(source, "index.html");
  if (!fs.existsSync(entry)) throw new Error(`${app.slug} build did not produce ${entry}`);

  fs.cpSync(source, destination, { recursive: true });
}

run("node", ["scripts/build-directory.mjs"], repoRoot);
fs.writeFileSync(path.join(outputRoot, "apps.json"), `${JSON.stringify(registry, null, 2)}\n`);
console.log(`\nBuilt ${registry.apps.length} app(s) into ${outputRoot}`);
