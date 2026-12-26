import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";

type DB = Database.Database;
export const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const rows = <T>(d: DB, sql: string, ...args: unknown[]) =>
  d.prepare(sql).all(...args) as T[];
export const scalar = (d: DB, sql: string, ...args: unknown[]) =>
  d
    .prepare(sql)
    .pluck()
    .get(...args);
type Topic = { id: string; slug: string; namespace: string; alias: string };
type Memory = {
  id: number;
  title: string;
  tags_json: string;
  project: string;
  archived: number;
};
const rules = 1;
export function install(d: DB) {
  if (scalar(d, "select 1 from sqlite_master where name='topic_state'")) {
    const version = scalar(d, "select version from topic_state");
    if (version === 3) return;
    if (version !== 1 && version !== 2) throw Error("Unsupported topic schema");
  }
  d.transaction(() => {
    d.exec(`
 CREATE TABLE IF NOT EXISTS topic_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER,revision INTEGER,active TEXT);
 INSERT OR IGNORE INTO topic_state VALUES(1,1,1,'initial');
 CREATE TABLE IF NOT EXISTS topics(id TEXT PRIMARY KEY,namespace TEXT NOT NULL,slug TEXT NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(namespace,slug));
 CREATE TABLE IF NOT EXISTS topic_aliases(topic TEXT REFERENCES topics(id),alias TEXT,original TEXT,PRIMARY KEY(topic,alias));
 CREATE INDEX IF NOT EXISTS alias_lookup ON topic_aliases(alias);
 CREATE TABLE IF NOT EXISTS topic_memberships(topic TEXT REFERENCES topics(id),memory INTEGER REFERENCES memories(id) ON DELETE CASCADE,run TEXT,state TEXT,reason TEXT,confidence REAL,fingerprint TEXT,PRIMARY KEY(topic,memory,run));
 CREATE INDEX IF NOT EXISTS topic_reverse ON topic_memberships(memory,run);
 CREATE TABLE IF NOT EXISTS topic_jobs(memory INTEGER PRIMARY KEY,queued INTEGER,attempts INTEGER DEFAULT 0,retry INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS topic_delta(run TEXT,memory INTEGER,PRIMARY KEY(run,memory));
 CREATE TABLE IF NOT EXISTS topic_runs(id TEXT PRIMARY KEY,previous TEXT,checkpoint INTEGER DEFAULT 0,rules INTEGER,manifest TEXT,status TEXT);
 CREATE TABLE IF NOT EXISTS topic_events(topic TEXT REFERENCES topics(id),event INTEGER REFERENCES events(id) ON DELETE CASCADE,PRIMARY KEY(topic,event));
 CREATE INDEX IF NOT EXISTS topic_events_reverse ON topic_events(event);
 CREATE TABLE IF NOT EXISTS topic_redirects(old TEXT PRIMARY KEY REFERENCES topics(id),target TEXT REFERENCES topics(id));
 CREATE TABLE IF NOT EXISTS topic_versions(memory INTEGER REFERENCES memories(id) ON DELETE CASCADE,observed TEXT,operation TEXT,PRIMARY KEY(memory,observed,operation));
 CREATE TABLE IF NOT EXISTS topic_receipts(key TEXT PRIMARY KEY,event INTEGER REFERENCES events(id) ON DELETE CASCADE,digest TEXT);
 CREATE TABLE IF NOT EXISTS topic_history(memory INTEGER,observed TEXT,valid_from TEXT,valid_until TEXT,reason TEXT,successor INTEGER,PRIMARY KEY(memory,observed));
 CREATE TABLE IF NOT EXISTS topic_links(a TEXT,b TEXT,relation TEXT,proof INTEGER REFERENCES memories(id) ON DELETE CASCADE,PRIMARY KEY(a,b,relation,proof));
 `);
    // Replace the initial preview triggers atomically when upgrading a v1 index.
    for (const op of ["insert", "update", "delete"])
      for (const table of ["memories", "events"])
        d.exec("drop trigger if exists topic_" + table + "_" + op);
    d.exec("update topic_state set version=3");
    for (const table of [
      "memories",
      "events",
      "graph_edges",
      "evidence_chunks",
      "topic_aliases",
      "topic_memberships",
      "topic_events",
      "topic_history",
      "topic_links",
    ]) {
      for (const op of ["insert", "update", "delete"]) {
        const ref = op === "delete" ? "old" : "new";
        d.exec(`CREATE TRIGGER IF NOT EXISTS topic_${table}_${op} AFTER ${op} ON ${table}
 ${table === "events" && op === "insert" ? "WHEN " + ref + ".type='outcome'" : ""}
 BEGIN
 UPDATE topic_state SET revision=revision+1;
 ${
   table !== "memories"
     ? ""
     : op === "delete"
       ? "DELETE FROM topic_jobs WHERE memory=old.id; DELETE FROM topic_history WHERE memory=old.id; DELETE FROM topic_links WHERE a='memory:'||old.id OR b='memory:'||old.id;"
       : "INSERT OR REPLACE INTO topic_jobs(memory,queued) VALUES(new.id,unixepoch()); INSERT OR REPLACE INTO topic_delta SELECT id,new.id FROM topic_runs WHERE status='building'; INSERT OR REPLACE INTO topic_delta SELECT 'restore:'||id,new.id FROM topic_runs WHERE status='active'; INSERT OR IGNORE INTO topic_versions VALUES(new.id,new.updated_at,'" +
         op +
         "');"
 }
 END`);
      }
    }
  }).immediate();
}

