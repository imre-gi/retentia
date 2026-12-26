import { Topics, hash } from "./topics.js";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import type {
  V2ContextMode,
  V2ContextOptions,
  V2ContextPack,
  V2DashboardActivity,
  V2DashboardAgent,
  V2DashboardData,
  V2DashboardQuality,
  V2DashboardTask,
  V2DashboardTrends,
  V2Event,
  V2EventInput,
  V2EvidenceChunk,
  V2EvidenceInput,
  V2EvidenceSearchOptions,
  V2EvidenceSearchResult,
  V2ImportedEventResult,
  V2GraphEdge,
  V2GraphEdgeInput,
  V2HealthCheck,
  V2HealthReport,
  V2HealthStatus,
  V2Memory,
  V2MemoryInput,
  V2MemoryStaleOptions,
  V2MemoryUpdateInput,
  V2RetrievalMode,
  V2SearchOptions,
  V2SearchResult,
} from "./v2-types.js";

interface EventRow {
  id: number;
  created_at: string;
  type: string;
  source: string;
  actor: string | null;
  role: string | null;
  task_id: string | null;
  parent_task_id: string | null;
  project: string | null;
  summary: string | null;
  tags_json: string;
  artifacts_json: string;
  payload_json: string | null;
}

interface MemoryRow {
  id: number;
  created_at: string;
  updated_at: string;
  kind: V2Memory["kind"];
  project: string;
  title: string;
  body: string;
  tags_json: string;
  source_event_ids_json: string;
  confidence: number;
  pinned: number;
  archived: number;
}

interface SearchRow extends MemoryRow {
  score: number | null;
}

interface EvidenceRow {
  id: number;
  created_at: string;
  source_type: string;
  source_id: string;
  project: string;
  uri: string | null;
  offset_start: number | null;
  offset_end: number | null;
  content: string;
  content_hash: string;
  redacted: number;
  metadata_json: string | null;
}

interface EvidenceSearchRow extends EvidenceRow {
  score: number | null;
}

interface EdgeRow {
  id: number;
  created_at: string;
  from_type: string;
  from_id: string;
  to_type: string;
  to_id: string;
  relation: string;
  weight: number;
  metadata_json: string | null;
}

interface EventImportRow {
  external_key: string;
  event_id: number;
  source: string;
  imported_at: string;
}

interface DashboardMemoryStatsRow {
  activeMemoryTotal: number;
  averageConfidence: number | null;
  highConfidence: number | null;
  lowConfidence: number | null;
  pinnedTotal: number | null;
  staleMemories: number | null;
  lastMemoryUpdatedAt: string | null;
}

interface DashboardEvidenceStatsRow {
  evidenceChunks: number;
  lastEvidenceCreatedAt: string | null;
}

interface DashboardCountRow {
  key: string;
  count: number;
}

interface ExecutionTrendTask {
  lastSeenAt: string;
  status: string;
}

const DEFAULT_PROJECT = "global";
const DEFAULT_CONTEXT_CHARS = 1600;
const DAY_MS = 24 * 60 * 60 * 1000;

export class V2MemoryEngine {
  readonly topics: Topics;
  private readonly db: Database.Database;
  private readonly dbFile: string;

  constructor(dbFile: string) {
    mkdirSync(dirname(dbFile), { recursive: true });
    this.dbFile = dbFile;
    this.db = new Database(dbFile);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.initialize();
    this.topics = new Topics(this.db);
    if(this.topics.health().pending) this.topics.drain();
  }

  close(): void {
    this.db.close();
  }

  addEvent(input: V2EventInput & {topicIds?: string[]; outcomeKey?: string}): V2Event {
    if (!input.topicIds?.length && !input.outcomeKey) return this.insertEvent(input);
    if (input.type !== "outcome" || !input.summary?.trim()) throw Error("Expected an outcome with summary");
    return this.db.transaction(() => {
      const digest = hash(JSON.stringify(input));
      if (input.outcomeKey) {
        const previous = this.db.prepare("select * from topic_receipts where key=?").get(input.outcomeKey) as {event:number;digest:string}|undefined;
        if(previous){
          if(previous.digest!==digest) throw Error("Conflicting outcome");
          return this.getEvent(previous.event);
        }
      }
      const event=this.insertEvent(input);
      for(const id of new Set(input.topicIds)) {
        this.topics.require(id);
        if (!this.db.prepare("select id from topics where id=? and (namespace='*' or namespace=?)").get(id,event.project)) throw Error("Invalid scope");
        this.db.prepare("insert into topic_events values(?,?)").run(id,event.id);
      }
      if(input.outcomeKey) this.db.prepare("insert into topic_receipts values(?,?,?)").run(input.outcomeKey,event.id,digest);
      return event;
    }).immediate();
  }

  private insertEvent(input: V2EventInput): V2Event {
    const createdAt = input.createdAt || new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO events (
          created_at, type, source, actor, role, task_id, parent_task_id,
          project, summary, tags_json, artifacts_json, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        createdAt,
        cleanRequired(input.type, "event"),
        cleanRequired(input.source, "manual"),
        cleanOptional(input.actor),
        cleanOptional(input.role),
        cleanOptional(input.taskId),
        cleanOptional(input.parentTaskId),
        cleanOptional(input.project),
        cleanOptional(input.summary),
        toJson(cleanList(input.tags)),
        toJson(cleanList(input.artifacts)),
        input.payload === undefined ? null : toJson(input.payload),
      );

    return this.getEvent(Number(info.lastInsertRowid));
  }

