import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

test.skipIf(process.platform === "win32")("launcher selects a compatible nvm runtime and fails cleanly without SQLite", () => {
  const dir = mkdtempSync(join(tmpdir(), "retentia runtime "));
  try {
    const nodeDir = join(dir, ".nvm/versions/node/v24.0.0/bin");
    mkdirSync(nodeDir, { recursive: true });
    symlinkSync(process.execPath, join(nodeDir, "node"));
    const brokenBin = join(dir, "broken-bin");
    mkdirSync(brokenBin);
    writeFileSync(join(brokenBin, "node"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(brokenBin, "node"), 0o755);
    const launcher = resolve("scripts/node-launcher.sh");
    const env = { ...process.env, HOME: dir, PATH: `${brokenBin}:/usr/bin:/bin` };
    const result = spawnSync("/bin/sh", [launcher, "-e", "process.stdout.write('ok')"], { env, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ok");
    const isolated = join(dir, "isolated");
    mkdirSync(join(isolated, "scripts"), { recursive: true });
    writeFileSync(join(isolated, "scripts/node-launcher.sh"), readFileSync(launcher));
    writeFileSync(join(isolated, "package.json"), "{}");
    mkdirSync(join(isolated, "node_modules/better-sqlite3"), { recursive: true });
    writeFileSync(join(isolated, "node_modules/better-sqlite3/index.js"), "throw new Error('incompatible binding')");
    const failure = spawnSync("/bin/sh", [join(isolated, "scripts/node-launcher.sh"), "-e", "0"], { env, encoding: "utf8" });
    expect(failure.status).toBe(1);
    expect(failure.stdout).toBe("");
    expect(failure.stderr).toContain("compatible SQLite");
    expect(execFileSync("/bin/sh", [join(isolated, "scripts/node-launcher.sh"), "--hook", "-e", "process.stdout.write('hook')"], { env, encoding: "utf8" })).toBe("hook");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("CLI configuration resolves the launcher through an npm-style symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "retentia symlink "));
  try {
    const cliLink = join(dir, "retentia");
    symlinkSync(resolve("dist/cli.js"), cliLink);
    const config = JSON.parse(execFileSync(process.execPath, [cliLink, "mcp-config", "--client", "claude-code"], { encoding: "utf8" }));
    expect(config.mcpServers.retentia.command).toBe("/bin/sh");
    expect(config.mcpServers.retentia.args[0]).toBe(resolve("scripts/node-launcher.sh"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