export class Topics {
  constructor(readonly db: DB) {
    install(db);
  }
  get revision() {
    return Number(scalar(this.db, "select revision from topic_state"));
  }
  get active() {
    return String(scalar(this.db, "select active from topic_state"));
  }
  catalog() {
    return rows<Topic>(
      this.db,
      "select id,slug,namespace,alias from topics join topic_aliases on topic=id where id not in (select old from topic_redirects) order by id,alias",
    );
  }
  define(
    namespace: string,
    slug: string,
    aliases: string[] = [],
    id?: string,
    queue = true,
  ) {
    if (
      namespace.length > 120 ||
      !namespace.trim() ||
      !normalize(slug) ||
      slug.length > 120 ||
      aliases.some((a) => !normalize(a) || a.length > 120)
    )
      throw Error("Invalid topic");
    return this.db
      .transaction(() => {
        const key =
          id ??
          String(
            scalar(
              this.db,
              "select id from topics where namespace=? and slug=?",
              namespace,
              slug,
            ) ?? randomUUID(),
          );
        if (id) this.require(id);
        if (this.canonical(key) !== key) return this.canonical(key);
        if (
          id &&
          !scalar(
            this.db,
            "select 1 from topics where id=? and namespace=?",
            id,
            namespace,
          )
        )
          throw Error("Namespace mismatch");
        const before = this.revision;
        this.db
          .prepare(
            "insert into topics(id,namespace,slug) values(?,?,?) on conflict(id) do update set slug=excluded.slug",
          )
          .run(key, namespace, slug);
        for (const a of [slug, ...aliases])
          this.db
            .prepare("insert or ignore into topic_aliases values(?,?,?)")
            .run(key, normalize(a), a);
        if (before !== this.revision && queue)
          this.db.exec(
            "insert or ignore into topic_jobs(memory,queued) select id,unixepoch() from memories;insert or ignore into topic_delta select r.id,m.id from topic_runs r cross join memories m where r.status='building'",
          );
        return key;
      })
      .immediate();
  }
  require(id: string) {
    if (
      !scalar(
        this.db,
        "select 1 from topics where id=? and id not in (select old from topic_redirects)",
        id,
      )
    )
      throw Error("Unknown topic");
  }
  canonical(id: string) {
    return String(
      scalar(this.db, "select target from topic_redirects where old=?", id) ??
        id,
    );
  }
  merge(from: string, to: string, apply = false) {
    const d = this.db;
    return d
      .transaction(() => {
        this.require(from);
        this.require(to);
        if (
          from === to ||
          !scalar(
            d,
            "select 1 from topics a join topics b on a.namespace=b.namespace where a.id=? and b.id=?",
            from,
            to,
          )
        )
          throw Error("Incompatible topics");
        const count = scalar(
          d,
          "select count(*) from topic_memberships where topic=?",
          from,
        );
        if (!apply) return { count, applied: false };
        if (
          scalar(
            d,
            "select 1 from topic_memberships a join topic_memberships b using(memory,run) where a.topic=? and b.topic=? and a.run='manual' and a.state<>b.state",
            from,
            to,
          )
        )
          throw Error("Resolve conflicting manual choices first");
        d.prepare(
          "insert or ignore into topic_aliases select ?,alias,original from topic_aliases where topic=?",
        ).run(to, from);
        d.prepare(
          "insert or ignore into topic_memberships select ?,memory,run,state,reason,confidence,fingerprint from topic_memberships where topic=?",
        ).run(to, from);
        d.prepare(
          "insert or ignore into topic_events select ?,event from topic_events where topic=?",
        ).run(to, from);
        d.prepare("insert into topic_redirects values(?,?)").run(from, to);
        d.prepare("update topic_redirects set target=? where target=?").run(
          to,
          from,
        );
        d.prepare(
          "insert or ignore into topic_links select case when a=? then ? else a end,case when b=? then ? else b end,relation,proof from topic_links where a=? or b=?",
        ).run(
          "topic:" + from,
          "topic:" + to,
          "topic:" + from,
          "topic:" + to,
          "topic:" + from,
          "topic:" + from,
        );
        d.exec(
          "insert or ignore into topic_jobs(memory,queued) select id,unixepoch() from memories; update topic_state set revision=revision+1",
        );
        return { count, applied: true };
      })
      .immediate();
  }
  resolve(query: string, project?: string) {
    const q = normalize(query);
    if (!q) throw Error("Empty query");
    const candidates = this.catalog().filter(
      (t) =>
        (t.namespace === "*" || t.namespace === project) &&
        (" " + q + " ").includes(" " + t.alias + " "),
    );
    const exact = candidates.filter((t) => t.alias === q);
    return [
      ...new Map(
        (exact.length
          ? exact
          : candidates.filter(
              (t) =>
                !candidates.some(
                  (u) =>
                    u.alias !== t.alias &&
                    (" " + u.alias + " ").includes(" " + t.alias + " "),
                ),
            )
        ).map((t) => [t.id, t]),
      ).values(),
    ];
  }
  assign(topic: string, memory: number, state = "confirmed") {
    this.require(topic);
    if (
      !scalar(
        this.db,
        "select 1 from topics t join memories m on m.id=? where t.id=? and (namespace='*' or namespace=m.project)",
        memory,
        topic,
      )
    )
      throw Error("Invalid scope");
    if (!["confirmed", "rejected"].includes(state))
      throw Error("Invalid membership");
    this.db
      .prepare(
        "insert or replace into topic_memberships values(?,?,'manual',?,'explicit',1,'')",
      )
      .run(topic, memory, state);
  }
  classify(m: Memory, catalog = this.catalog()) {
    if (m.archived) return [];
    const project = normalize(m.project);
    const tags = new Set<string>(JSON.parse(m.tags_json).map(normalize));
    const title = " " + normalize(m.title) + " ";
    const matches = new Map<string, string>();
    for (const t of catalog) {
      if (t.namespace !== "*" && t.namespace !== m.project) continue;
      if (tags.has(t.alias)) matches.set(t.id, "tag");
      else if (project === t.alias && !matches.has(t.id))
        matches.set(t.id, "project");
      else if (title.includes(" " + t.alias + " ") && !matches.has(t.id))
        matches.set(t.id, "title");
    }
    return [...matches].map(([id, reason]) => {
      const certain = catalog.some(
        (t) =>
          t.id === id &&
          (tags.has(t.alias) || project === t.alias) &&
          !catalog.some(
            (u) =>
              u.id !== id &&
              u.alias === t.alias &&
              (u.namespace === "*" || u.namespace === m.project),
          ),
      );
      return {
        id,
        reason,
        state: certain ? "confirmed" : "proposed",
        confidence: certain ? 1 : 0.5,
      };
    });
  }
  index(m: Memory, run: string, catalog: Topic[]) {
    const fp = hash(
      JSON.stringify([rules, m.title, m.tags_json, m.project, m.archived]),
    );
    this.db
      .prepare("delete from topic_memberships where memory=? and run=?")
      .run(m.id, run);
    const insert = this.db.prepare(
      "insert into topic_memberships values(?,?,?,?,?,?,?)",
    );
    for (const x of this.classify(m, catalog))
      insert.run(x.id, m.id, run, x.state, x.reason, x.confidence, fp);
  }
  // SQLite's immediate writer lock owns this bounded batch. A crash rolls it back.
  drain(limit = 200) {
    return this.db
      .transaction(() => {
        const catalog = this.catalog(),
          run = this.active;
        const batch = rows<Memory>(
          this.db,
          "select m.id,title,tags_json,project,archived from topic_jobs j join memories m on m.id=j.memory where retry<=unixepoch() and attempts<5 order by queued limit ?",
          limit,
        );
        for (const m of batch) {
          try {
            this.db.transaction(() => {
              this.index(m, run, catalog);
              this.db
                .prepare("delete from topic_jobs where memory=?")
                .run(m.id);
            })();
          } catch {
            this.db
              .prepare(
                "update topic_jobs set attempts=attempts+1,retry=unixepoch()+(1<<attempts) where memory=?",
              )
              .run(m.id);
          }
        }
        return batch.length;
      })
      .immediate();
  }
  diagnostics() {
    const unassigned = scalar(
      this.db,
      "select count(*) from memories m where m.archived=0 and not exists (select 1 from topic_memberships x where x.memory=m.id and x.run in ('manual',?) and x.state<>'rejected')",
      this.active,
    );
    return {
      ...this.health(),
      generation: this.active,
      revision: this.revision,
      unassigned,
    };
  }
  health() {
    return this.db
      .prepare(
        "select count(*) pending,coalesce(sum(attempts>=5),0) failed,coalesce(unixepoch()-min(queued),0) oldestSeconds from topic_jobs",
      )
      .get() as { pending: number; failed: number; oldestSeconds: number };
  }
  reindex(run: string, manifest: string, batches = Infinity) {
    if (!/^[a-z0-9-]{1,80}$/.test(run) || ["manual", "initial"].includes(run))
      throw Error("Invalid generation");
    const d = this.db;
    for (let n = 0; n < batches; n++) {
      const done = d
        .transaction(() => {
          const prior = this.active;
          const created = d
            .prepare(
              "insert or ignore into topic_runs values(?,?,0,?,?, 'building')",
            )
            .run(run, prior, rules, manifest);
          if (created.changes)
            d.prepare(
              "insert into topic_delta select ?,memory from topic_jobs",
            ).run("restore:" + run);
          const info = d
            .prepare("select * from topic_runs where id=?")
            .get(run) as {
            previous: string;
            checkpoint: number;
            manifest: string;
            status: string;
            rules: number;
          };
          if (info.manifest !== manifest || info.rules !== rules)
            throw Error("Manifest changed");
          if (info.status === "active" && prior === run) return true;
          if (info.previous !== prior || info.status !== "building")
            throw Error("Invalid generation state");
          const catalog = this.catalog();
          const batch = rows<Memory>(
            d,
            "select id,title,tags_json,project,archived from memories where id>? order by id limit 200",
            info.checkpoint,
          );
          if (batch.length) {
            for (const m of batch) this.index(m, run, catalog);
            d.prepare("update topic_runs set checkpoint=? where id=?").run(
              batch.at(-1)!.id,
              run,
            );
            return false;
          }
          // Reconcile edits below the checkpoint, including writes by old clients.
          for (const m of rows<Memory>(
            d,
            "select id,title,tags_json,project,archived from memories where id in (select memory from topic_delta where run=?)",
            run,
          ))
            this.index(m, run, catalog);
          d.prepare("delete from topic_delta where run=?").run(run);
          d.exec("delete from topic_jobs");
          d.prepare("update topic_state set active=?,revision=revision+1").run(
            run,
          );
          d.prepare("update topic_runs set status='active' where id=?").run(
            run,
          );
          return true;
        })
        .immediate();
      if (done) return true;
    }
    return false;
  }
  rollback(run: string) {
    this.db
      .transaction(() => {
        const prev = scalar(
          this.db,
          "select previous from topic_runs where id=? and status='active'",
          run,
        );
        if (!prev || this.active !== run) throw Error("Not active");
        this.db
          .prepare("update topic_state set active=?,revision=revision+1")
          .run(prev);
        this.db
          .prepare("update topic_runs set status='retired' where id=?")
          .run(run);
        this.db
          .prepare(
            "insert or ignore into topic_jobs(memory,queued) select memory,unixepoch() from topic_delta where run=? and memory in (select id from memories)",
          )
          .run("restore:" + run);
        // Preserve the prior generation. Only recompute sources changed since its last index.
        const old = new Map(
          rows<{ memory: number; fingerprint: string }>(
            this.db,
            "select memory,fingerprint from topic_memberships where run=?",
            prev,
          ).map((x) => [x.memory, x.fingerprint]),
        );
        const queue = this.db.prepare(
          "insert or replace into topic_jobs(memory,queued) values(?,unixepoch())",
        );
        for (const m of rows<Memory>(
          this.db,
          "select id,title,tags_json,project,archived from memories",
        )) {
          if (
            old.has(m.id) &&
            old.get(m.id) !==
              hash(
                JSON.stringify([
                  rules,
                  m.title,
                  m.tags_json,
                  m.project,
                  m.archived,
                ]),
              )
          )
            queue.run(m.id);
        }
      })
      .immediate();
  }
}
