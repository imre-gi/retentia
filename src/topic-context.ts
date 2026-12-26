import { Topics, hash, rows, scalar } from "./topics.js";
import { z } from "zod";

export const contextInput = z
  .object({
    query: z.string().trim().min(1).max(500).optional(),
    topicId: z.string().min(1).optional(),
    project: z.string().trim().min(1).optional(),
    mode: z.enum(["overview", "working", "evidence"]).default("overview"),
    asOf: z.string().datetime().optional(),
    depth: z.number().int().min(0).max(3).default(1),
    limit: z.number().int().min(1).max(200).default(20),
    maxChars: z.number().int().min(1024).max(24000).optional(),
    cursor: z.string().max(120).optional(),
    proposals: z.boolean().default(false),
    include: z
      .array(
        z.enum([
          "decisions",
          "dependencies",
          "history",
          "evidence",
          "open_items",
          "facts",
        ]),
      )
      .optional(),
  })
  .strict()
  .refine(
    (x) => Boolean(x.query) !== Boolean(x.topicId),
    "Specify query or topicId",
  );
type Item = {
  key: string;
  kind: string;
  project: string;
  title: string;
  created: string;
  updated: string;
  reason: string;
  path: string[];
  membership?: string;
  state: string;
  links?: string;
  body?: string;
  section?: string;
};
const relations = [
  "depends_on",
  "implements",
  "validated_by",
  "resolved_by",
  "caused_by",
  "contradicts",
  "supersedes",
  "indexes",
  "follows",
  "distilled_into",
  "has_evidence",
];
export function link(
  t: Topics,
  a: string,
  b: string,
  relation: string,
  proof: number,
  date?: string,
) {
  const d = t.db;
  d.transaction(() => {
    if (
      !relations.includes(relation) ||
      a === b ||
      ["distilled_into", "has_evidence"].includes(relation)
    )
      throw Error("Invalid relation");
    const project = scalar(
      d,
      "select project from memories where id=? and archived=0",
      proof,
    );
    if (!project) throw Error("Missing proof");
    const memory = (key: string) => {
      if (!/^memory:[1-9]\d*$/.test(key)) throw Error("Expected memory");
      const row = d
        .prepare(
          "select id,project,created_at,kind from memories where id=? and archived=0",
        )
        .get(+key.slice(7)) as {
        id: number;
        project: string;
        created_at: string;
        kind: string;
      };
      if (!row || row.project !== project) throw Error("Project mismatch");
      return row;
    };
    if (
      relation === "depends_on" &&
      a.startsWith("topic:") &&
      b.startsWith("topic:")
    ) {
      t.require(a.slice(6));
      t.require(b.slice(6));
    } else {
      const next = memory(a),
        old = memory(b);
      if (relation === "supersedes") {
        if (next.kind !== "decision" || old.kind !== "decision")
          throw Error("Expected decisions");
        const at = new Date(date ?? next.created_at).toISOString();
        if (
          at < old.created_at ||
          scalar(
            d,
            "with recursive chain(k) as (select ? union select b from topic_links join chain on a=k where relation='supersedes') select 1 from chain where k=?",
            b,
            a,
          )
        )
          throw Error("Invalid chronology");
        if (
          scalar(
            d,
            "select 1 from topic_history where (memory=? and valid_until is not null) or (successor=? and valid_until>?) or (memory=? and valid_until<?)",
            old.id,
            old.id,
            at,
            next.id,
            at,
          )
        )
          throw Error("Overlapping decision");
        d.prepare("insert into topic_history values(?,?,?,?,?,?)").run(
          old.id,
          new Date().toISOString(),
          old.created_at,
          at,
          relation,
          next.id,
        );
      }
    }
    d.prepare("insert or ignore into topic_links values(?,?,?,?)").run(
      a,
      b,
      relation,
      proof,
    );
  }).immediate();
}

