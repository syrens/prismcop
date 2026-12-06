import * as esbuild from "esbuild";
import { copyFileSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWatch = process.argv.includes("--watch");

const prismWasmSrc = path.resolve(
  __dirname,
  "node_modules/@ruby/prism/src/prism.wasm"
);
const prismWasmDest = path.resolve(__dirname, "dist/server/prism.wasm");

/** @type {esbuild.Plugin} */
const copyPrismWasmPlugin = {
  name: "copy-prism-wasm",
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length > 0) return;
      if (!existsSync(prismWasmSrc)) {
        throw new Error(`prism.wasm not found at ${prismWasmSrc}`);
      }
      mkdirSync(path.dirname(prismWasmDest), { recursive: true });
      copyFileSync(prismWasmSrc, prismWasmDest);
    });
  },
};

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
  plugins: [copyPrismWasmPlugin],
};

async function main() {
  if (isWatch) {
    const [clientCtx, serverCtx] = await Promise.all([
      esbuild.context(clientConfig),
      esbuild.context(serverConfig),
    ]);
    await Promise.all([clientCtx.watch(), serverCtx.watch()]);
    console.log("Watching client and server bundles...");
  } else {
    await Promise.all([
      esbuild.build(clientConfig),
      esbuild.build(serverConfig),
    ]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
