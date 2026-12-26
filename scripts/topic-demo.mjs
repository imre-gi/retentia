// Reproducible, offline fixture. No personal database or model calls.
import assert from "node:assert/strict";
import { V2MemoryEngine } from "../dist/v2-engine.js";
import { context } from "../dist/topic-context.js";

const engine = new V2MemoryEngine(":memory:");
try {
  const topicId = engine.topics.define("*", "checkout", ["basket", "carrello"]);
  for (const [kind, title] of [
    ["decision", "Reserve stock before payment"],
    ["constraint", "Release reservations after ten minutes"],
    ["todo", "Verify retries after a timeout"],
  ]) {
    engine.addMemory({ kind, title, body: title, topicIds: [topicId] });
  }
  engine.addMemory({
    kind: "episode",
    title: "Basket icon changed",
    body: "A visual change outside the payment flow",
    pinned: true,
  });
  const result = context(engine.topics, { query: "basket" });
  assert.equal(result.status, "resolved");
  assert.equal(result.total, 3);
  assert.deepEqual(
    result.sources.map((x) => x.key),
    ["memory:1", "memory:2", "memory:3"],
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  engine.close();
}
