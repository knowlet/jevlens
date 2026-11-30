import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { layoutShotPlan, publishLayoutShot } from "../scripts/layout-check.mjs";

test("layout screenshot stays in the workdir unless JEVLENS_LAYOUT_SHOT is set", () => {
  const workdir = mkdtempSync(path.join(tmpdir(), "jevlens-shot-"));
  const unset = layoutShotPlan(workdir, {});
  assert.equal(unset.file, path.join(workdir, "layout.png"));
  assert.equal(unset.copyTo, "");
  const shot = path.join(workdir, "layout.png");
  writeFileSync(shot, "png");
  assert.equal(publishLayoutShot(shot, unset.copyTo), shot);
  assert.equal(readFileSync(shot, "utf8"), "png");

  const dest = path.join(workdir, "out", "layout.png");
  const set = layoutShotPlan(workdir, { JEVLENS_LAYOUT_SHOT: dest });
  assert.equal(set.copyTo, dest);
  assert.equal(publishLayoutShot(shot, set.copyTo), dest);
  assert.equal(readFileSync(dest, "utf8"), "png");
});

test("layout check reports a browser that exits before writing a screenshot", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "jevlens-chrome-"));
  const stub = path.join(dir, "chrome.mjs");
  const log = path.join(dir, "args.txt");
  writeFileSync(stub, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(process.env.ARGS_LOG, process.argv.slice(2).join("\\n"));
console.error("Bad switch: --headless=old");
process.exit(1);
`);
  chmodSync(stub, 0o755);
  const script = fileURLToPath(new URL("../scripts/layout-check.mjs", import.meta.url));
  const started = Date.now();
  const proc = spawn(process.execPath, [script], {
    env: { ...process.env, JEVLENS_CHROME: stub, ARGS_LOG: log }
  });
  let stderr = "";
  proc.stderr.on("data", chunk => { stderr += chunk; });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`layout-check kept running after the browser exited\n${stderr}`));
    }, 3000);
    proc.on("exit", status => {
      clearTimeout(timer);
      resolve(status);
    });
  });
  assert.equal(code, 2);
  assert.match(stderr, /Bad switch: --headless=old/);
  assert.ok(Date.now() - started < 2000);
  const args = readFileSync(log, "utf8");
  assert.equal(args.includes("--headless=old"), false);
  assert.match(args, /--headless=new/);
});