  addImportedEvent(
    externalKey: string,
    input: V2EventInput,
  ): V2ImportedEventResult {
    const cleanExternalKey = cleanRequired(externalKey, "external import");
    const existing = this.db
      .prepare("SELECT * FROM event_imports WHERE external_key = ?")
      .get(cleanExternalKey) as EventImportRow | undefined;

    if (existing) {
      this.updateEvent(existing.event_id, input);
      return {
        event: this.getEvent(existing.event_id),
        imported: false,
        externalKey: cleanExternalKey,
      };
    }

    const event = this.addEvent(input);
    this.db
      .prepare(
        `INSERT INTO event_imports (external_key, event_id, source, imported_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(
        cleanExternalKey,
        event.id,
        cleanRequired(input.source, "manual"),
        new Date().toISOString(),
      );

    return { event, imported: true, externalKey: cleanExternalKey };
  }

  private updateEvent(eventId: number, input: V2EventInput): void {
    const current = this.getEvent(eventId);
    const payload =
      input.payload === undefined ? current.payload : input.payload;

    this.db
      .prepare(
        `UPDATE events
         SET created_at = ?, type = ?, source = ?, actor = ?, role = ?,
             task_id = ?, parent_task_id = ?, project = ?, summary = ?,
             tags_json = ?, artifacts_json = ?, payload_json = ?
         WHERE id = ?`,
      )
      .run(
        input.createdAt || current.createdAt,
        cleanRequired(input.type, current.type || "event"),
        cleanRequired(input.source, current.source || "manual"),
        input.actor === undefined
          ? cleanOptional(current.actor)
          : cleanOptional(input.actor),
        input.role === undefined
          ? cleanOptional(current.role)
          : cleanOptional(input.role),
        input.taskId === undefined
          ? cleanOptional(current.taskId)
          : cleanOptional(input.taskId),
        input.parentTaskId === undefined
          ? cleanOptional(current.parentTaskId)
          : cleanOptional(input.parentTaskId),
        input.project === undefined
          ? cleanOptional(current.project)
          : cleanOptional(input.project),
        input.summary === undefined
          ? cleanOptional(current.summary)
          : cleanOptional(input.summary),
        toJson(input.tags === undefined ? current.tags : cleanList(input.tags)),
        toJson(
          input.artifacts === undefined
            ? current.artifacts
            : cleanList(input.artifacts),
        ),
        payload === undefined ? null : toJson(payload),
        eventId,
      );
  }

  hasImportedEvent(externalKey: string): boolean {
    const cleanExternalKey = cleanOptional(externalKey);
    if (!cleanExternalKey) {
      return false;
    }
    const row = this.db
      .prepare("SELECT 1 FROM event_imports WHERE external_key = ? LIMIT 1")
      .get(cleanExternalKey);
    return Boolean(row);
  }

  addMemory(input: V2MemoryInput & {topicIds?: string[]}): V2Memory {
    return this.db.transaction(() => {
      const m = this.insertMemory(input);
      for(const id of input.topicIds ?? []) this.topics.assign(id,m.id);
      return m;
    })();
  }

  private insertMemory(input: V2MemoryInput): V2Memory {
    const now = input.createdAt || new Date().toISOString();
    const info = this.db
      .prepare(
        `INSERT INTO memories (
          created_at, updated_at, kind, project, title, body, tags_json,
          source_event_ids_json, confidence, pinned
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        now,
        now,
        input.kind,
        cleanOptional(input.project) || DEFAULT_PROJECT,
        cleanRequired(input.title, "Untitled memory"),
        cleanRequired(input.body, ""),
        toJson(cleanList(input.tags)),
        toJson(cleanNumberList(input.sourceEventIds)),
        clamp(input.confidence ?? 0.7, 0, 1),
        input.pinned ? 1 : 0,
      );

    return this.getMemory(Number(info.lastInsertRowid));
  }

  getMemoryById(id: number, includeArchived = true): V2Memory {
    const memory = this.getMemory(id);
    if (!includeArchived && memory.archived) {
      throw new Error(`Memory ${id} is archived.`);
    }
    return memory;
  }

  updateMemory(id: number, input: V2MemoryUpdateInput): V2Memory {
    const current = this.getMemory(id);
    const next = {
      kind: input.kind ?? current.kind,
      project: cleanOptional(input.project) || current.project,
      title: cleanOptional(input.title) || current.title,
      body: cleanOptional(input.body) || current.body,
      tags: input.tags === undefined ? current.tags : cleanList(input.tags),
      sourceEventIds:
        input.sourceEventIds === undefined
          ? current.sourceEventIds
          : cleanNumberList(input.sourceEventIds),
      confidence: clamp(input.confidence ?? current.confidence, 0, 1),
      pinned: input.pinned ?? current.pinned,
      archived: input.archived ?? current.archived,
    };

    this.db
      .prepare(
        `UPDATE memories
         SET updated_at = ?, kind = ?, project = ?, title = ?, body = ?,
             tags_json = ?, source_event_ids_json = ?, confidence = ?,
             pinned = ?, archived = ?
         WHERE id = ?`,
      )
      .run(
        new Date().toISOString(),
        next.kind,
        next.project,
        next.title,
        next.body,
        toJson(next.tags),
        toJson(next.sourceEventIds),
        next.confidence,
        next.pinned ? 1 : 0,
        next.archived ? 1 : 0,
        id,
      );

    return this.getMemory(id);
  }

  setMemoryPinned(id: number, pinned: boolean): V2Memory {
    return this.updateMemory(id, { pinned });
  }

  archiveMemory(id: number, archived = true): V2Memory {
    return this.updateMemory(id, { archived });
  }

  deleteMemory(id: number): { deleted: true; id: number } {
    this.getMemory(id);
    this.db
      .prepare(
        "DELETE FROM graph_edges WHERE (from_type = 'memory' AND from_id = ?) OR (to_type = 'memory' AND to_id = ?)",
      )
      .run(String(id), String(id));
    this.db
      .prepare(
        "DELETE FROM evidence_chunks WHERE source_type = 'memory' AND source_id = ?",
      )
      .run(String(id));
    this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    return { deleted: true, id };
  }

  mergeMemories(primaryId: number, duplicateIds: number[]): V2Memory {
    return this.db.transaction(() => this.mergeAtomic(primaryId, duplicateIds)).immediate();
  }

  private mergeAtomic(primaryId:number, duplicateIds:number[]):V2Memory {
    const primary = this.getMemory(primaryId);
    const uniqueDuplicateIds = [
      ...new Set(duplicateIds.filter((id) => id > 0 && id !== primaryId)),
    ];
    if (uniqueDuplicateIds.length === 0) {
      return primary;
    }

    const duplicates = uniqueDuplicateIds.map((id) => this.getMemory(id));
    const mergedBody = [
      primary.body,
      ...duplicates.map(
        (memory) =>
          `Merged memory #${memory.id}: ${memory.title}\n${memory.body}`,
      ),
    ].join("\n\n");
    const mergedTags = [
      ...new Set([
        ...primary.tags,
        ...duplicates.flatMap((memory) => memory.tags),
      ]),
    ];
    const mergedSourceEventIds = [
      ...new Set([
        ...primary.sourceEventIds,
        ...duplicates.flatMap((memory) => memory.sourceEventIds),
      ]),
    ];
    const merged = this.updateMemory(primaryId, {
      body: mergedBody,
      tags: mergedTags,
      sourceEventIds: mergedSourceEventIds,
      confidence: Math.max(
        primary.confidence,
        ...duplicates.map((memory) => memory.confidence),
      ),
      pinned: primary.pinned || duplicates.some((memory) => memory.pinned),
      archived: false,
    });

    for (const duplicateId of uniqueDuplicateIds) {
      this.db.prepare("INSERT OR IGNORE INTO topic_memberships SELECT topic,?,run,state,reason,confidence,fingerprint FROM topic_memberships WHERE memory=? AND run='manual'").run(primaryId,duplicateId);
      this.db
        .prepare(
          "UPDATE graph_edges SET from_id = ? WHERE from_type = 'memory' AND from_id = ?",
        )
        .run(String(primaryId), String(duplicateId));
      this.db
        .prepare(
          "UPDATE graph_edges SET to_id = ? WHERE to_type = 'memory' AND to_id = ?",
        )
        .run(String(primaryId), String(duplicateId));
      this.db
        .prepare(
          "UPDATE evidence_chunks SET source_id = ? WHERE source_type = 'memory' AND source_id = ?",
        )
        .run(String(primaryId), String(duplicateId));
      this.db.prepare("DELETE FROM memories WHERE id = ?").run(duplicateId);
    }

    this.addEdge({
      fromType: "memory",
      fromId: String(primaryId),
      toType: "memory",
      toId: String(primaryId),
      relation: "merged_duplicates",
      metadata: { duplicateIds: uniqueDuplicateIds },
    });
    return merged;
  }

  listStaleMemories(options: V2MemoryStaleOptions = {}): V2Memory[] {
    const olderThanDays = clampInteger(options.olderThanDays ?? 90, 1, 3650);
    const limit = clampInteger(options.limit ?? 20, 1, 250);
    const cutoff = new Date(Date.now() - olderThanDays * DAY_MS).toISOString();
    const params: Array<string | number> = [cutoff];
    const filters = ["archived = 0", "updated_at < ?"];
    if (options.project?.trim()) {
      filters.push("project = ?");
      params.push(options.project.trim());
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE ${filters.join(" AND ")}
         ORDER BY updated_at ASC, confidence ASC, id ASC
         LIMIT ?`,
      )
      .all(...params, limit) as MemoryRow[];
    return rows.map(mapMemory);
  }

  addEvidence(input: V2EvidenceInput): V2EvidenceChunk {
    const createdAt = input.createdAt || new Date().toISOString();
    const redaction = input.redact === false
      ? { content: cleanRequired(input.content, ""), redacted: false }
      : redactSensitiveText(cleanRequired(input.content, ""));
    const contentHash = createHash("sha256")
      .update(redaction.content)
      .digest("hex");
    const sourceType = cleanRequired(input.sourceType, "source");
    const sourceId = cleanRequired(input.sourceId, "unknown");
    const info = this.db
      .prepare(
        `INSERT INTO evidence_chunks (
          created_at, source_type, source_id, project, uri, offset_start,
          offset_end, content, content_hash, redacted, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        createdAt,
        sourceType,
        sourceId,
        cleanOptional(input.project) || DEFAULT_PROJECT,
        cleanOptional(input.uri),
        normalizeOffset(input.offsetStart),
        normalizeOffset(input.offsetEnd),
        redaction.content,
        contentHash,
        redaction.redacted ? 1 : 0,
        input.metadata === undefined ? null : toJson(input.metadata),
      );

    const evidence = this.getEvidence(Number(info.lastInsertRowid));
    this.addEdge({
      fromType: sourceType,
      fromId: sourceId,
      toType: "evidence",
      toId: String(evidence.id),
      relation: "has_evidence",
      weight: 1,
      metadata: {
        uri: evidence.uri,
        contentHash: evidence.contentHash,
        redacted: evidence.redacted,
      },
      createdAt,
    });
    return evidence;
  }

  addEdge(input: V2GraphEdgeInput): V2GraphEdge {
    const info = this.db
      .prepare(
        `INSERT INTO graph_edges (
          created_at, from_type, from_id, to_type, to_id, relation, weight, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.createdAt || new Date().toISOString(),
        cleanRequired(input.fromType, "node"),
        cleanRequired(input.fromId, "unknown"),
        cleanRequired(input.toType, "node"),
        cleanRequired(input.toId, "unknown"),
        cleanRequired(input.relation, "related_to"),
        clamp(input.weight ?? 1, 0, 1),
        input.metadata === undefined ? null : toJson(input.metadata),
      );

    const row = this.db
      .prepare("SELECT * FROM graph_edges WHERE id = ?")
      .get(Number(info.lastInsertRowid)) as EdgeRow;
    return mapEdge(row);
  }

  search(options: V2SearchOptions = {}): V2SearchResult[] {
    const limit = clampInteger(options.limit ?? 10, 1, 50);
    const retrieval = options.retrieval || "hybrid";
    const candidateLimit =
      retrieval === "hybrid" ? clampInteger(limit * 6, limit, 200) : limit;
    const tags = cleanList(options.tags);
    const params: Array<string | number> = [];
    const filters: string[] = [];

    if (options.project?.trim()) {
      filters.push("m.project = ?");
      params.push(options.project.trim());
    }

    if (options.kind) {
      filters.push("m.kind = ?");
      params.push(options.kind);
    }

    if (!options.includeArchived) {
      filters.push("m.archived = 0");
    }

    for (const tag of tags) {
      filters.push("m.tags_json LIKE ?");
      params.push(`%\"${escapeLike(tag)}\"%`);
    }

    const matchQuery = buildFtsQuery(options.query);
    const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
    const rows = matchQuery
      ? (this.db
          .prepare(
            `SELECT m.*, bm25(memory_fts) AS score
             FROM memory_fts
             JOIN memories m ON m.id = memory_fts.rowid
             ${where ? `${where} AND` : "WHERE"} memory_fts MATCH ?
             ORDER BY m.pinned DESC, score ASC, m.confidence DESC, m.updated_at DESC
             LIMIT ?`,
          )
          .all(...params, matchQuery, candidateLimit) as SearchRow[])
      : (this.db
          .prepare(
            `SELECT m.*, NULL AS score
             FROM memories m
             ${where}
             ORDER BY m.pinned DESC, m.confidence DESC, m.updated_at DESC
             LIMIT ?`,
          )
          .all(...params, candidateLimit) as SearchRow[]);

    const results = rows.map((row) => mapSearchResult(row, options.query));
    if (retrieval === "fts") {
      return maybeExplainFtsResults(results, options.explain).slice(0, limit);
    }
    return rankHybridSearchResults(results, this.db, limit, options.explain);
  }

  searchEvidence(
    options: V2EvidenceSearchOptions = {},
  ): V2EvidenceSearchResult[] {
    const limit = clampInteger(options.limit ?? 10, 1, 50);
    const params: Array<string | number> = [];
    const filters: string[] = [];

    if (options.project?.trim()) {
      filters.push("e.project = ?");
      params.push(options.project.trim());
    }
    if (options.sourceType?.trim()) {
      filters.push("e.source_type = ?");
      params.push(options.sourceType.trim());
    }
    if (options.sourceId?.trim()) {
      filters.push("e.source_id = ?");
      params.push(options.sourceId.trim());
    }

    const matchQuery = buildFtsQuery(options.query);
    const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
    const rows = matchQuery
      ? (this.db
          .prepare(
            `SELECT e.*, bm25(evidence_fts) AS score
             FROM evidence_fts
             JOIN evidence_chunks e ON e.id = evidence_fts.rowid
             ${where ? `${where} AND` : "WHERE"} evidence_fts MATCH ?
             ORDER BY score ASC, e.created_at DESC
             LIMIT ?`,
          )
          .all(...params, matchQuery, limit) as EvidenceSearchRow[])
      : (this.db
          .prepare(
            `SELECT e.*, NULL AS score
             FROM evidence_chunks e
             ${where}
             ORDER BY e.created_at DESC, e.id DESC
             LIMIT ?`,
          )
          .all(...params, limit) as EvidenceSearchRow[]);

    return rows.map((row) => mapEvidenceSearchResult(row, options.query));
  }

  listEvidenceForSource(
    sourceType: string,
    sourceId: string,
    limit = 20,
  ): V2EvidenceChunk[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM evidence_chunks
         WHERE source_type = ? AND source_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(
        cleanRequired(sourceType, "source"),
        cleanRequired(sourceId, "unknown"),
        clampInteger(limit, 1, 100),
      ) as EvidenceRow[];
    return rows.map(mapEvidence);
  }

  buildContext(options: V2ContextOptions = {}): V2ContextPack {
    const mode = options.mode || "brief";
    const maxChars = clampInteger(
      options.maxChars ?? DEFAULT_CONTEXT_CHARS,
      120,
      24000,
    );
    const results = this.search({
      ...options,
      limit: options.limit ?? defaultLimitForMode(mode),
    });
    const lines = renderContextLines(mode, results);
    const { text, truncated } = fitLines(lines, maxChars);

    return {
      mode,
      maxChars,
      usedChars: text.length,
      truncated,
      memoryIds: results.map((result) => result.id),
      text,
    };
  }

  listEdgesForNode(
    nodeType: string,
    nodeId: string,
    limit = 50,
  ): V2GraphEdge[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM graph_edges
         WHERE (from_type = ? AND from_id = ?) OR (to_type = ? AND to_id = ?)
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(
        nodeType,
        nodeId,
        nodeType,
        nodeId,
        clampInteger(limit, 1, 250),
      ) as EdgeRow[];
    return rows.map(mapEdge);
  }

  listEvents(limit = 100): V2Event[] {
    const rows = this.db
      .prepare("SELECT * FROM events ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(clampInteger(limit, 1, 1000)) as EventRow[];
    return rows.map(mapEvent);
  }

  listMemories(limit = 100, includeArchived = false): V2Memory[] {
    const where = includeArchived ? "" : "WHERE archived = 0";
    const rows = this.db
      .prepare(
        `SELECT * FROM memories ${where} ORDER BY pinned DESC, updated_at DESC, id DESC LIMIT ?`,
      )
      .all(clampInteger(limit, 1, 1000)) as MemoryRow[];
    return rows.map(mapMemory);
  }

  listEdges(limit = 200): V2GraphEdge[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM graph_edges ORDER BY created_at DESC, id DESC LIMIT ?",
      )
      .all(clampInteger(limit, 1, 2000)) as EdgeRow[];
    return rows.map(mapEdge);
  }

  buildDashboard(limit = 80): V2DashboardData {
    const recentEvents = this.listEvents(limit);
    const trendEvents = this.listEvents(Math.max(limit, 500));
    const memories = this.listMemories(limit, true);
    const edges = this.listEdges(limit * 2);
    const tasks = buildTasks(recentEvents);
    const trends = buildExecutionTrends(trendEvents);
    const agents = buildAgents(recentEvents, tasks);
    const activities = buildActivities(recentEvents);
    const quality = this.buildDashboardQuality(
      memories.filter((memory) => !memory.archived).length,
    );
    const projects = new Set([
      ...recentEvents.map((event) => event.project).filter(Boolean),
      ...memories.map((memory) => memory.project).filter(Boolean),
    ]);

    return {
      generatedAt: new Date().toISOString(),
      dataFile: this.dbFile,
      totals: {
        events: countRows(this.db, "events"),
        memories: countRows(this.db, "memories"),
        graphEdges: countRows(this.db, "graph_edges"),
        evidenceChunks: countRows(this.db, "evidence_chunks"),
        agents: agents.length,
        tasks: tasks.length,
        projects: projects.size,
      },
      agents,
      tasks,
      trends,
      quality,
      activities,
      memories,
      edges,
      recentEvents,
      contextPreview: this.buildContext({
        mode: "brief",
        maxChars: 900,
        limit: 6,
      }),
    };
  }

  private buildDashboardQuality(sampleSize: number): V2DashboardQuality {
    const staleCutoff = new Date(Date.now() - 90 * DAY_MS).toISOString();
    const memoryTotal = countRows(this.db, "memories");
    const memoryStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS activeMemoryTotal,
           AVG(confidence) AS averageConfidence,
           SUM(CASE WHEN confidence >= 0.9 THEN 1 ELSE 0 END) AS highConfidence,
           SUM(CASE WHEN confidence < 0.9 THEN 1 ELSE 0 END) AS lowConfidence,
           SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END) AS pinnedTotal,
           SUM(CASE WHEN updated_at < ? THEN 1 ELSE 0 END) AS staleMemories,
           MAX(updated_at) AS lastMemoryUpdatedAt
         FROM memories
         WHERE archived = 0`,
      )
      .get(staleCutoff) as DashboardMemoryStatsRow;
    const evidenceStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS evidenceChunks,
           MAX(created_at) AS lastEvidenceCreatedAt
         FROM evidence_chunks`,
      )
      .get() as DashboardEvidenceStatsRow;
    const kindCounts = this.db
      .prepare(
        `SELECT kind AS key, COUNT(*) AS count
         FROM memories
         WHERE archived = 0
         GROUP BY kind
         ORDER BY count DESC, kind ASC`,
      )
      .all() as DashboardCountRow[];

    const activeMemoryTotal = Number(memoryStats.activeMemoryTotal || 0);
    const evidenceChunks = Number(evidenceStats.evidenceChunks || 0);
    const evidenceCoverage =
      activeMemoryTotal > 0 && evidenceChunks > 0
        ? evidenceChunks / activeMemoryTotal
        : null;

    return {
      memoryTotal,
      activeMemoryTotal,
      sampleSize,
      averageConfidence: Number(memoryStats.averageConfidence || 0),
      highConfidence: Number(memoryStats.highConfidence || 0),
      lowConfidence: Number(memoryStats.lowConfidence || 0),
      pinnedTotal: Number(memoryStats.pinnedTotal || 0),
      evidenceChunks,
      evidenceCoverage,
      staleMemories: Number(memoryStats.staleMemories || 0),
      lastMemoryUpdatedAt: memoryStats.lastMemoryUpdatedAt || undefined,
      lastEvidenceCreatedAt: evidenceStats.lastEvidenceCreatedAt || undefined,
      kindCounts: kindCounts.map((row) => ({
        key: row.key,
        count: Number(row.count || 0),
      })),
    };
  }

