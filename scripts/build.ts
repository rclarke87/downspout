import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });

const out = await Bun.build({
  entrypoints: ["src/web/app.ts"],
  outdir: "dist",
  target: "browser",
  minify: true,
  naming: "app.js",
});
if (!out.success) {
  for (const l of out.logs) console.error(l);
  process.exit(1);
}
copyFileSync("src/web/index.html", "dist/index.html");
copyFileSync("src/web/styles.css", "dist/styles.css");
cpSync("src/web/fonts", "dist/fonts", { recursive: true });
console.log("built dist/ (app.js, index.html, styles.css)");
