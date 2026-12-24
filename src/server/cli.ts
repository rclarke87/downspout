/**
 * Admin commands, run inside the container:
 *   docker exec -it downspout bun run src/server/cli.ts reset-password
 *   docker exec downspout bun run src/server/cli.ts export > backup.json
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hashPassword, passwordProblem } from "./auth.ts";
import { Store } from "./db.ts";
import { backupJson } from "./export.ts";

const cmd = process.argv[2];
const path = join(process.env.DATA_DIR ?? "./data", "downspout.db");

if (cmd === "export") {
  if (!existsSync(path)) { console.error(`no database at ${path}`); process.exit(1); }
  const store = new Store(path);
  await Bun.write(Bun.stdout, backupJson(store) + "\n");
  store.close();
} else if (cmd === "reset-password") {
  const pw = process.stdin.isTTY ? prompt("New password (visible as you type): ") ?? "" : (await Bun.stdin.text()).replace(/\r?\n$/, "");
  const bad = passwordProblem(pw);
  if (bad) { console.error(bad); process.exit(1); }
  const store = new Store(path);
  store.setCredentials(await hashPassword(pw));
  const name = store.getUsername();
  store.close();
  console.log(`Password changed${name ? ` for ${JSON.stringify(name)}` : ""}. Every browser session was signed out.`);
} else {
  console.error("usage: bun run src/server/cli.ts reset-password   (reads the new password from the prompt, or from stdin when piped)\n       bun run src/server/cli.ts export           (prints the JSON backup)");
  process.exit(2);
}
