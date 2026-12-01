/**
 * Build a Node 24 single-file executable.
 * The blob bundles the app and the Feishu SDK. SQLite stays the Node builtin
 * `node:sqlite`, which is already inside the node binary we copy. No native addons.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const seaDir = path.join(root, "dist", "sea");
// Node's SEA loader executes the blob as CommonJS. An .mjs bundle is rejected
// with "Cannot use import statement", so the entry stays CJS.
const bundlePath = path.join(seaDir, "lark-mention.cjs");
const blobPath = path.join(seaDir, "sea-prep.blob");
const configPath = path.join(seaDir, "sea-config.json");
const binaryName = `lark-mention-${process.platform}-${process.arch}`;
const binaryPath = path.join(root, "dist", binaryName);
const fuse = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

function fail(message) {
  process.stderr.write(`package: ${message}\n`);
  process.exit(1);
}

const major = Number(process.versions.node.split(".")[0]);
if (major < 24) {
  fail(`Node ${process.versions.node} is too old. Use Node 24 so the embedded runtime matches.`);
}

mkdirSync(seaDir, { recursive: true });

await esbuild.build({
  absWorkingDir: root,
  entryPoints: ["src/index.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  logOverride: { "empty-import-meta": "silent" },
  target: "node24",
  outfile: bundlePath,
  legalComments: "none",
  // Optional native accelerators for ws. The pure-JS path is used when they are absent.
  external: ["bufferutil", "utf-8-validate"],
});

writeFileSync(
  configPath,
  `${JSON.stringify(
    {
      main: path.relative(root, bundlePath),
      output: path.relative(root, blobPath),
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    },
    null,
    2,
  )}\n`,
);

const sea = spawnSync(process.execPath, ["--experimental-sea-config", configPath], {
  cwd: root,
  stdio: "inherit",
});
if (sea.status !== 0) fail("node --experimental-sea-config failed");

copyFileSync(process.execPath, binaryPath);
chmodSync(binaryPath, 0o755);

if (process.platform === "darwin") {
  spawnSync("codesign", ["--remove-signature", binaryPath], { stdio: "inherit" });
}

const postject = path.join(root, "node_modules", "postject", "dist", "cli.js");
const injectArgs = [postject, binaryPath, "NODE_SEA_BLOB", blobPath, "--sentinel-fuse", fuse];
if (process.platform === "darwin") {
  injectArgs.push("--macho-segment-name", "NODE_SEA");
}
const injected = spawnSync(process.execPath, injectArgs, { cwd: root, stdio: "inherit" });
if (injected.status !== 0) fail("postject failed");

if (process.platform === "darwin") {
  const signed = spawnSync("codesign", ["--sign", "-", "--force", binaryPath], {
    stdio: "inherit",
  });
  if (signed.status !== 0) fail("codesign failed");
}

process.stdout.write(`package: wrote ${binaryPath}\n`);
