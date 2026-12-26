import Database from "better-sqlite3";
import { z } from "zod";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Topics, hash, rows, scalar, normalize } from "./topics.js";

const dictionary = z
  .array(
    z.object({
      namespace: z.string().default("*"),
      slug: z.string().min(1),
      aliases: z.array(z.string()).default([]),
    }),
  )
  .min(1);
export function inventory(d: Database.Database) {
  const digest = createHash("sha256");
  const counts: Record<string, number> = {};
  for (const table of [
    "memories",
    "events",
    "event_imports",
    "graph_edges",
    "evidence_chunks",
  ]) {
    let n = 0;
    for (const row of d
      .prepare("select * from " + table + " order by rowid")
      .iterate()) {
      digest.update(JSON.stringify(row));
      n++;
    }
    counts[table] = n;
  }
  return { counts, digest: digest.digest("hex") };
}
export function backfill(
  file: string,
  config: string,
  run: string,
  approve?: string,
) {
  if (!/^[a-z0-9-]{1,80}$/.test(run) || ["manual", "initial"].includes(run))
    throw Error("Invalid generation");
  const definitions = dictionary.parse(
    JSON.parse(readFileSync(config, "utf8")),
  );
  const source = new Database(file, { readonly: true, fileMustExist: true });
  try {
    source.exec("BEGIN");
    const before = inventory(source);
    const catalog = (db: Database.Database) =>
      scalar(db, "select 1 from sqlite_master where name='topic_aliases'")
        ? rows<{ namespace: string; slug: string; original: string }>(
            db,
            "select namespace,slug,original from topics join topic_aliases on id=topic" +
              (scalar(
                db,
                "select 1 from sqlite_master where name='topic_redirects'",
              )
                ? " where id not in (select old from topic_redirects)"
                : "") +
              " order by namespace,slug,original",
          )
        : [];
    const existing = catalog(source);
    const key = (ns: string, slug: string, name: string) =>
      JSON.stringify([ns, slug, normalize(name)]);
    const effective = new Set(
      existing.map((a) => key(a.namespace, a.slug, a.original)),
    );
    const priorSize = effective.size;
    for (const x of definitions)
      for (const alias of [x.slug, ...x.aliases])
        effective.add(key(x.namespace, x.slug, alias));
    const manifest = hash(
      JSON.stringify([
        3,
        run,
        definitions,
        before.digest,
        [...effective].sort(),
      ]),
    );
    if (approve !== undefined && approve !== manifest)
      throw Error("Stale or incorrect manifest");
    // A simulation has no output database path. Only classification metadata leaves the read-only connection.
    const target = approve
      ? new Database(file, { fileMustExist: true })
      : new Database(":memory:");
    try {
      if (!approve) {
        target.exec(
          "create table memories(id integer primary key,title,tags_json,project,archived,updated_at);create table events(id integer primary key,type);create table graph_edges(id);create table evidence_chunks(id)",
        );
        const put = target.prepare(
          "insert into memories values(?,?,?,?,?,null)",
        );
        for (const row of source
          .prepare("select id,title,tags_json,project,archived from memories")
          .raw()
          .iterate() as Iterable<unknown[]>)
          put.run(...row);
      }
      if (approve) source.exec("COMMIT");
      const t = new Topics(target);
      if (
        approve &&
        scalar(
          target,
          "select 1 from topic_runs where id=? and (manifest<>? or status='retired')",
          run,
          manifest,
        )
      )
        throw Error("Use a new generation name");
      const build = () => {
        if (!approve)
          for (const a of existing)
            t.define(a.namespace, a.slug, [a.original], undefined, false);
        else if (JSON.stringify(existing) !== JSON.stringify(catalog(target)))
          throw Error("Catalog changed during preview");
        for (const x of definitions)
          t.define(x.namespace, x.slug, x.aliases, undefined, false);
        t.reindex(run, manifest);
      };
      // Never publish half of a dictionary. Stable dictionaries can checkpoint each batch independently.
      if (approve && priorSize === effective.size) build();
      else target.transaction(build).immediate();
      const balance = rows(
        target,
        `select status,count(*) n from (select m.id,case when archived=1 then 'archived' when max(state='confirmed') then 'confirmed' when max(state='proposed') then 'proposed' else 'unassigned' end status from memories m left join topic_memberships x on x.memory=m.id and x.run=? group by m.id) group by status`,
        run,
      );
      const distribution = rows(
        target,
        "select slug,state,count(*) n from topic_memberships join topics on topic=id where run=? group by slug,state order by slug",
        run,
      );
      const audit = source
        .prepare(
          `select
 (select count(*) from events where type='outcome') outcomes,
 (select count(*) from events where type like 'scope_%') admin,
 (select count(*) from events where id in (select value from memories,json_each(source_event_ids_json))) linkedEvents,
 (select count(*) from evidence_chunks e join memories m on e.source_type='memory' and m.id=cast(e.source_id as integer)) memoryEvidence,
 (select count(*) from graph_edges where relation in ('distilled_into','has_evidence','indexes','follows')) traversableEdges,
 (select count(*) from memories,json_each(source_event_ids_json) j where not exists(select 1 from events where events.id=j.value)) brokenReferences`,
        )
        .get();
      return {
        manifest,
        dryRun: !approve,
        before,
        balance,
        distribution,
        run,
        audit,
      };
    } finally {
      target.close();
    }
  } finally {
    source.close();
  }
}