  buildHealthReport(): V2HealthReport {
    const checks: V2HealthCheck[] = [];
    const pushCheck = (
      name: string,
      status: V2HealthStatus,
      summary: string,
      details?: unknown,
      recommendation?: string,
    ) => {
      checks.push({ name, status, summary, details, recommendation });
    };

    const dataDir = dirname(this.dbFile);
    try {
      accessSync(dataDir, constants.R_OK | constants.W_OK);
      pushCheck("data_directory", "pass", "Data directory is readable and writable.", {
        path: dataDir,
      });
    } catch (error) {
      pushCheck(
        "data_directory",
        "fail",
        "Data directory is not readable and writable.",
        { path: dataDir, error: error instanceof Error ? error.message : String(error) },
        "Fix filesystem permissions or pass --data-file to a writable location.",
      );
    }

    pushCheck(
      "data_file",
      existsSync(this.dbFile) ? "pass" : "warn",
      existsSync(this.dbFile)
        ? "SQLite data file exists."
        : "SQLite data file has not been created on disk yet.",
      { path: this.dbFile },
      existsSync(this.dbFile) ? undefined : "Run retentia init or any command that opens the store.",
    );

    const requiredTables = [
      "events",
      "event_imports",
      "memories",
      "memory_fts",
      "graph_edges",
      "evidence_chunks",
      "evidence_fts",
    ];
    const missingTables = requiredTables.filter((table) => !this.tableExists(table));
    pushCheck(
      "schema",
      missingTables.length === 0 ? "pass" : "fail",
      missingTables.length === 0
        ? "Required Retentia tables are present."
        : "Required Retentia tables are missing.",
      { requiredTables, missingTables },
      missingTables.length === 0 ? undefined : "Run retentia init against this data file.",
    );

    try {
      const result = this.db.transaction(() => {
        // SQLite's FTS5 integrity callback can retain stale segment metadata
        // after another connection merges segments. MATCH refreshes each
        // FTS handle; keep it and quick_check in the same read snapshot.
        for (const table of ["memory_fts", "evidence_fts"]) {
          this.db
            .prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ? LIMIT 1`)
            .get('"retentia-doctor-smoke-no-match"');
        }
        const rows = this.db.prepare("PRAGMA quick_check").all() as Array<{
          quick_check: string;
        }>;
        return rows.map((row) => row.quick_check).join("\n");
      }).deferred();
      pushCheck(
        "sqlite_integrity",
        result === "ok" ? "pass" : "fail",
        result === "ok" ? "SQLite quick_check passed." : "SQLite quick_check reported a problem.",
        { result },
        result === "ok" ? undefined : "Back up the database and inspect it with sqlite3 PRAGMA integrity_check.",
      );
    } catch (error) {
      pushCheck(
        "sqlite_integrity",
        "fail",
        "SQLite quick_check could not run.",
        { error: error instanceof Error ? error.message : String(error) },
      );
    }

    try {
      const memoryCount = countRows(this.db, "memories");
      const ftsSchema = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_fts' LIMIT 1")
        .get() as { sql?: string } | undefined;
      const smokeResults = this.search({
        query: "retentia-doctor-smoke-no-match",
        limit: 1,
      });
      pushCheck(
        "memory_fts",
        "pass",
        "Memory FTS schema exists and a MATCH smoke query completed.",
        {
          memoryCount,
          smokeResultCount: smokeResults.length,
          schema: ftsSchema?.sql,
        },
      );
    } catch (error) {
      pushCheck(
        "memory_fts",
        "fail",
        "Memory FTS index could not be inspected.",
        { error: error instanceof Error ? error.message : String(error) },
      );
    }

    try {
      this.db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS retentia_doctor_write_check (id INTEGER PRIMARY KEY);
        DELETE FROM retentia_doctor_write_check;
        INSERT INTO retentia_doctor_write_check (id) VALUES (1);
        DROP TABLE retentia_doctor_write_check;
      `);
      pushCheck("write_check", "pass", "Temporary SQLite write check passed.");
    } catch (error) {
      pushCheck(
        "write_check",
        "fail",
        "Temporary SQLite write check failed.",
        { error: error instanceof Error ? error.message : String(error) },
        "Check database permissions and whether another process holds an incompatible lock.",
      );
    }

    const totals = {
      events: safeCountRows(this.db, "events"),
      memories: safeCountRows(this.db, "memories"),
      graphEdges: safeCountRows(this.db, "graph_edges"),
      imports: safeCountRows(this.db, "event_imports"),
      evidenceChunks: safeCountRows(this.db, "evidence_chunks"),
    };
    pushCheck("counts", "pass", "Core table counts collected.", totals);

    const status = summarizeHealthStatus(checks);
    return {
      ok: status !== "fail",
      status,
      generatedAt: new Date().toISOString(),
      dataFile: this.dbFile,
      checks,
      totals,
    };
  }

  private initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        type TEXT NOT NULL,
        source TEXT NOT NULL,
        actor TEXT,
        role TEXT,
        task_id TEXT,
        parent_task_id TEXT,
        project TEXT,
        summary TEXT,
        tags_json TEXT NOT NULL,
        artifacts_json TEXT NOT NULL,
        payload_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, parent_task_id);
      CREATE INDEX IF NOT EXISTS idx_events_actor ON events(actor, role);
      CREATE INDEX IF NOT EXISTS idx_events_project_time ON events(project, created_at);

      CREATE TABLE IF NOT EXISTS event_imports (
        external_key TEXT PRIMARY KEY,
        event_id INTEGER NOT NULL,
        source TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        FOREIGN KEY(event_id) REFERENCES events(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_event_imports_event ON event_imports(event_id);

      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        kind TEXT NOT NULL,
        project TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        source_event_ids_json TEXT NOT NULL,
        confidence REAL NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_memories_project_kind ON memories(project, kind);
      CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        title,
        body,
        tags,
        content='memories',
        content_rowid='id'
      );

      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memory_fts(rowid, title, body, tags)
        VALUES (new.id, new.title, new.body, new.tags_json);
      END;

      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, body, tags)
        VALUES ('delete', old.id, old.title, old.body, old.tags_json);
      END;

      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, body, tags)
        VALUES ('delete', old.id, old.title, old.body, old.tags_json);
        INSERT INTO memory_fts(rowid, title, body, tags)
        VALUES (new.id, new.title, new.body, new.tags_json);
      END;

