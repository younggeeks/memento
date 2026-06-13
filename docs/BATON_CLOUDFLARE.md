# Baton on Cloudflare — Team-Plane Deployment Architecture

**Companion to:** [BATON_SPEC.md](./BATON_SPEC.md) (v0.1)
**Status:** Proposal — maps Baton's sync/team plane (spec §8) and hosted MCP
surface (spec §6.3) onto Cloudflare primitives.
**Date:** 2026-06-12

---

## 0. Why Cloudflare for this product

1. **Precedent in this exact category.** Honcho's production MCP server
   (`mcp.honcho.dev`) is a Cloudflare Worker. agentmemory and OpenMemory run
   local-only and punt on the team plane — a CF-hosted team plane is the
   differentiator they don't have.
2. **The workload shape matches.** Baton's cloud traffic is small, bursty,
   coordination-heavy writes (packets, leases, memory records) + occasional
   large blobs (ledgers, git bundles). That is Durable Objects + R2, almost
   verbatim.
3. **Zero egress on R2.** Git bundles and ledgers are the heavy objects, and
   they get *pulled* on every team handoff. S3-style egress pricing would make
   per-handoff cost scale with repo size; R2 makes it ~free.
4. **Latency belongs at the edge.** batond clients sync from wherever
   developers are; `baton_resume` sits on the critical path of "agent starts
   working." Edge reads (KV cache + DO point reads) keep resume snappy
   worldwide.
5. **One platform covers the whole plane.** MCP hosting, coordination,
   blobs, index, vector recall, async pipelines, auth — no second vendor.

**The local-first principle survives untouched** (spec §3.3): everything below
is the *team/org plane*. Solo Baton never needs a Cloudflare account.

---

## 1. Component → product mapping

| Baton component (spec ref) | Cloudflare product | Why this one |
|---|---|---|
| Hosted MCP server (§6.3) | **Workers + Agents SDK (`McpAgent`)** | Remote MCP over streamable HTTP/SSE with OAuth; the Honcho-proven shape |
| Task coordination: packet chains, currency, leases, forks (§8.1) | **Durable Objects** (one DO per task) | Strong consistency + single-writer semantics are exactly what packet-chain currency and leases need; alarms give lease TTL for free |
| Live status / presence (`baton status --watch`) | **DO WebSocket hibernation** | Push fork/lease/packet events to watching clients at ~zero idle cost |
| Sealed packets, ledgers, git bundles — “artifacts” (§5.2, §6.2) | **R2** | Immutable blobs, S3-compatible API for batond, zero egress |
| Catalog/index: tasks, packets, peers, ACLs, audit (§8.2) | **D1** | Relational queries (“all open tasks in workspace X”, audit trails); SQLite mirrors the local store so sync logic is symmetric |
| Semantic memory recall (§5.2 memory plane) | **Vectorize + Workers AI embeddings** | Managed ANN with namespaces per scope; bge embeddings generated in-platform |
| Packet compile assist / server-side redaction verify (§7.2, §9.2) | **Workers AI** | Small-model passes without leaving the platform; AI Gateway if teams bring their own model keys |
| Ingest + fan-out pipeline (capture events, webhooks, mirrors) | **Queues** | At-least-once async decoupling of ingest from indexing; DLQ for poison events |
| Team-handoff orchestration (compile→redact→seal→index→notify→ack) | **Workflows** | Durable multi-step with `waitForEvent` — a handoff that waits 48 h for the receiving side to ack is a textbook Workflow |
| Hot read cache: packet HEAD pointers, workspace discovery | **KV** | Eventually-consistent global read cache (cache only — never coordination; see §6) |
| Team auth: humans + batond service clients (§8.2) | **Cloudflare Access / Zero Trust + workers-oauth-provider** | OAuth for MCP clients; service tokens for headless batond |
| Direct peer handoff without a server (“pair mode”) | **Tunnel** | Expose a local batond to one teammate ephemerally — team handoff with zero hosted infra |
| Continuity Bench telemetry / usage metering | **Analytics Engine** | Write-heavy, query-light metrics without running a TSDB |
| Server-side git ops (bundle verify, snapshot diffing) — optional | **Containers / Sandbox SDK** | Needs a real `git` binary; only if server-side verification is added (Phase 3+) |

