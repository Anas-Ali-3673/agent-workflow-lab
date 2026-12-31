# Agent Workflow Lab

A runnable, local-first demonstration of **reliable AI job orchestration**: idempotency, persistent state, bounded retries, worker recovery and transactional credit accounting.

Built as a portfolio companion to the [AdShort.ai engineering case study](https://github.com/Anas-Ali-3673/adshort-ai-engineering-case-study). This is a new educational implementation, not client source code.

## Try it locally

Requires **Node.js 24+**. There are no npm dependencies, API keys or external services.

```sh
npm test
npm start
```

Open **http://127.0.0.1:3000**. Pick a demo workspace, enter a campaign prompt, choose a provider scenario and queue a run. The dashboard shows each run's events and credit balances.

| Scenario | Expected behavior |
| --- | --- |
| Successful response | Output validated; 10 reserved credits settled |
| Transient error | Retry after backoff, then successful settlement |
| Permanent failure | Terminal failure; reservation released |
| Duplicate request | Existing operation returned; no additional debit |
| Same key, different input | HTTP 409 conflict |
| Switch workspace | Independent demo balances and history |

Select a run to view its audit trail and generated mock JSON.

## Design

```mermaid
flowchart LR
    UI[Browser dashboard] --> API[HTTP API]
    API --> S[(SQLite: jobs, accounts, events)]
    W[Periodic worker] --> S
    W --> P[Deterministic mock provider]
    P --> V[Output validation]
    V --> W
    S --> UI
```

### State transitions

```mermaid
stateDiagram-v2
    [*] --> queued: reserve
    queued --> running: claim + lease
    running --> retry_wait: retryable failure / expired lease
    retry_wait --> running: due
    running --> succeeded: settle
    running --> failed: release
```

- **Durable state:** SQLite persists jobs, events and demo accounts across restarts.
- **Atomic accounting:** submission reserves credits in the same transaction as row creation. Terminal settlement or release shares a transaction with the state transition.
- **Idempotency:** unique tenant+key constraint; different input with the same key is rejected.
- **Fencing:** each claim has a unique token; a stale or expired worker cannot finalize a newer attempt.
- **Retries:** exponential backoff, maximum three attempts, separate permanent and transient failures.
- **Validation:** successful provider responses must have the expected structured shape before settlement.
- **Tenant data boundaries:** all user-facing job and event lookups are scoped by workspace. Two named simulated tenants illustrate isolation.

For each demo account, available + reserved + spent = 100. A retry keeps the existing reservation; terminal failure returns it. The tests exercise this invariant.

## Implementation layout

```
src/
  store.ts       SQLite schema, transactions, lifecycle and ledger
  worker.ts      Provider interface, mock adapter, validation
  server.ts      Local HTTP API and periodic worker
public/          Responsive dashboard
test/            Lifecycle, accounting, persistence, isolation and HTTP tests
.github/workflows/ci.yml   GitHub Actions test workflow
```

The code runs TypeScript using Node's native type stripping. The test suite uses the built-in test runner and in-memory SQLite; one test checks durable restart behavior using a temporary database.

## API examples

```sh
curl -s http://127.0.0.1:3000/api/jobs \
  -H 'x-demo-tenant: studio-a' \
  -H 'idempotency-key: campaign-001' \
  -H 'content-type: application/json' \
  -d '{"prompt":"Draft a travel mug campaign","scenario":"transient"}'

curl -s http://127.0.0.1:3000/api/dashboard \
  -H 'x-demo-tenant: studio-a'
```

GET /api/jobs/:id/events returns the selected tenant's event history. GET /health returns a basic process health response.

## Boundaries and next steps

This lab is intentionally **not a production SaaS framework**. The workspace selector uses a mock tenant header, not authentication; the server binds to loopback. Credits are fictional. The deterministic mock provider does not make real AI calls or perform external side effects. A production deployment would need actual authentication and authorization, encrypted secrets, rate limiting, a distributed worker strategy and a durable outbox/provider-level idempotency for external operations. Fencing protects local settlement, not exactly-once execution at an external provider. SQLite is appropriate for this demonstration; higher write concurrency may require another datastore.

## Verification

Run `npm test` to execute the automated suite. The CI workflow is configured to run the same command on pushes and pull requests; no external credentials are needed.

[Anas Ali's GitHub](https://github.com/Anas-Ali-3673) · [Portfolio](https://anasali.dev)