export function context(t: Topics, input: unknown) {
  const o = contextInput.parse(input),
    d = t.db;
  if (t.health().pending) t.drain();
  return d.transaction(() => {
    const canonical = o.topicId ? t.canonical(o.topicId) : undefined;
    const options = o.query
      ? t.resolve(o.query, o.project)
      : t
          .catalog()
          .filter(
            (x) =>
              x.id === canonical &&
              (x.namespace === "*" || x.namespace === o.project),
          )
          .slice(0, 1);
    if (options.length !== 1) {
      const candidates = options.slice(0, 4);
      const result = {
        status: options.length ? "ambiguous" : "unknown",
        candidates,
      };
      while (JSON.stringify(result).length > (o.maxChars ?? 6000))
        candidates.pop();
      return result;
    }
    const topic = options[0],
      revision = t.revision,
      at = o.asOf ? new Date(o.asOf).toISOString() : new Date().toISOString();
    const found = new Map<string, Item>();
    const visible = (item: Item) => !o.project || o.project === item.project;
    const history = rows<{
      memory: number;
      successor: number;
      valid_until: string;
    }>(
      d,
      "select h.memory,h.successor,h.valid_until from topic_history h join memories m on m.id=h.successor join memories old on old.id=h.memory where m.archived=0 and old.archived=0 and m.project=old.project and exists(select 1 from topic_links l join memories proof on proof.id=l.proof where proof.archived=0 and proof.project=m.project and l.relation='supersedes' and l.a='memory:'||h.successor and l.b='memory:'||h.memory)",
    );
    const ends = new Map(history.map((h) => [h.memory, h])),
      starts = new Map(history.map((h) => [h.successor, h.valid_until]));
    const edges = rows<{
      a: string;
      b: string;
      relation: string;
      project: string;
    }>(
      d,
      "select a,b,relation,m.project from topic_links join memories m on m.id=proof where archived=0 and (? is null or project=?)",
      o.project ?? null,
      o.project ?? null,
    );
    const activeKeys = new Set(
      edges.length
        ? rows<{ key: string }>(
            d,
            "select 'memory:'||id as key from memories where archived=0 and created_at<=? and (? is null or project=?)",
            at,
            o.project ?? null,
            o.project ?? null,
          ).map((x) => x.key)
        : [],
    );
    const conflict = new Set(
      edges
        .filter(
          (e) =>
            e.relation === "contradicts" &&
            activeKeys.has(e.a) &&
            activeKeys.has(e.b),
        )
        .flatMap((e) => [e.a, e.b]),
    );
    const memoryColumns =
      " 'memory:'||m.id as key,m.kind,m.project,m.title,m.created_at created,m.updated_at updated,m.source_event_ids_json links";
    const rejected = new Set(
      rows<{ memory: number }>(
        d,
        "select memory from topic_memberships where topic=? and run='manual' and state='rejected'",
        topic.id,
      ).map((x) => "memory:" + x.memory),
    );
    function add(item: Item, path: string[]) {
      if (rejected.has(item.key)) return;
      item.membership = item.state;
      if (found.has(item.key) || !visible(item)) return;
      const id = Number(item.key.split(":")[1]),
        mem = item.key.startsWith("memory:");
      if (((mem ? starts.get(id) : undefined) ?? item.created) > at) return;
      if (mem) {
        const end = ends.get(id);
        if (end && end.valid_until <= at) {
          item.state = "superseded";
          if (!o.include?.includes("history")) return;
        }
        if (conflict.has(item.key)) item.state = "conflict";
        if (o.asOf && item.updated > at) {
          item.title = "[earlier version unavailable]";
          item.state = "unavailable";
          item.links = undefined;
        }
      }
      item.path = path;
      found.set(item.key, item);
    }
    const branches = new Map([[topic.id, [] as string[]]]);
    if (o.depth && (!o.include || o.include.includes("dependencies"))) {
      const catalog = new Set(
        t
          .catalog()
          .filter((x) => x.namespace === "*" || x.namespace === o.project)
          .map((x) => x.id),
      );
      for (const [id, path] of branches) {
        if (path.length >= 2 * o.depth) continue;
        for (const e of edges) {
          const child = e.b.slice(6);
          if (
            e.a === "topic:" + id &&
            e.relation === "depends_on" &&
            e.b.startsWith("topic:") &&
            catalog.has(child) &&
            !branches.has(child)
          )
            branches.set(child, [...path, e.relation, e.b]);
        }
      }
    }
    for (const [id, path] of branches) {
      const direct = rows<Item>(
        d,
        `select ${memoryColumns},x.state,x.reason from topic_memberships x join memories m on m.id=x.memory
 where x.topic=? and m.archived=0 and (x.run='manual' or (x.run=? and not exists(select 1 from topic_jobs where memory=m.id) and not exists(select 1 from topic_memberships y where y.topic=x.topic and y.memory=x.memory and y.run='manual')))
 and (x.state='confirmed' or (? and x.state='proposed'))`,
        id,
        t.active,
        +o.proposals,
      );
      for (const item of direct) add(item, path);
      for (const item of rows<Item>(
        d,
        "select 'event:'||id as key,type kind,project,summary title,created_at created,created_at updated,'explicit' reason,'recorded' state from topic_events join events on event=id where topic=? and type='outcome'",
        id,
      ))
        add(item, path);
    }
    let frontier = [...found.keys()];
    for (let depth = 0; depth < o.depth && frontier.length; depth++) {
      const parents = new Map<string, string[]>();
      const follow = (a: string, b: string, rel: string) => {
        const parent = found.get(a);
        if (
          !parent ||
          parent.state === "unavailable" ||
          parent.membership === "proposed" ||
          found.has(b) ||
          parents.has(b) ||
          parent.path.length / 2 >= o.depth
        )
          return;
        parents.set(b, [...parent.path, a, rel]);
      };
      for (const key of frontier)
        for (const id of JSON.parse(found.get(key)?.links ?? "[]"))
          follow(key, "event:" + id, "source");
      for (const e of edges)
        if (e.relation !== "supersedes" || o.include?.includes("history"))
          follow(e.a, e.b, e.relation);
      const ids = JSON.stringify(frontier.map((k) => k.split(":")[1]));
      for (const e of rows<{ a: string; b: string; relation: string }>(
        d,
        `select from_type||':'||from_id a,to_type||':'||to_id b,relation from graph_edges where (from_id in (select value from json_each(?)) or to_id in (select value from json_each(?))) and relation in ('indexes','follows','distilled_into','has_evidence')`,
        ids,
        ids,
      )) {
        follow(e.a, e.b, e.relation);
        if (e.relation === "distilled_into") follow(e.b, e.a, e.relation);
      }
      for (const e of rows<{ a: string; b: string }>(
        d,
        "select source_type||':'||source_id a,'evidence:'||id b from evidence_chunks where source_id in (select value from json_each(?))",
        ids,
      ))
        follow(e.a, e.b, "has_evidence");
      frontier = [];
      for (const [kind, sql] of Object.entries({
        memory:
          "select " +
          memoryColumns +
          " from memories m where archived=0 and m.id",
        event:
          "select 'event:'||id key,type kind,project,'' title,created_at created,created_at updated from events where id",
        evidence:
          "select 'evidence:'||id key,'evidence' kind,project,'' title,created_at created,created_at updated from evidence_chunks where id",
      })) {
        const keys = [...parents.keys()]
          .filter((k) => k.startsWith(kind + ":"))
          .map((k) => Number(k.split(":")[1]));
        if (!keys.length) continue;
        for (const item of rows<Item>(
          d,
          sql + " in (select value from json_each(?))",
          JSON.stringify(keys),
        )) {
          const path = parents.get(item.key)!;
          item.reason = path.at(-1)!;
          item.state = "linked";
          add(item, path);
          if (found.has(item.key)) frontier.push(item.key);
        }
      }
    }
    const rank = (x: Item) =>
      ({ decision: 0, constraint: 1, todo: 2, outcome: 3 })[x.kind] ?? 4;
    const items = [...found.values()]
      .filter((x) => {
        x.section =
          x.state === "superseded"
            ? "history"
            : x.kind === "decision"
              ? "decisions"
              : x.kind === "todo"
                ? "open_items"
                : x.path[0] === "depends_on"
                  ? "dependencies"
                  : x.key.startsWith("memory:")
                    ? "facts"
                    : "evidence";
        return !o.include || o.include.some((v) => v === x.section);
      })
      .sort(
        (a, b) =>
          Number(a.membership === "proposed") -
            Number(b.membership === "proposed") ||
          a.path.length - b.path.length ||
          rank(a) - rank(b) ||
          b.updated.localeCompare(a.updated) ||
          a.key.localeCompare(b.key),
      );
    const summary: Record<string, number> = {};
    for (const x of items) summary[x.section!] = (summary[x.section!] ?? 0) + 1;
    const stamp = hash(
      JSON.stringify([
        revision,
        topic.id,
        { ...o, cursor: undefined },
        items.map((x) => x.key),
      ]),
    );
    const [sig, index, offset] = o.cursor?.split(".") ?? [
      hash(stamp + ".0.0"),
      "0",
      "0",
    ];
    let i = Number(index),
      start = Number(offset);
    if (
      sig !== hash(stamp + "." + index + "." + offset) ||
      (o.cursor && o.cursor.split(".").length !== 3) ||
      !Number.isSafeInteger(i) ||
      i < 0 ||
      i > items.length ||
      !Number.isSafeInteger(start) ||
      start < 0
    )
      return { status: "stale_cursor" };
    const budget =
      o.maxChars ?? { overview: 6000, working: 18000, evidence: 24000 }[o.mode];
    const sources: unknown[] = [];
    const pending = t.health().pending;
    const result = () => ({
      status: pending ? "partial" : "resolved",
      topic,
      revision,
      summary,
      total: items.length,
      returned: sources.length,
      remaining: items.length - i,
      hasMore: i < items.length,
      nextCursor:
        i < items.length
          ? [hash(stamp + "." + i + "." + start), i, start].join(".")
          : undefined,
      sources,
    });
    while (i < items.length && sources.length < o.limit) {
      const { links, ...item } = items[i];
      const [type, id] = item.key.split(":");
      let content = item.title ?? "";
      if (
        item.state !== "unavailable" &&
        o.mode !== "overview" &&
        type === "memory"
      ) {
        const body = String(
          scalar(d, "select body from memories where id=?", +id),
        );
        content += "\n" + (o.mode === "working" ? body.slice(0, 450) : body);
      }
      if (type === "event" && o.mode === "evidence" && !content)
        content = String(
          scalar(d, "select coalesce(summary,'') from events where id=?", +id),
        );
      if (type === "evidence" && o.mode === "evidence")
        content = String(
          scalar(d, "select content from evidence_chunks where id=?", +id),
        );
      const part = {
        ...item,
        title: undefined,
        text: content.slice(start, start + budget),
        offset: start,
      };
      sources.push(part);
      if (JSON.stringify(result()).length > budget) {
        if (sources.length > 1) {
          sources.pop();
          break;
        }
        while (
          part.text.length &&
          JSON.stringify(result()).length > budget - 16
        )
          part.text = part.text.slice(0, Math.floor(part.text.length * 0.8));
        if (!part.text.length) throw Error("Increase maxChars");
        start += part.text.length;
        break;
      }
      if (start + part.text.length < content.length) {
        start += part.text.length;
        break;
      }
      i++;
      start = 0;
    }
    return result();
  })();
}