---

## 2. Architecture

```
            batond (Alice)        batond (Bob)         CI / headless
                 │ sync (HTTPS/WS)     │ MCP (streamable HTTP)  │
                 ▼                     ▼                        ▼
        ┌─────────────────────────────────────────────────────────────┐
        │                    WORKER (edge router)                      │
        │   auth: Access service tokens · workers-oauth-provider       │
        │   ├── /mcp        → McpAgent (Agents SDK)                    │
        │   ├── /sync/*     → Task DO router                           │
        │   └── /artifacts/*→ R2 presigned ops                         │
        └───────┬──────────────────┬───────────────────┬───────────────┘
                │                  │                   │
        ┌───────▼───────┐  ┌───────▼────────┐  ┌───────▼────────┐
        │  TASK DO       │  │      D1        │  │      KV        │
        │ (per task_*)   │  │  catalog/ACL/  │  │  HEAD ptr      │
        │ chain head ·   │  │  audit         │  │  cache ·       │
        │ leases (alarm) │  └────────────────┘  │  discovery     │
        │ fork detect ·  │                      └────────────────┘
        │ WS watchers    │
        └───┬────────┬───┘
            │        │ enqueue
   ┌────────▼──┐  ┌──▼──────────┐     ┌──────────────┐    ┌────────────┐
   │    R2     │  │   QUEUES    │────▶│  WORKFLOWS   │    │ VECTORIZE  │
   │ packets/  │  │ ingest ·    │     │ handoff ·    │    │ memory     │
   │ ledgers/  │  │ index ·     │     │ bench runs   │    │ recall     │
   │ bundles   │  │ webhooks    │     └──────┬───────┘    └─────▲──────┘
   └───────────┘  └─────────────┘            │ embeddings       │
                                       ┌─────▼──────┐           │
                                       │ WORKERS AI │───────────┘
                                       │ bge-base   │
                                       └────────────┘
```

### 2.1 The Task DO — the heart of the team plane

One Durable Object per task (`idFromName(taskId)`), holding the *small, hot,
strongly-consistent* state. Everything heavy lives in R2; the DO holds
pointers and arbitrates writes.

```ts
export class TaskDO extends DurableObject<Env> {
  // SQLite-backed DO storage: packet chain, lease, watchers
  // chain(seq, packetId, parentId, authorPeer, r2Key, sealedDigest, createdAt)

  async appendPacket(meta: PacketMeta): Promise<AppendResult> {
    // SINGLE-WRITER ARBITRATION — the reason this is a DO and not KV/D1:
    // two agents sealing against the same parent is detected here,
    // atomically, and surfaced as a fork instead of a silent overwrite.
    const head = this.sql`SELECT packet_id, seq FROM chain ORDER BY seq DESC LIMIT 1`[0];
    if (meta.parent !== head?.packet_id) {
      this.sql`INSERT INTO forks (packet_id, expected_parent, actual_parent)
               VALUES (${meta.id}, ${head?.packet_id}, ${meta.parent})`;
      this.broadcast({type: "fork.detected", packetId: meta.id});
      return {status: "fork", head: head?.packet_id};   // spec §8.1: humans resolve
    }
    this.sql`INSERT INTO chain VALUES (${head ? head.seq + 1 : 0}, ${meta.id}, ...)`;
    await this.env.INGEST_QUEUE.send({kind: "packet.sealed", taskId: this.name, meta});
    this.broadcast({type: "packet.appended", packetId: meta.id});
    return {status: "ok", seq: head ? head.seq + 1 : 0};
  }

  async acquireLease(peer: string, ttlMs: number): Promise<LeaseResult> {
    // Advisory lease (spec §8.1) — alarm() auto-releases on TTL, so a
    // crashed agent can never wedge a task.
    const lease = await this.ctx.storage.get<Lease>("lease");
    if (lease && lease.peer !== peer && lease.expiresAt > Date.now()) {
      return {status: "held", by: lease.peer, expiresAt: lease.expiresAt};
    }
    await this.ctx.storage.put("lease", {peer, expiresAt: Date.now() + ttlMs});
    await this.ctx.storage.setAlarm(Date.now() + ttlMs);
    this.broadcast({type: "lease.acquired", peer});
    return {status: "acquired"};
  }

  async alarm() {                       // lease TTL expiry
    await this.ctx.storage.delete("lease");
    this.broadcast({type: "lease.expired"});
  }

  // `baton status --watch`: hibernating WebSockets — watchers cost nothing idle
  async fetch(req: Request) { /* acceptWebSocket(server, [taskId]) */ }
  private broadcast(event: object) {
    for (const ws of this.ctx.getWebSockets()) ws.send(JSON.stringify(event));
  }
}
```

