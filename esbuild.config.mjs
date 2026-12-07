import * as esbuild from "esbuild";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWatch = process.argv.includes("--watch");

const prismWasmSrc = path.resolve(
  __dirname,
  "node_modules/@ruby/prism/src/prism.wasm"
);
const serverWasmDest = path.resolve(__dirname, "dist/server/prism.wasm");
const cliWasmDest = path.resolve(__dirname, "dist/prism.wasm");
const cliOutfile = path.resolve(__dirname, "dist/cli.js");
const cliWorkerOutfile = path.resolve(__dirname, "dist/cli-worker.js");

const WASI_WARNING_SUPPRESS_SNIPPET =
  '(() => { const orig = process.emitWarning; process.emitWarning = function (warning, ...args) { const msg = typeof warning === "string" ? warning : warning && typeof warning.message === "string" ? warning.message : ""; const type = typeof args[0] === "string" ? args[0] : args[0] && typeof args[0] === "object" ? args[0].type : warning && warning.name; if (type === "ExperimentalWarning" && msg.includes("WASI")) return; return orig.call(this, warning, ...args); }; })();';

function createCopyPrismWasmPlugin(destPath, makeExecutablePath) {
  /** @type {esbuild.Plugin} */
  return {
    name: `copy-prism-wasm-${path.basename(path.dirname(destPath))}`,
    setup(build) {
      build.onEnd((result) => {
        if (result.errors.length > 0) return;
        if (!existsSync(prismWasmSrc)) {
          throw new Error(`prism.wasm not found at ${prismWasmSrc}`);
        }
        mkdirSync(path.dirname(destPath), { recursive: true });
        copyFileSync(prismWasmSrc, destPath);
        if (makeExecutablePath && existsSync(makeExecutablePath)) {
          chmodSync(makeExecutablePath, 0o755);
        }
      });
    },
  };
}

/** @type {esbuild.BuildOptions} */
const clientConfig = {
  entryPoints: [path.resolve(__dirname, "client/src/extension.ts")],
  outfile: path.resolve(__dirname, "dist/client/extension.js"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  keepNames: true,
  external: ["vscode"],
  sourcemap: true,
  logLevel: "info",
};

/** @type {esbuild.BuildOptions} */
const serverConfig = {
  entryPoints: [path.resolve(__dirname, "server/src/server.ts")],
  outfile: path.resolve(__dirname, "dist/server/server.js"),
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  keepNames: true,
  sourcemap: true,
  logLevel: "info",
  // @ruby/prism resolves prism.wasm via `new URL("prism.wasm", import.meta.url)`.
  // Shim import.meta.url in the CJS bundle so it resolves to dist/server/prism.wasm.
  banner: {
    js: 'const __import_meta_url = require("node:url").pathToFileURL(__filename).href;',
  },
  define: {
    "import.meta.url": "__import_meta_url",
  },
  plugins: [createCopyPrismWasmPlugin(serverWasmDest)],
};

/** @type {esbuild.BuildOptions} */
const cliConfig = {
  entryPoints: [path.resolve(__dirname, "cli/src/index.ts")],
  outfile: cliOutfile,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  keepNames: true,
  sourcemap: true,
  logLevel: "info",
  banner: {
    js: [
      "#!/usr/bin/env node",
      WASI_WARNING_SUPPRESS_SNIPPET,
      'const __import_meta_url = require("node:url").pathToFileURL(__filename).href;',
    ].join("\n"),
  },
  define: {
    "import.meta.url": "__import_meta_url",
  },
  plugins: [createCopyPrismWasmPlugin(cliWasmDest, cliOutfile)],
};

/** @type {esbuild.BuildOptions} */
const cliWorkerConfig = {
  entryPoints: [path.resolve(__dirname, "cli/src/worker.ts")],
  outfile: cliWorkerOutfile,
  bundle: true,
  platform: "node",
  target: "node20",
  format: "cjs",
  keepNames: true,
  sourcemap: true,
  logLevel: "info",
  banner: {
    js: [
      WASI_WARNING_SUPPRESS_SNIPPET,
      'const __import_meta_url = require("node:url").pathToFileURL(__filename).href;',
    ].join("\n"),
  },
  define: {
    "import.meta.url": "__import_meta_url",
  },
};

async function main() {
  if (isWatch) {
    const [clientCtx, serverCtx, cliCtx, cliWorkerCtx] = await Promise.all([
      esbuild.context(clientConfig),
      esbuild.context(serverConfig),
      esbuild.context(cliConfig),
      esbuild.context(cliWorkerConfig),
    ]);
    await Promise.all([
      clientCtx.watch(),
      serverCtx.watch(),
      cliCtx.watch(),
      cliWorkerCtx.watch(),
    ]);
    console.log("Watching client, server, CLI, and CLI worker bundles...");
  } else {
    await Promise.all([
      esbuild.build(clientConfig),
      esbuild.build(serverConfig),
      esbuild.build(cliConfig),
      esbuild.build(cliWorkerConfig),
    ]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
