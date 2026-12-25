// AUTHORED-BY Claude Opus 5.6
// The production build of the app, with the client identifier the suite's servers publish.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CLIENT_ID } from "./support/hosts.mjs";

// Vite keeps what an earlier build left in dist/, which is outside its root.
rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
const result = spawnSync("npm", ["run", "build"], {
  cwd: fileURLToPath(new URL("..", import.meta.url)),
  env: { ...process.env, VITE_ENVIRONMENT_TYPE: "production", VITE_SOLID_CLIENT_ID: CLIENT_ID },
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(result.status ?? 1);