Scale check: a task sees a handful of packet appends per hour and a few
watchers — single-DO throughput (~1K req/s) is 4–5 orders of magnitude above
need. No sharding required by design; tasks are naturally partitioned.

### 2.2 R2 — artifacts plane

```
r2://baton-artifacts/
  packets/<wsId>/<taskId>/<packetId>.json        # sealed, immutable (spec §5.3)
  packets/<wsId>/<taskId>/<packetId>.md          # markdown twin
  ledgers/<wsId>/<sessionId>/<chunk>.jsonl.zst   # synced on demand (spec §5.2)
  bundles/<wsId>/<taskId>/<packetId>.bundle      # git bundle of refs/baton/* snapshot
```

- **Immutability by convention + enforcement:** packet keys are
  content-addressed (`packetId` is a ULID, `sealedDigest` checked by the Task
  DO before the catalog row lands). Overwrite attempts are rejected at the
  Worker.
- **Git bundles solve the "no shared remote" case.** Spec §8.1 prefers
  pushing `refs/baton/*` to the team's existing git remote. When there is no
  shared remote (or snapshots are too private for it), batond uploads
  `git bundle create` output to R2 and the receiver fetches from the bundle —
  zero egress makes this viable even for large repos.
- batond talks to R2 through Worker-issued **presigned URLs**, so blob bytes
  never transit the Worker (no CPU/IO billing on payloads, no body-size
  limits in the way).

### 2.3 D1 — catalog, ACL, audit

```sql
-- catalog
CREATE TABLE tasks(id TEXT PRIMARY KEY, ws_id TEXT, title TEXT, status TEXT,
                   head_packet TEXT, lease_peer TEXT, updated_at INTEGER);
CREATE TABLE packets(id TEXT PRIMARY KEY, task_id TEXT, seq INTEGER, author TEXT,
                     r2_key TEXT, digest TEXT, fidelity TEXT, created_at INTEGER);
CREATE TABLE memories(id TEXT PRIMARY KEY, scope TEXT, kind TEXT, subject TEXT,
                      content TEXT, provenance TEXT, supersedes TEXT, created_at INTEGER);
-- access + accountability (spec §8.2)
CREATE TABLE acl(scope TEXT, principal TEXT, role TEXT);       -- read|write|admin
CREATE TABLE audit(at INTEGER, principal TEXT, action TEXT, object TEXT);
```

- D1 answers the *query-shaped* questions (DOs answer the *coordination*
  ones): "open tasks in this workspace," "packets by author last week,"
  "who read packet X" — the read a packet = someone started continuing your
  work signal from spec §8.2 is one `SELECT` over `audit`.
- Writes flow **DO → Queue → D1** (the DO is the source of truth for chain
  state; D1 is a queryable projection). Idempotent consumers keyed on
  message id make the projection safe under at-least-once delivery.
- 10 GB per database → one D1 per org at Phase 3 scale; metadata rows are
  tiny. Revisit only if a single org exceeds ~millions of packets.

### 2.4 Vectorize + Workers AI — the memory plane