      CREATE TABLE IF NOT EXISTS evidence_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        project TEXT NOT NULL,
        uri TEXT,
        offset_start INTEGER,
        offset_end INTEGER,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        redacted INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_evidence_source ON evidence_chunks(source_type, source_id);
      CREATE INDEX IF NOT EXISTS idx_evidence_project_time ON evidence_chunks(project, created_at);
      CREATE INDEX IF NOT EXISTS idx_evidence_hash ON evidence_chunks(content_hash);

      CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(
        content,
        uri,
        metadata_json,
        content='evidence_chunks',
        content_rowid='id'
      );

      CREATE TRIGGER IF NOT EXISTS evidence_chunks_ai AFTER INSERT ON evidence_chunks BEGIN
        INSERT INTO evidence_fts(rowid, content, uri, metadata_json)
        VALUES (new.id, new.content, new.uri, new.metadata_json);
      END;

      CREATE TRIGGER IF NOT EXISTS evidence_chunks_ad AFTER DELETE ON evidence_chunks BEGIN
        INSERT INTO evidence_fts(evidence_fts, rowid, content, uri, metadata_json)
        VALUES ('delete', old.id, old.content, old.uri, old.metadata_json);
      END;

      CREATE TABLE IF NOT EXISTS graph_edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        from_type TEXT NOT NULL,
        from_id TEXT NOT NULL,
        to_type TEXT NOT NULL,
        to_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        weight REAL NOT NULL,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_graph_from ON graph_edges(from_type, from_id);
      CREATE INDEX IF NOT EXISTS idx_graph_to ON graph_edges(to_type, to_id);
      CREATE INDEX IF NOT EXISTS idx_graph_relation ON graph_edges(relation);
    `);
    this.ensureColumn(
      "memories",
      "archived",
      "archived INTEGER NOT NULL DEFAULT 0",
    );
  }

  private getEvent(id: number): V2Event {
    const row = this.db
      .prepare("SELECT * FROM events WHERE id = ?")
      .get(id) as EventRow;
    return mapEvent(row);
  }

  private getMemory(id: number): V2Memory {
    const row = this.db
      .prepare("SELECT * FROM memories WHERE id = ?")
      .get(id) as MemoryRow;
    return mapMemory(row);
  }

  private getEvidence(id: number): V2EvidenceChunk {
    const row = this.db
      .prepare("SELECT * FROM evidence_chunks WHERE id = ?")
      .get(id) as EvidenceRow;
    return mapEvidence(row);
  }

  private tableExists(name: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ('table', 'virtual table') LIMIT 1",
      )
      .get(name);
    return Boolean(row);
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    if (rows.some((row) => row.name === column)) {
      return;
    }
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}

function mapEvent(row: EventRow): V2Event {
  return {
    id: row.id,
    createdAt: row.created_at,
    type: row.type,
    source: row.source,
    actor: row.actor || "",
    role: row.role || "",
    taskId: row.task_id || "",
    parentTaskId: row.parent_task_id || "",
    project: row.project || "",
    summary: row.summary || "",
    tags: parseStringArray(row.tags_json),
    artifacts: parseStringArray(row.artifacts_json),
    payload: row.payload_json ? JSON.parse(row.payload_json) : undefined,
  };
}

function buildAgents(
  events: V2Event[],
  tasks: V2DashboardTask[],
): V2DashboardAgent[] {
  const agents = new Map<string, V2DashboardAgent>();
  for (const event of events) {
    const id = event.actor || event.source || "unknown";
    const current = agents.get(id) || {
      id,
      source: event.source,
      role: event.role || "primary",
      status: "idle",
      activeTasks: 0,
      completedTasks: 0,
      failedTasks: 0,
      lastSeenAt: event.createdAt,
    };

    if (event.createdAt > current.lastSeenAt) {
      current.lastSeenAt = event.createdAt;
    }
    agents.set(id, current);
  }

  for (const task of tasks) {
    const id = task.actor || task.source || "unknown";
    const current = agents.get(id) || {
      id,
      source: task.source,
      role: task.role || "primary",
      status: "idle",
      activeTasks: 0,
      completedTasks: 0,
      failedTasks: 0,
      lastSeenAt: task.lastSeenAt,
    };

    if (task.status === "completed") {
      current.completedTasks += 1;
    } else if (task.status === "failed") {
      current.failedTasks += 1;
    } else {
      current.activeTasks += 1;
    }
    if (task.lastSeenAt > current.lastSeenAt) {
      current.lastSeenAt = task.lastSeenAt;
    }
    current.status =
      current.activeTasks > 0
        ? "active"
        : current.failedTasks > 0
          ? "failed"
          : current.completedTasks > 0
            ? "completed"
            : "idle";
    agents.set(id, current);
  }

  return [...agents.values()].sort((left, right) =>
    right.lastSeenAt.localeCompare(left.lastSeenAt),
  );
}

function buildTasks(events: V2Event[]): V2DashboardTask[] {
  const tasks = new Map<string, V2DashboardTask>();
  const orderedEvents = [...events].sort((left, right) => {
    const byTime = left.createdAt.localeCompare(right.createdAt);
    return byTime !== 0 ? byTime : left.id - right.id;
  });

  for (const event of orderedEvents) {
    if (!event.taskId) {
      continue;
    }
    const taskTitle = extractPayloadText(event.payload, [
      "taskTitle",
      "title",
      "objective",
      "goal",
    ]);
    const description = extractPayloadText(event.payload, [
      "taskDescription",
      "description",
      "request",
      "instruction",
      "objective",
      "goal",
    ]);
    const reasoning = extractReasoning(event.payload);
    const current = tasks.get(event.taskId) || {
      id: event.taskId,
      title: taskTitle || event.summary || event.taskId,
      description: description || event.summary || "",
      reasoning: reasoning || "",
      source: event.source,
      actor: event.actor || event.source,
      role: event.role || "primary",
      status: "active",
      project: event.project || "global",
      parentTaskId: event.parentTaskId,
      latestEventType: event.type,
      eventCount: 0,
      lastSeenAt: event.createdAt,
    };
    if (taskTitle || (event.summary && event.type === "task_started")) {
      current.title = taskTitle || event.summary;
    }
    if (description) {
      current.description = description;
    } else if (!current.description && event.summary) {
      current.description = event.summary;
    }
    if (reasoning) {
      current.reasoning = reasoning;
    }
    if (event.parentTaskId) {
      current.parentTaskId = event.parentTaskId;
    }
    current.latestEventType = event.type;
    current.eventCount += 1;
    current.lastSeenAt =
      event.createdAt > current.lastSeenAt
        ? event.createdAt
        : current.lastSeenAt;
    const lifecycleStatus = getTaskLifecycleStatus(event.type);
    if (lifecycleStatus) {
      current.status = lifecycleStatus;
    }
    tasks.set(event.taskId, current);
  }
  return [...tasks.values()].sort((left, right) =>
    right.lastSeenAt.localeCompare(left.lastSeenAt),
  );
}

function buildExecutionTrends(events: V2Event[]): V2DashboardTrends {
  const tasks = buildExecutionTrendTasks(events);
  return {
    daily: buildTrendBuckets(tasks, "daily", 14),
    weekly: buildTrendBuckets(tasks, "weekly", 8),
  };
}

function getTaskLifecycleStatus(
  eventType: string,
): "active" | "completed" | "failed" | undefined {
  const normalized = eventType.trim().toLowerCase().replace(/[-.\s]+/g, "_");
  const match =
    /^(task|agent|subagent)_(start|started|running|complete|completed|done|fail|failed|error)$/.exec(
      normalized,
    );
  if (!match) {
    return undefined;
  }

  const phase = match[2];
  if (phase === "start" || phase === "started" || phase === "running") {
    return "active";
  }
  if (phase === "complete" || phase === "completed" || phase === "done") {
    return "completed";
  }
  return "failed";
}

function buildExecutionTrendTasks(events: V2Event[]): ExecutionTrendTask[] {
  const tasks = new Map<string, ExecutionTrendTask>();
  const orderedEvents = [...events].sort((left, right) => {
    const byTime = left.createdAt.localeCompare(right.createdAt);
    return byTime !== 0 ? byTime : left.id - right.id;
  });

  for (const event of orderedEvents) {
    const lifecycleStatus = getTaskLifecycleStatus(event.type);
    if (!event.taskId || !lifecycleStatus) {
      continue;
    }

    const current = tasks.get(event.taskId) || {
      lastSeenAt: event.createdAt,
      status: "active",
    };
    current.lastSeenAt =
      event.createdAt > current.lastSeenAt
        ? event.createdAt
        : current.lastSeenAt;
    current.status = lifecycleStatus;
    tasks.set(event.taskId, current);
  }

  return [...tasks.values()];
}

function buildTrendBuckets(
  tasks: ExecutionTrendTask[],
  grain: "daily" | "weekly",
  bucketCount: number,
): V2DashboardTrends["daily"] {
  const anchorMs = resolveTrendAnchorMs(tasks);
  const anchorStart =
    grain === "daily"
      ? startOfUtcDay(anchorMs)
      : startOfUtcWeek(anchorMs);
  const stepMs = grain === "daily" ? DAY_MS : DAY_MS * 7;
  const buckets = new Map<
    number,
    { key: string; count: number; completed: number; failed: number }
  >();

  for (let index = bucketCount - 1; index >= 0; index -= 1) {
    const startMs = anchorStart - index * stepMs;
    buckets.set(startMs, {
      key:
        grain === "daily"
          ? formatUtcDateKey(startMs)
          : formatUtcWeekKey(startMs),
      count: 0,
      completed: 0,
      failed: 0,
    });
  }

  for (const task of tasks) {
    const timestampMs = Date.parse(task.lastSeenAt);
    if (!Number.isFinite(timestampMs)) {
      continue;
    }
    const bucketStart =
      grain === "daily"
        ? startOfUtcDay(timestampMs)
        : startOfUtcWeek(timestampMs);
    const bucket = buckets.get(bucketStart);
    if (!bucket) {
      continue;
    }
    bucket.count += 1;
    if (task.status === "completed") {
      bucket.completed += 1;
    } else if (task.status === "failed") {
      bucket.failed += 1;
    }
  }

  let previousCount = 0;
  return [...buckets.values()].map((bucket) => {
    const delta = bucket.count - previousCount;
    previousCount = bucket.count;
    return { ...bucket, delta };
  });
}

function resolveTrendAnchorMs(tasks: ExecutionTrendTask[]): number {
  const latest = tasks
    .map((task) => Date.parse(task.lastSeenAt))
    .filter((timestamp) => Number.isFinite(timestamp))
    .sort((left, right) => right - left)[0];
  return latest ?? Date.now();
}

function startOfUtcDay(timestampMs: number): number {
  const date = new Date(timestampMs);
  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  );
}

function startOfUtcWeek(timestampMs: number): number {
  const dayStart = startOfUtcDay(timestampMs);
  const day = new Date(dayStart).getUTCDay();
  const mondayOffset = (day + 6) % 7;
  return dayStart - mondayOffset * DAY_MS;
}

function formatUtcDateKey(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function formatUtcWeekKey(timestampMs: number): string {
  const thursday = new Date(startOfUtcWeek(timestampMs) + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const firstThursday = Date.UTC(year, 0, 4);
  const firstWeekStart = startOfUtcWeek(firstThursday);
  const week = Math.floor((startOfUtcWeek(timestampMs) - firstWeekStart) / (7 * DAY_MS)) + 1;
  return `${year}-W${String(week).padStart(2, "0")}`;
}

function buildActivities(events: V2Event[]): V2DashboardActivity[] {
  return events.map((event) => ({
    id: event.id,
    createdAt: event.createdAt,
    type: event.type,
    source: event.source,
    actor: event.actor || event.source,
    role: event.role || "primary",
    taskId: event.taskId,
    parentTaskId: event.parentTaskId,
    project: event.project || "global",
    summary:
      event.summary ||
      extractPayloadText(event.payload, ["message", "content", "title"]),
    reasoning: extractReasoning(event.payload),
    artifacts: event.artifacts,
    tags: event.tags,
    payloadPreview: buildPayloadPreview(event.payload),
  }));
}

function extractReasoning(payload: unknown): string {
  const value = extractPayloadText(payload, [
    "reasoningSummary",
    "reasoning_summary",
    "rationale",
    "decisionReason",
    "decision_reason",
    "plan",
    "nextStep",
    "next_step",
    "traceSummary",
    "trace_summary",
    "visibleReasoning",
    "visible_reasoning",
  ]);
  return clipText(value, 900);
}

function extractPayloadText(payload: unknown, keys: string[]): string {
  if (!payload || typeof payload !== "object") {
    return "";
  }
  const record = payload as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
    if (Array.isArray(value)) {
      const text = value
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter(Boolean)
        .join("\n");
      if (text) {
        return text;
      }
    }
  }
  return "";
}

function buildPayloadPreview(payload: unknown): string {
  if (payload === undefined) {
    return "";
  }
  return clipText(JSON.stringify(payload, null, 2), 1200);
}

function clipText(value: string, maxLength: number): string {
  const clean = value.trim();
  if (clean.length <= maxLength) {
    return clean;
  }
  return `${clean.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function countRows(db: Database.Database, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
    count: number;
  };
  return Number(row.count || 0);
}

function safeCountRows(db: Database.Database, table: string): number {
  try {
    return countRows(db, table);
  } catch {
    return 0;
  }
}

function summarizeHealthStatus(checks: V2HealthCheck[]): V2HealthStatus {
  if (checks.some((check) => check.status === "fail")) {
    return "fail";
  }
  if (checks.some((check) => check.status === "warn")) {
    return "warn";
  }
  return "pass";
}

function mapMemory(row: MemoryRow): V2Memory {
  return {
    id: row.id,
    kind: row.kind,
    project: row.project,
    title: row.title,
    body: row.body,
    tags: parseStringArray(row.tags_json),
    sourceEventIds: parseNumberArray(row.source_event_ids_json),
    confidence: row.confidence,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapEvidence(row: EvidenceRow): V2EvidenceChunk {
  return {
    id: row.id,
    createdAt: row.created_at,
    sourceType: row.source_type,
    sourceId: row.source_id,
    project: row.project,
    uri: row.uri || "",
    offsetStart: row.offset_start ?? 0,
    offsetEnd: row.offset_end ?? 0,
    content: row.content,
    contentHash: row.content_hash,
    redacted: row.redacted === 1,
    metadata: row.metadata_json ? JSON.parse(row.metadata_json) : undefined,
  };
}

function mapEvidenceSearchResult(
  row: EvidenceSearchRow,
  query?: string,
): V2EvidenceSearchResult {
  const evidence = mapEvidence(row);
  return {
    ...evidence,
    snippet: buildSnippet(row.content, query),
    score:
      row.score === null
        ? 0
        : Math.max(0, 100 - Math.abs(row.score)),
  };
}

function mapSearchResult(row: SearchRow, query?: string): V2SearchResult {
  const tags = parseStringArray(row.tags_json);
  return {
    id: row.id,
    kind: row.kind,
    project: row.project,
    title: row.title,
    snippet: buildSnippet(row.body, query),
    tags,
    confidence: row.confidence,
    pinned: row.pinned === 1,
    score:
      row.score === null
        ? row.confidence
        : Math.max(0, 100 - Math.abs(row.score)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function maybeExplainFtsResults(
  results: V2SearchResult[],
  explain?: boolean,
): V2SearchResult[] {
  if (!explain) {
    return results;
  }
  return results.map((result) => ({
    ...result,
    explanation: {
      retrieval: "fts",
      lexicalScore: roundScore(normalizeLexicalScore(result.score)),
      confidenceBoost: 0,
      pinnedBoost: 0,
      recencyBoost: 0,
      graphBoost: 0,
      evidenceBoost: 0,
      totalScore: roundScore(normalizeLexicalScore(result.score)),
      signals: ["lexical FTS ranking only"],
    },
  }));
}

function rankHybridSearchResults(
  results: V2SearchResult[],
  db: Database.Database,
  limit: number,
  explain?: boolean,
): V2SearchResult[] {
  const ranked = results.map((result) => {
    const lexicalScore = normalizeLexicalScore(result.score);
    const confidenceBoost = result.confidence * 10;
    const pinnedBoost = result.pinned ? 15 : 0;
    const recencyBoost = calculateRecencyBoost(result.updatedAt || result.createdAt);
    const graphBoost = Math.min(10, countGraphLinks(db, "memory", String(result.id)) * 2);
    const evidenceBoost = Math.min(12, countEvidenceLinks(db, String(result.id)) * 3);
    const totalScore =
      lexicalScore +
      confidenceBoost +
      pinnedBoost +
      recencyBoost +
      graphBoost +
      evidenceBoost;
    const signals = [
      `lexical=${roundScore(lexicalScore)}`,
      `confidence=${roundScore(confidenceBoost)}`,
    ];
    if (pinnedBoost > 0) {
      signals.push("pinned");
    }
    if (recencyBoost > 0) {
      signals.push(`recent=${roundScore(recencyBoost)}`);
    }
    if (graphBoost > 0) {
      signals.push(`graph=${roundScore(graphBoost)}`);
    }
    if (evidenceBoost > 0) {
      signals.push(`evidence=${roundScore(evidenceBoost)}`);
    }

    return {
      ...result,
      score: roundScore(totalScore),
      explanation: explain
        ? {
            retrieval: "hybrid" as V2RetrievalMode,
            lexicalScore: roundScore(lexicalScore),
            confidenceBoost: roundScore(confidenceBoost),
            pinnedBoost: roundScore(pinnedBoost),
            recencyBoost: roundScore(recencyBoost),
            graphBoost: roundScore(graphBoost),
            evidenceBoost: roundScore(evidenceBoost),
            totalScore: roundScore(totalScore),
            signals,
          }
        : undefined,
    };
  });

  return ranked
    .sort((left, right) => {
      const byScore = right.score - left.score;
      if (byScore !== 0) {
        return byScore;
      }
      return right.updatedAt.localeCompare(left.updatedAt);
    })
    .slice(0, limit);
}

function normalizeLexicalScore(score: number): number {
  if (!Number.isFinite(score)) {
    return 0;
  }
  return score <= 1 ? score * 25 : score;
}

function calculateRecencyBoost(timestamp: string): number {
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  const ageDays = Math.max(0, (Date.now() - parsed) / DAY_MS);
  return Math.max(0, 12 - ageDays / 7);
}

function countGraphLinks(
  db: Database.Database,
  nodeType: string,
  nodeId: string,
): number {
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM graph_edges
         WHERE (from_type = ? AND from_id = ?) OR (to_type = ? AND to_id = ?)`,
      )
      .get(nodeType, nodeId, nodeType, nodeId) as { count: number };
    return Number(row.count || 0);
  } catch {
    return 0;
  }
}

function countEvidenceLinks(db: Database.Database, memoryId: string): number {
  try {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS count FROM evidence_chunks WHERE source_type = 'memory' AND source_id = ?",
      )
      .get(memoryId) as { count: number };
    return Number(row.count || 0);
  } catch {
    return 0;
  }
}

function roundScore(value: number): number {
  return Math.round(value * 100) / 100;
}

function mapEdge(row: EdgeRow): V2GraphEdge {
  return {
    id: row.id,
    createdAt: row.created_at,
    fromType: row.from_type,
    fromId: row.from_id,
    toType: row.to_type,
    toId: row.to_id,
    relation: row.relation,
    weight: row.weight,
    metadata: row.metadata_json ? JSON.parse(row.metadata_json) : undefined,
  };
}

function renderContextLines(
  mode: V2ContextMode,
  results: V2SearchResult[],
): string[] {
  if (results.length === 0) {
    return [
      "<retentia-v2-context>",
      "No matching memory.",
      "</retentia-v2-context>",
    ];
  }

  if (mode === "ids") {
    return [
      '<retentia-v2-context mode="ids">',
      ...results.map(
        (result) =>
          `#${result.id} ${result.kind} ${result.project} ${result.title}`,
      ),
      "</retentia-v2-context>",
    ];
  }

  const lines = [`<retentia-v2-context mode=\"${mode}\">`];
  for (const result of results) {
    if (mode === "brief") {
      lines.push(
        `- #${result.id} [${result.kind}] ${result.title}: ${result.snippet}`,
      );
      continue;
    }

    lines.push(`## #${result.id} ${result.title}`);
    lines.push(
      `kind=${result.kind} project=${result.project} confidence=${result.confidence}`,
    );
    if (result.tags.length > 0) {
      lines.push(`tags=${result.tags.join(",")}`);
    }
    lines.push(result.snippet);

    if (mode === "full-evidence") {
      lines.push(`source-memory-id=${result.id}`);
    }
  }

  lines.push("</retentia-v2-context>");
  return lines;
}

function fitLines(
  lines: string[],
  maxChars: number,
): { text: string; truncated: boolean } {
  const kept: string[] = [];
  let used = 0;
  let truncated = false;

  for (const line of lines) {
    const next = kept.length === 0 ? line.length : line.length + 1;
    if (used + next > maxChars) {
      truncated = true;
      break;
    }
    kept.push(line);
    used += next;
  }

  if (truncated && kept.length > 0) {
    const marker = "[truncated]";
    if (used + marker.length + 1 <= maxChars) {
      kept.push(marker);
    }
  }

  return { text: kept.join("\n"), truncated };
}

function defaultLimitForMode(mode: V2ContextMode): number {
  if (mode === "ids") {
    return 20;
  }
  if (mode === "full-evidence") {
    return 5;
  }
  return 8;
}

function buildSnippet(body: string, query?: string): string {
  const tokens = tokenize(query);
  const normalized = body.replace(/\s+/g, " ").trim();
  if (tokens.length === 0) {
    return clip(normalized, 180);
  }

  const lower = normalized.toLowerCase();
  const firstIndex = tokens
    .map((token) => lower.indexOf(token))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)[0];

  if (firstIndex === undefined) {
    return clip(normalized, 180);
  }

  const start = Math.max(0, firstIndex - 50);
  const prefix = start > 0 ? "..." : "";
  return `${prefix}${clip(normalized.slice(start), 180)}`;
}

function buildFtsQuery(query?: string): string | undefined {
  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return undefined;
  }
  return tokens.map((token) => `${token}*`).join(" OR ");
}

function tokenize(value?: string): string[] {
  return [
    ...new Set(
      (value || "")
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, " ")
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 2),
    ),
  ];
}

