# Lead Qualifier — n8n

An inbound lead pipeline that scores leads with an LLM and routes them by intent, built to survive the things that actually break automations in production: duplicate webhook deliveries, malformed LLM output, and failures that disappear into an execution log nobody reads.

Import `workflows/lead-qualifier.json` into any n8n instance.

---

## Flow

```
POST /lead-intake
   │
   ▼
Validate Payload ──► invalid ──► 400 with field-level errors
   │
   ▼
Idempotency Guard ──► duplicate ──► 200 {duplicate: true}   (no re-scoring, no second CRM write)
   │
   ▼
Classify Lead (LLM, JSON mode, 20s timeout, neverError)
   │
   ▼
Parse Classification ──► malformed/HTTP error ──► score 50, degraded: true (lead kept, routed to human)
   │
   ▼
Route by Score ──► ≥70 hot (15 min SLA) │ ≥40 warm (24h nurture) │ <40 cold (archive)
   │
   ▼
Upsert to CRM (3 retries, 2s backoff)
   │
   ▼
202 {accepted, route, score, degraded}
```

`workflows/error-handler.json` attaches as the error workflow: any unhandled failure produces a dead-letter record with the execution URL, failed node, and enough context to replay the lead by hand.

---

## The four decisions that matter

Most published n8n lead workflows are Webhook → OpenAI → CRM. That works in a demo and fails in production for predictable reasons. These are the deviations and why they're there.

**1. Idempotency before any side effect.**
Webhook senders retry — on timeout, on 500, sometimes just because. Without a guard, one lead gets scored twice (double LLM spend) and written to the CRM twice (duplicate contact, duplicate sales notification). The guard keys on `email::source` with a 24-hour TTL and short-circuits before the LLM call.

*Limitation, stated plainly:* it uses `$getWorkflowStaticData`, which is per-instance and does not survive a restart or span queue-mode workers. Correct for single-instance deployments; swap for Redis `SETNX` with the same key and TTL when you scale out. The seam is one node.

**2. The LLM is treated as an untrusted network call.**
It runs with `neverError` and `fullResponse`, so a 429 or 500 becomes data instead of an exception. The parser then validates independently: HTTP status, presence of completion content, JSON parse, score is finite and in 0–100, intent is one of four known values. Anything unexpected falls back to `score: 50, degraded: true` — the lead is **kept and routed to a human**, never dropped.

The failure mode this prevents: an LLM returning ` ```json {...} ``` ` or a truncated object, `JSON.parse` throwing, the execution failing, and the lead vanishing with nobody aware. Silent lead loss is the most expensive bug in this category of automation and it is entirely preventable.

**3. `degraded` is propagated, not swallowed.**
It reaches the CRM record and the HTTP response. A fallback score that looks identical to a real score is worse than no score — sales works a queue of 50s believing the model produced them. Surfacing the flag lets you alert on degraded rate and re-score once the classifier recovers.

**4. Failures are captured, not just logged.**
The error handler builds a dead-letter record with `executionUrl`, `failedNode`, and a replay hint, then posts it with 5 retries. An execution that only fails in the n8n log is data loss with extra steps.

---

## Setup

1. Import both workflows.
2. Create two **Header Auth** credentials and attach them:
   - `Classify Lead` → `Authorization: Bearer <groq-key>`
   - `Upsert to CRM` → your CRM's auth header
3. Point `Upsert to CRM` at your CRM. The body is shaped for GoHighLevel's contact upsert; adjust the JSON for HubSpot, Pipedrive, or anything else.
4. In the main workflow's settings, set **Error Workflow** to *Lead Qualifier — Error Handler*.
5. Activate, then send a test lead:

```bash
curl -X POST https://<your-n8n>/webhook/lead-intake \
  -H 'Content-Type: application/json' \
  -d '{"email":"jane@acme.com","name":"Jane Doe","company":"Acme","source":"website","message":"Need pricing for 40 seats this quarter"}'
```

Send it twice — the second call returns `{"duplicate": true}` without spending an LLM call.

---

## Validation

```bash
node scripts/validate-workflows.mjs
```

Checks every workflow JSON for connections pointing at renamed or missing nodes, duplicate node names (which silently break `$('Node')` lookups), duplicate ids, malformed node shape, unreachable nodes, and committed API keys. Runs on every push via GitHub Actions.

The secret scan matters more than it sounds: exporting a workflow after pasting a key into a parameter is the single easiest way to leak a credential to a public repo.

---

## Scope

These are reference implementations written to demonstrate production patterns — not exports of client work, and no client data appears in them. Endpoints are real API shapes; the dead-letter URL is deliberately `example.invalid`.

**Verified against n8n 2.32.7:** both workflows import cleanly via `n8n import:workflow`, and every node's type and `typeVersion` was checked against the installed `n8n-nodes-base` node registry (`webhook` v2.1, `if` v2.2, `switch` v3.2, `set` v3.4, `code` v2, `httpRequest` v4.2, `respondToWebhook` v1, `errorTrigger` v1).

Import and schema validity are verified; **runtime behaviour against live APIs is not**. Attach your own credentials and test in your instance before relying on it.