- **Index:** 768 dims (`@cf/baai/bge-base-en-v1.5`), cosine.
- **Namespaces = scopes** (spec §5.1): `ws_<id>`, `team_<id>`, `org_<id>` —
  recall queries pass the caller's resolved scopes as namespaces, so scope
  isolation is structural, not a WHERE clause. (50 K namespaces on paid —
  fine.)
- **Metadata indexes created at provision time, before any insert**
  (Vectorize does not retro-index): `kind`, `taskId`, `supersededBy`.
- **Write path:** memory record → D1 row (durable truth) → queue → Workers AI
  embedding → `upsert` (batched ≤500). Vector mutations are async (5–10 s to
  queryable) — acceptable because **recall-after-write within a session is
  served by batond's local store**; Vectorize only serves *cross-peer* recall,
  which is never sub-10-second-sensitive. This mirrors the spec's composite
  rule: external mirrors are additive, never load-bearing.
- **Recall:** `query(embedding, {namespace, topK: 20, returnMetadata: "all"})`,
  then hydrate full records from D1 by id (indexed metadata strings truncate
  at 64 bytes — store ids in metadata, content in D1, never the reverse).
- **Superseding chains** (spec §5.2): recall filters `supersededBy IS NULL`
  via metadata index; the chain itself lives in D1.

### 2.5 Queues + Workflows — pipelines

**Queues** (`ingest`, `index`, `webhooks`, each with a DLQ):
- decouple the hot DO path from projections (D1 rows, Vectorize upserts,
  webhook fan-out, mem0/Honcho mirror pushes — spec Phase 4);
- consumers are idempotent (processed-id check) and ack/retry **per message**,
  never batch-throw;
- 128 KB message cap → messages carry R2 keys + metadata, never blobs.

**Workflows** own the long-lived, multi-step choreography:

```ts
export class TeamHandoffWorkflow extends WorkflowEntrypoint<Env, HandoffParams> {
  async run(event, step) {
    const packet = await step.do("fetch sealed packet", () =>
      this.env.ARTIFACTS.get(event.params.r2Key).then(o => o.json()));

    await step.do("verify redaction server-side", async () => {
      // Defense in depth (spec §9.2): re-run detectors on the sealed packet;
      // a leak here quarantines the packet and alerts, rather than syncing it.
      const findings = await scanForSecrets(packet);
      if (findings.length) throw new QuarantineError(findings);
    });

    await step.do("notify receiving peer", () =>
      notifyPeer(this.env, event.params.toPeer, event.params.taskId));

    try {
      // The receiving batond acks when its agent passes baton_verify (§7.4)
      const ack = await step.waitForEvent<VerifyAck>("await continuity ack",
        {event: "handoff.ack", timeout: "48h"});
      await step.do("record fidelity", () =>
        recordBenchSample(this.env, event.params, ack));   // feeds Continuity Bench
    } catch {
      await step.do("expire handoff", () =>
        markHandoffExpired(this.env, event.params));        // lease reverts (DO alarm)
    }
  }
}
```

This is the spec's §7.5 sequence with durability: every step retries
independently, survives deploys, and the 48 h human-time ack window costs
nothing while parked.

### 2.6 KV — read cache only

KV is **eventually consistent (~60 s global propagation)**, so it is
deliberately confined to:
- packet HEAD pointer cache per task (`head:<taskId>` → packetId + R2 key),
  written behind the DO, read by `baton_resume` for the fast path — staleness
  is safe because resume always re-verifies digest against the DO/R2;
- workspace discovery (`ws:<gitRemoteHash>` → wsId, team);
- short-TTL public share links (`share:<token>` → packet key, if a team opts
  into link-sharing a packet, opencode-`/share`-style).

**Never** leases, never chain state, never ACL decisions — those are DO/D1.
This split (DO = coordinate, KV = cache, D1 = query, R2 = bulk) is the
load-bearing consistency decision of the whole design.

### 2.7 Hosted MCP server — Agents SDK

The spec's MCP surface (§6.3) is local-first via batond. The **hosted variant**
serves two cases: (a) cloud/web agents with no local daemon (Claude web,
Jules-style runners, CI), and (b) teams that want zero local install.

