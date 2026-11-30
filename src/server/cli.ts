/** Admin commands, run inside the container: docker exec -it downspout bun run src/server/cli.ts reset-password */
import { join } from "node:path";
import { hashPassword, passwordProblem } from "./auth.ts";
import { Store } from "./db.ts";

const cmd = process.argv[2];
if (cmd !== "reset-password") {
  console.error("usage: bun run src/server/cli.ts reset-password   (reads the new password from the prompt, or from stdin when piped)");
  process.exit(2);
}
const dataDir = process.env.DATA_DIR ?? "./data";
let pw: string;
if (process.stdin.isTTY) {
  const a = prompt("New password (visible as you type): ") ?? "";
  pw = a;
} else {
  pw = (await Bun.stdin.text()).replace(/\r?\n$/, "");
}
const bad = passwordProblem(pw);
if (bad) { console.error(bad); process.exit(1); }
const store = new Store(join(dataDir, "downspout.db"));
store.setPasswordHash(await hashPassword(pw));
store.close();
console.log("Password changed. Every browser session was signed out.");
