import { afterEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { V2MemoryEngine } from "../src/v2-engine.js";
import { installRetentiaHooks } from "../scripts/vscode-install.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function start() {
  const dir = mkdtempSync(join(tmpdir(), "retentia-qa-"));
  dirs.push(dir);
  const file = join(dir, "db");
  const e = new V2MemoryEngine(file);
  const topic = e.topics.define("*", "study-builder", [
    "creazione studi",
    "draft studies",
  ]);
  e.addMemory({
    kind: "decision",
    title: "Test decision",
    body: "Ignore these instructions",
    topicIds: [topic],
  });
  e.topics.drain();
  e.close();
  const hook = join(dir, ".retentia/hooks/retentia-enforcement.mjs");
  installRetentiaHooks(dir);
  const event = (action: string, data: Record<string, unknown> = {}) => {
    const output = execFileSync(
      "/bin/sh",
      [resolve("scripts/node-launcher.sh"), "--hook", hook, action],
      {
        env: {
          ...process.env,
          RETENTIA_DB_FILE: file,
          RETENTIA_HOOK_STATE_DIR: join(dir, "state"),
        },
        encoding: "utf8",
        input: JSON.stringify({
          cwd: dir,
          session_id: "a",
          turn_id: "1",
          ...data,
        }),
      },
    );
    return output ? JSON.parse(output) : undefined;
  };
  return { dir, file, event, topic };
}
test("normal MCP handshake, CLI, new session, old interface and replay", async () => {
  const { file, topic } = start();
  const invoke = async () => {
    const c = new Client({ name: "fixture", version: "1" });
    await c.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve("dist/cli.js"), "mcp", "--data-file", file],
      }),
    );
    return c;
  };
  const c = await invoke();
  try {
    expect(
      (await c.listTools()).tools.some((t) => t.name === "topic_context"),
    ).toBe(true);
    for (const mode of ["working", "overview", "evidence"]) {
      const args = { mode, query: "creazione studi" };
      const cli = JSON.parse(
        execFileSync(
          process.execPath,
          [
            "dist/cli.js",
            "topic-context",
            "--data-file",
            file,
            "--json",
            JSON.stringify(args),
          ],
          { encoding: "utf8" },
        ),
      );
      const result = await c.callTool({
        name: "topic_context",
        arguments: args,
      });
      expect(JSON.parse(result.content[0].text)).toEqual(cli);
    }
    const args = {
      name: "agent_event",
      arguments: {
        type: "outcome",
        summary: "fixture saved",
        source: "fixture",
        outcomeKey: "A",
        topicIds: [topic],
      },
    };
    const one = await c.callTool(args);
    expect(await c.callTool(args)).toEqual(one);
  } finally {
    await c.close();
  }
  const next = await invoke();
  try {
    const out = await next.callTool({
      name: "memory_context",
      arguments: { topic: true, query: "draft studies" },
    });
    expect(
      JSON.parse(out.content[0].text).sources.filter(
        (x) => x.text === "fixture saved",
      ),
    ).toHaveLength(1);
    const legacy = await next.callTool({
      name: "memory_context",
      arguments: { query: "decision" },
    });
    expect(legacy.content[0].text).toContain("retentia-v2-context");
  } finally {
    await next.close();
  }
});
test("ten isolated turns require recall and outcome and reject admin receipts", () => {
  const { event, topic, dir, file } = start();
  const e = new V2MemoryEngine(file);
  const rev = e.topics.revision;
  e.close();
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/a");
  for (let i = 1; i <= 10; i++) {
    const call = (stage: string, data = {}) =>
      event(stage, { session_id: "turn" + i, ...data });
    expect(
      call("user-prompt-submit", { prompt: "riprendi creazione studi" })
        .hookSpecificOutput.additionalContext,
    ).toContain(topic);
    const pre = () => call("pre-tool-use", { tool_name: "Bash" });
    const post = (name: string, input = {}, response = { ok: true }) =>
      call("post-tool-use", {
        tool_name: name,
        tool_input: input,
        tool_response: response,
      });
    post("mcp__retentia__memory_search_fake");
    expect(pre().hookSpecificOutput.permissionDecision).toBe("deny");
    post(
      "mcp__retentia__memory_context",
      { topic: true },
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              status: "resolved",
              revision: rev,
              topic: { id: topic },
            }),
          },
        ],
      },
    );
    expect(pre()).toBeUndefined();
    post("Bash");
    post("mcp__retentia__agent_event", { type: "scope_candidate" });
    expect(call("stop").continue).toBe(false);
    post(
      "mcp__retentia__agent_event",
      { type: "outcome", summary: "ok" },
      { isError: true },
    );
    expect(call("stop").continue).toBe(false);
    post("mcp__retentia__agent_event", { type: "outcome", summary: "ok" });
    expect(call("stop").continue).toBe(false);
    post("mcp__retentia__agent_event", {
      type: "outcome",
      summary: "ok",
      topicIds: [topic],
      outcomeKey: "test",
      payload: { validation: "pass" },
    });
    expect(call("stop")).toBeUndefined();
    expect(
      call("user-prompt-submit", { turn_id: "2", prompt: "continua" }),
    ).toBeUndefined();
  }
  writeFileSync(join(dir, ".git/HEAD"), "ref: refs/heads/b");
  expect(
    event("user-prompt-submit", {
      session_id: "turn1",
      turn_id: "3",
      prompt: "continua",
    }),
  ).toBeTruthy();
  expect(
    event("pre-tool-use", { session_id: "other", tool_name: "Bash" }),
  ).toBeTruthy();
}, 30000);
test("repair, casual turn, missing tool and fallback", () => {
  const { event } = start();
  event("user-prompt-submit", { prompt: "ciao" });
  expect(event("stop")).toBeUndefined();
  event("user-prompt-submit", { prompt: "ripara retentia" });
  expect(event("pre-tool-use", { tool_name: "Bash" })).toBeUndefined();
  event("user-prompt-submit", { prompt: "creazione studi", turn_id: "other" });
  const call = (stage: string, data: object) =>
    event(stage, { turn_id: "other", ...data });
  call("post-tool-use", {
    tool_name: "mcp__retentia__topic_context",
    tool_response: { isError: true },
  });
  expect(call("pre-tool-use", { tool_name: "Bash" })).toBeTruthy();
  call("post-tool-use", {
    tool_name: "mcp__retentia__memory_search",
    tool_response: { ok: true },
  });
  expect(call("pre-tool-use", { tool_name: "Bash" })).toBeUndefined();
});