```ts
import {McpAgent} from "agents/mcp";
import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";

export class BatonMcp extends McpAgent<Env, State, Props> {
  server = new McpServer({name: "baton", version: "1.0.0"});

  async init() {
    // Same tool vocabulary as local batond (spec §6.3) — clients can't tell
    // the difference, which is the point.
    this.server.tool("baton_resume", ResumeArgs, async ({taskId}) => {
      const head = await this.env.KV.get(`head:${taskId}`, "json")
        ?? await taskDO(this.env, taskId).getHead();           // cache miss → DO
      const packet = await this.env.ARTIFACTS.get(head.r2Key);
      await audit(this.env, this.props.peer, "packet.read", head.packetId); // §8.2 signal
      return mcpJson(await packet.json());
    });
    this.server.tool("baton_handoff", …);
    this.server.tool("baton_lease", …);     // → TaskDO.acquireLease
    this.server.tool("baton_verify", …);
    this.server.tool("baton_recall", …);    // → Vectorize + D1 hydrate
    this.server.tool("baton_remember", …);  // → write policy → D1 → queue
  }
}
// Worker routes: /mcp (streamable HTTP) and /sse, wrapped in OAuth
```

Auth: `workers-oauth-provider` in front of the MCP routes (the standard
remote-MCP pattern — Claude Code, Codex, and Gemini CLI all speak OAuth'd
streamable HTTP as of 2026); **Access service tokens** for headless batond
sync. `Props` carries the authenticated peer identity into every tool call,
which is what makes the audit trail trustworthy.

### 2.8 Tunnel — serverless "pair handoff"

A mode worth shipping early because it demos brilliantly: `baton share --to bob`
opens a Cloudflare Tunnel exposing the local batond's MCP/sync endpoint with a
one-time token; Bob's batond pulls the packet chain directly. Team handoff
with **zero hosted infrastructure** — and a natural on-ramp to the full sync
plane ("this, but durable and always-on").

---

## 3. E2E encryption mode vs. server-side smarts

Spec §8.3's `e2e` mode creates a real trade-off on this architecture, and it
should be stated, not hidden:

| Capability | `plain` (self-host/trusted CF) | `e2e` |
|---|---|---|
| Vectorize semantic recall | ✓ server-side embeddings | Client-side embeddings only: batond embeds locally (or via its own model key) and uploads **vectors + opaque ids**; content stays ciphertext in R2/D1 |
| Server-side redaction verify (Workflow step) | ✓ | ✗ — runs client-side at seal only |
| Fork/lease/chain coordination | ✓ | ✓ (DO sees only ids/digests — envelope metadata was designed for this, spec §8.3) |
| Audit | ✓ | ✓ (who touched which id; not contents) |

So `e2e` keeps full *continuity* semantics and loses some *intelligence*
conveniences. That's the right default trade for security-sensitive teams,
and Vectorize accepting raw client-computed vectors makes the recall path
survivable even there.

---

## 4. wrangler sketch

```jsonc
{
  "name": "baton-sync",
  "main": "src/worker.ts",
  "compatibility_date": "2026-05-01",
  "durable_objects": {
    "bindings": [
      {"name": "TASK_DO",  "class_name": "TaskDO"},
      {"name": "BATON_MCP","class_name": "BatonMcp"}
    ]
  },
  "migrations": [{"tag": "v1", "new_sqlite_classes": ["TaskDO", "BatonMcp"]}],
  "r2_buckets":  [{"binding": "ARTIFACTS", "bucket_name": "baton-artifacts"}],
  "d1_databases":[{"binding": "DB", "database_name": "baton-catalog"}],
  "kv_namespaces":[{"binding": "KV", "id": "…"}],
  "vectorize":   [{"binding": "MEMORY_INDEX", "index_name": "baton-memories"}],
  "ai":          {"binding": "AI"},
  "queues": {
    "producers": [{"binding": "INGEST_QUEUE", "queue": "baton-ingest"}],
    "consumers": [{"queue": "baton-ingest", "max_batch_size": 50,
                   "dead_letter_queue": "baton-dlq"}]
  },
  "workflows": [{"binding": "HANDOFF_WF", "name": "team-handoff",
                 "class_name": "TeamHandoffWorkflow"}],
  "analytics_engine_datasets": [{"binding": "METRICS", "dataset": "baton_metrics"}]
}
```