function cleanRequired(value: string | undefined, fallback: string): string {
  const cleaned = value?.trim();
  return cleaned || fallback;
}

function normalizeOffset(value: number | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.floor(value));
}

function redactSensitiveText(value: string): { content: string; redacted: boolean } {
  const replacements: Array<[RegExp, string]> = [
    [/(Authorization:\s*Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED_TOKEN]"],
    [
      /\b(api[_-]?key|token|secret|password)\b\s*[:=]\s*["']?[^"'\s,;]+/gi,
      "$1=[REDACTED_SECRET]",
    ],
    [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_OPENAI_KEY]"],
    [/\b[A-Za-z0-9_=-]{32,}\.[A-Za-z0-9_=-]{10,}\.[A-Za-z0-9_=-]{10,}\b/g, "[REDACTED_JWT]"],
    [/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED_CREDENTIALS]@"],
  ];
  let content = value;
  for (const [pattern, replacement] of replacements) {
    content = content.replace(pattern, replacement);
  }
  return { content, redacted: content !== value };
}

function cleanOptional(value?: string): string | null {
  const cleaned = value?.trim();
  return cleaned || null;
}

function cleanList(values?: string[]): string[] {
  return [
    ...new Set((values || []).map((value) => value.trim()).filter(Boolean)),
  ];
}

function cleanNumberList(values?: number[]): number[] {
  return [
    ...new Set(
      (values || []).filter((value) => Number.isInteger(value) && value > 0),
    ),
  ];
}

function parseStringArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseNumberArray(json: string): number[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is number => Number.isInteger(item))
      : [];
  } catch {
    return [];
  }
}

function toJson(value: unknown): string {
  return JSON.stringify(value);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (part) => `\\${part}`);
}

function clip(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.floor(clamp(Number.isFinite(value) ? value : min, min, max));
}
