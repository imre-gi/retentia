import { test, expect, afterEach } from "vitest";
import { V2MemoryEngine } from "../src/v2-engine.js";
import { context, link } from "../src/topic-context.js";
import { scalar } from "../src/topics.js";
import { backfill } from "../src/topic-backfill.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const stores: V2MemoryEngine[] = [];
afterEach(() => {
  for (const e of stores.splice(0)) e.close();
});
function fixture() {
  const e = new V2MemoryEngine(":memory:");
  stores.push(e);
  const t = e.topics;
  const id = t.define("*", "agent-memory", ["memoria agente"]);
  const add = (title: string, project = "A", tags = ["agent-memory"]) =>
    e.addMemory({ title, body: "test", kind: "decision", project, tags });
  const get = (opts = {}) =>
    JSON.parse(JSON.stringify(context(t, { topicId: id, ...opts })));
  return { e, t, id, add, get };
}
test("multilingual, ambiguous, project scope and manual overrides", () => {
  const { e, t, id, add, get } = fixture();
  const a = add("first"),
    b = add("second", "B");
  expect(t.resolve("riprendi memoria agente")[0].id).toBe(id);
  expect(get({ project: "A" }).total).toBe(1);
  t.assign(id, b.id, "rejected");
  expect(get().total).toBe(1);
  t.define("*", "renamed", [], id);
  expect(t.resolve("agent memory")[0].id).toBe(id);
  t.define("*", "another", ["memoria agente"]);
  expect(context(t, { query: "memoria agente" }).status).toBe("ambiguous");
  expect(context(t, { query: "nonexistent" }).status).toBe("unknown");
  expect(() => e.addMemory({ ...a, topicIds: ["missing"] })).toThrow();
  expect(e.listMemories()).toHaveLength(2);
});
test("manual links, archival, updates, merge, delete and invalidation", () => {
  const { e, t, id, add, get } = fixture();
  const a = add("one"),
    b = add("two");
  expect(get().total).toBe(2);
  e.updateMemory(a.id, { tags: [] });
  expect(get().total).toBe(1);
  t.assign(id, a.id);
  e.archiveMemory(a.id);
  expect(get().total).toBe(1);
  e.archiveMemory(a.id, false);
  e.mergeMemories(b.id, [a.id]);
  expect(get().total).toBe(1);
  e.deleteMemory(b.id);
  expect(get().total).toBe(0);
});
test("cycles, diamond, dangling and forbidden project", () => {
  const { e, add, get } = fixture();
  const a = add("root"),
    b = add("left", "A", []),
    c = add("right", "A", []),
    d = add("end", "A", []),
    f = add("hidden", "B", []);
  for (const [x, y] of [
    [a, b],
    [a, c],
    [b, d],
    [c, d],
    [d, a],
    [a, f],
  ])
    e.addEdge({
      fromType: "memory",
      fromId: String(x.id),
      toType: "memory",
      toId: String(y.id),
      relation: "indexes",
    });
  expect(get({ depth: 3, project: "A" }).total).toBe(4);
  expect(get({ depth: 0 }).total).toBe(1);
  e.deleteMemory(d.id);
  expect(get({ depth: 3 }).total).toBe(4);
});
test("budgeted fragments, stable enumeration, changed cursor", () => {
  const { e, add, get } = fixture();
  const a = add("first");
  e.updateMemory(a.id, { body: "x".repeat(9000) });
  for (let i = 0; i < 55; i++) add("item" + i);
  const opt = { maxChars: 1200, mode: "evidence" };
  let page = get(opt),
    size = 0;
  const cursor = page.nextCursor,
    seen = new Set();
  for (let n = 0; n < 100; n++) {
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(1200);
    for (const x of page.sources) {
      seen.add(x.key);
      if (x.key === "memory:" + a.id) size += x.text.length;
    }
    if (!page.hasMore) break;
    page = get({ ...opt, cursor: page.nextCursor });
  }
  expect(size).toBe(9006);
  expect(seen.size).toBe(56);
  add("later");
  expect(get({ ...opt, cursor }).status).toBe("stale_cursor");
  expect(get({ ...opt, cursor: "invalid" }).status).toBe("stale_cursor");
});
test("dated replacements, cycles, historical and current states", () => {
  const { e, t, id, get } = fixture();
  const key = (month: string) =>
    "memory:" +
    e.addMemory({
      kind: "decision",
      title: month,
      body: "",
      topicIds: [id],
      project: "A",
      createdAt: "2025-" + month + "-01T00:00:00.000Z",
    }).id;
  const a = key("09"),
    b = key("10"),
    c = key("11");
  link(t, b, a, "supersedes", 2);
  link(t, c, b, "supersedes", 3);
  expect(() => link(t, a, c, "supersedes", 1)).toThrow();
  for (const [month, k] of [
    ["09", a],
    ["10", b],
    ["11", c],
  ])
    expect(
      get({ asOf: "2025-" + month + "-01T00:00:00Z" }).sources.map(
        (x: { key: string }) => x.key,
      ),
    ).toEqual([k]);
  expect(get({ include: ["history"] }).total).toBe(2);
});
test("evidence, source events, outcome replay", () => {
  const { e, id, get } = fixture();
  const data = {
    type: "outcome",
    summary: "done",
    source: "fixture",
    topicIds: [id],
    outcomeKey: "test",
    project: "A",
  };
  const a = e.addEvent(data);
  expect(e.addEvent(data).id).toBe(a.id);
  expect(() => e.addEvent({ ...data, summary: "different" })).toThrow();
  const m = e.addMemory({
    kind: "todo",
    title: "work",
    body: "task",
    project: "A",
    topicIds: [id],
    sourceEventIds: [a.id],
  });
  e.addEvidence({
    sourceType: "memory",
    sourceId: String(m.id),
    content: "proof",
    project: "A",
  });
  expect(get({ mode: "evidence" }).total).toBe(3);
  expect(get({ mode: "evidence", project: "B" }).total).toBe(0);
});
test("restart, duplicate generation, rollback, poison job and edits below checkpoint", () => {
  const { add, get, t, e } = fixture();
  for (let i = 0; i < 205; i++) add("m" + i);
  expect(t.reindex("first", "a", 1)).toBe(false);
  e.updateMemory(1, { tags: [] });
  expect(() => t.reindex("first", "b")).toThrow();
  expect(t.reindex("first", "a")).toBe(true);
  expect(get().total).toBe(204);
  const rev = t.revision;
  t.reindex("first", "a");
  expect(t.revision).toBe(rev);
  t.rollback("first");
  while (t.drain()) {}
  expect(get().total).toBe(204);
  t.db.exec("update memories set tags_json='!' where id=2");
  t.drain();
  expect(scalar(t.db, "select attempts from topic_jobs")).toBe(1);
  expect(get().status).toBe("partial");
});
test("dry run, manifest and original rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "topic-"));
  try {
    const db = join(dir, "test.db"),
      dict = join(dir, "dict.json");
    const e = new V2MemoryEngine(db);
    e.addMemory({ kind: "fact", title: "A", body: "B", tags: ["foo"] });
    e.close();
    writeFileSync(dict, JSON.stringify([{ slug: "foo" }]));
    const run = backfill(db, dict, "pilot");
    expect(() => backfill(db, dict, "pilot", "invalid")).toThrow();
    const applied = backfill(db, dict, "pilot", run.manifest);
    expect(applied.balance).toEqual(run.balance);
    expect(backfill(db, dict, "pilot", run.manifest).before).toEqual(
      run.before,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two connections, older writer and dirty checkpoint reconciliation", () => {
  const dir = mkdtempSync(join(tmpdir(), "topic-"));
  const db = join(dir, "test.db");
  const a = new V2MemoryEngine(db),
    b = new V2MemoryEngine(db);
  try {
    const topicId = a.topics.define("*", "demo");
    const m = a.addMemory({
      kind: "fact",
      title: "alpha",
      body: "x",
      tags: ["demo"],
    });
    a.topics.reindex("next", "m", 1);
    b.updateMemory(m.id, { tags: [] });
    b.topics.drain();
    a.topics.reindex("next", "m");
    expect(context(a.topics, { topicId })).toMatchObject({ total: 0 });
    a.addImportedEvent("external", {
      type: "outcome",
      summary: "first",
      source: "fixture",
    });
    const rev = b.topics.revision;
    b.addImportedEvent("external", {
      type: "outcome",
      summary: "second",
      source: "fixture",
    });
    expect(a.topics.revision).toBeGreaterThan(rev);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("merge preview and redirects, ambiguous history and proof withdrawal", () => {
  const { e, t, id, add, get } = fixture();
  const a = add("first"),
    b = add("second");
  const other = t.define("*", "alternative");
  expect(t.merge(id, other).applied).toBe(false);
  expect(t.canonical(id)).toBe(id);
  t.merge(id, other, true);
  expect(t.canonical(id)).toBe(other);
  expect(() => t.merge(other, id, true)).toThrow();
  link(t, "memory:" + a.id, "memory:" + b.id, "contradicts", a.id);
  expect(
    get().sources.every((x: { state: string }) => x.state === "conflict"),
  ).toBe(true);
  e.archiveMemory(a.id);
  expect(get().sources[0].state).toBe("confirmed");
});
test("project namespaces and invalid input cannot disclose hidden topic sources", () => {
  const { t, add } = fixture();
  const topicId = t.define("A", "private");
  const b = add("second", "B");
  expect(() => t.assign(topicId, b.id)).toThrow();
  expect(context(t, { topicId, project: "B" }).status).toBe("unknown");
  expect(() => context(t, { topicId, maxChars: 10 })).toThrow();
  expect(() => context(t, { topicId, depth: 4 })).toThrow();
  expect(() => context(t, { topicId, query: "private" })).toThrow();
});
test("rollback requeues new and previously unmatched memories even after drain", () => {
  const { t, add, get, e } = fixture();
  const a = add("old", "A", []);
  t.drain();
  t.reindex("again", "m");
  e.updateMemory(a.id, { tags: ["agent-memory"] });
  add("new");
  t.drain();
  t.rollback("again");
  expect(get().total).toBe(2);
});
test("manual rejection blocks graph re-entry and invalid proof keys fail", () => {
  const { e, t, id, add, get } = fixture();
  const a = add("root"),
    b = add("hidden");
  t.assign(id, b.id, "rejected");
  e.addEdge({
    fromType: "memory",
    fromId: String(a.id),
    toType: "memory",
    toId: String(b.id),
    relation: "indexes",
  });
  expect(get().total).toBe(1);
  expect(() => link(t, "memory:01", "memory:2", "contradicts", a.id)).toThrow();
});
test("invalid runs and failed catalog changes leave no visible aliases", () => {
  const dir = mkdtempSync(join(tmpdir(), "topic-"));
  try {
    const file = join(dir, "test.db"),
      dict = join(dir, "topics.json");
    const e = new V2MemoryEngine(file);
    writeFileSync(dict, JSON.stringify([{ slug: "first" }, { slug: "--" }]));
    expect(() => backfill(file, dict, "manual", "bad")).toThrow();
    expect(() => backfill(file, dict, "first")).toThrow();
    expect(e.topics.catalog()).toEqual([]);
    writeFileSync(dict, JSON.stringify([{ slug: "second" }]));
    const preview = backfill(file, dict, "second");
    e.topics.define("*", "another");
    expect(() => backfill(file, dict, "second", preview.manifest)).toThrow();
    expect(e.topics.resolve("second")).toEqual([]);
    e.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