Provisioning note (Vectorize gotcha): create the index **and its metadata
indexes** (`kind`, `taskId`, `supersededBy`) in setup scripts *before* first
insert — existing vectors are not retro-indexed.

---

## 5. Cost shape (order-of-magnitude, June 2026 pricing)

Team of 10 devs, ~40 handoffs/day, ~2 K memory writes/day, repos ≤ 500 MB:

| Item | Est. monthly |
|---|---|
| Workers paid plan (includes DO, KV, D1, Queues baseline) | $5 |
| DO requests/duration (coordination is tiny) | ≈ $1 |
| R2: ~30 GB stored, zero egress | ≈ $0.50 |
| Vectorize: ~60 K vectors, ~6 K queries | < $1 |
| Workers AI: bge embeddings + redaction-scan passes | ≈ $2 |
| Queues/Workflows/Analytics Engine | ≈ $1 |
| **Total** | **≈ $10/mo** — effectively free at pilot scale |

The free tier alone covers a solo user mirroring to the cloud plane. This
matters competitively: agentmemory charges $149/mo for its team tier; a
near-zero-COGS team plane lets Baton price on value, not infra.

---

## 6. Decisions & pitfalls (encoded into the design)

1. **DO for coordination, KV for cache — never swap.** KV's ~60 s eventual
   consistency would corrupt packet currency and leases; conversely a DO in
   the resume hot path everywhere would add latency KV can hide.
2. **Blobs never transit Workers.** Presigned R2 ops from batond; queue
   messages carry keys (128 KB cap makes this mandatory anyway).
3. **Queue consumers ack/retry per message** with idempotency keys —
   batch-throw retries the whole batch and duplicates projections.
4. **Vectorize is a projection, not truth.** D1/local JSONL is durable truth;
   the index can always be rebuilt (and must be, if embedding model changes —
   index dims are immutable, so a model swap = new index + backfill).
5. **Vector metadata holds ids, D1 holds content** (64-byte indexed-string
   truncation otherwise bites silently).
6. **Workflows for anything that waits on a human** (handoff acks); DO alarms
   for anything that expires (leases). Don't poll from batond.
7. **Non-goal:** running the packet *compiler* (spec §7.2) in the cloud by
   default — capture context is local (transcripts, git). Cloud compile
   exists only as a fallback for cloud-native agents using the hosted MCP.

---

## 7. Phasing (extends spec §11)

| Spec phase | Cloudflare addition |
|---|---|
| Phase 1 (flagship loop) | None — purely local. Optionally Tunnel pair-handoff demo |
| Phase 2 (coverage + memory) | None required; optional cloud mirror behind a flag |
| **Phase 3 (team plane)** | Everything in this doc: Worker + TaskDO + R2 + D1 + KV + Queues + Workflow + Access. E2E mode ships here |
| Phase 4 (ecosystem) | Hosted McpAgent GA for cloud agents; Vectorize recall GA; Analytics Engine powers a fidelity dashboard; webhook mirrors to Honcho/mem0 |

---

## 8. Open questions

1. **Jurisdiction pinning** — EU teams will want DO jurisdiction + R2
   location hints; expose as org-level setting from day one or Phase 4?
2. **Hosted multi-tenancy** — single Worker with org-scoped DOs is fine to
   start; Workers for Platforms if/when third parties build on the API.
3. **Bundle size guardrail** — at what repo size do we refuse R2 bundles and
   force the git-remote path? (Proposal: warn > 200 MB, refuse > 1 GB.)
4. **AI Gateway for BYO model keys** — teams may want compile/embedding calls
   routed through their own provider accounts; AI Gateway gives caching +
   keys without code changes. Phase 4 candidate.
