import esbuild from "esbuild";
import { chmod } from "node:fs/promises";
import { builtinModules } from "node:module";
import { resolve } from "node:path";

const prod = process.argv[2] === "production";
const nodeExternals = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

const pluginCtx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", ...nodeExternals],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: "main.js",
});

const cliCtx = await esbuild.context({
  entryPoints: ["src/cli.ts"],
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  alias: {
    obsidian: resolve("src/obsidian-cli-shim.ts"),
  },
  define: {
    __GSYNC_CLI_STANDALONE__: "true",
  },
  external: nodeExternals,
  banner: {
    js: "#!/usr/bin/env node",
  },
  logLevel: "info",
  sourcemap: false,
  treeShaking: true,
  outfile: "gdrive-sync-cli.cjs",
});

if (prod) {
  await pluginCtx.rebuild();
  await cliCtx.rebuild();
  await chmod("gdrive-sync-cli.cjs", 0o755).catch(() => undefined);
  await pluginCtx.dispose();
  await cliCtx.dispose();
  process.exit(0);
} else {
  await pluginCtx.watch();
  await cliCtx.watch();
}
