import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export type State = 'queued' | 'running' | 'retry_wait' | 'succeeded' | 'failed';
export type Scenario = 'success' | 'transient' | 'permanent';
export type Job = {
  id: string; tenant: string; idem: string; prompt: string; scenario: Scenario;
  state: State; cost: number; attempts: number; max_attempts: number;
  due_at: number; lease_until: number | null; claim: string | null;
  output: string | null; error: string | null; created_at: number;
};
export class DomainError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}
const schema = `
  CREATE TABLE IF NOT EXISTS accounts (
    tenant TEXT PRIMARY KEY, available INTEGER NOT NULL CHECK(available >= 0),
    reserved INTEGER NOT NULL DEFAULT 0 CHECK(reserved >= 0), spent INTEGER NOT NULL DEFAULT 0 CHECK(spent >= 0)
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, tenant TEXT NOT NULL REFERENCES accounts(tenant),
    idem TEXT NOT NULL, prompt TEXT NOT NULL, scenario TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','running','retry_wait','succeeded','failed')),
    cost INTEGER NOT NULL CHECK(cost > 0), attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL, due_at INTEGER NOT NULL,
    lease_until INTEGER, claim TEXT, output TEXT, error TEXT, created_at INTEGER NOT NULL,
    UNIQUE(tenant, idem)
  );
  CREATE INDEX IF NOT EXISTS jobs_due ON jobs(state, due_at);
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
    kind TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT NOT NULL
  );
`;
export class Store {
  db: DatabaseSync;
  now: () => number;
  constructor(path = ':memory:', now = Date.now) {
    this.db = new DatabaseSync(path);
    this.now = now;
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(schema);
  }
  close() { this.db.close(); }
  tx<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = action(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  ensureAccount(tenant: string) {
    this.db.prepare('INSERT OR IGNORE INTO accounts (tenant, available) VALUES (?, 100)').run(tenant);
  }
  account(tenant: string) {
    this.ensureAccount(tenant);
    return this.db.prepare('SELECT available, reserved, spent FROM accounts WHERE tenant=?').get(tenant);
  }
  event(id: string, kind: string, detail: string) {
    this.db.prepare('INSERT INTO events(job_id, kind, at, detail) VALUES (?, ?, ?, ?)').run(id, kind, this.now(), detail);
  }
  get(tenant: string, id: string): Job | undefined {
    return this.db.prepare('SELECT * FROM jobs WHERE tenant=? AND id=?').get(tenant, id) as Job | undefined;
  }
  list(tenant: string): Job[] {
    return this.db.prepare('SELECT * FROM jobs WHERE tenant=? ORDER BY created_at DESC, rowid DESC LIMIT 100').all(tenant) as Job[];
  }
  events(tenant: string, id: string) {
    if (!this.get(tenant,id)) throw new DomainError('Job not found', 404);
    return this.db.prepare('SELECT kind, at, detail FROM events WHERE job_id=? ORDER BY seq').all(id);
  }
  submit(tenant: string, idem: string, prompt: string, scenario: Scenario) {
    if (!/^[a-zA-Z0-9-]{1,60}$/.test(tenant)) throw new DomainError('Invalid tenant');
    if (typeof idem !== 'string' || !idem.trim() || idem.length > 120) throw new DomainError('Idempotency key is required (max 120 characters)');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 500) throw new DomainError('Prompt must be 1–500 characters');
    if (!['success', 'transient', 'permanent'].includes(scenario)) throw new DomainError('Invalid scenario');
    prompt = prompt.trim();
    return this.tx(() => {
      this.ensureAccount(tenant);
      const existing = this.db.prepare('SELECT * FROM jobs WHERE tenant=? AND idem=?').get(tenant, idem) as Job | undefined;
      if (existing) {
        if (existing.prompt !== prompt || existing.scenario !== scenario) throw new DomainError('Idempotency key already used with different input', 409);
        return { job: existing, replayed: true };
      }
      const cost = 10, now = this.now(), id = randomUUID();
      const debit = this.db.prepare('UPDATE accounts SET available=available-?, reserved=reserved+? WHERE tenant=? AND available>=?').run(cost,cost,tenant,cost);
      if (!debit.changes) throw new DomainError('Insufficient available credits', 409);
      this.db.prepare(`INSERT INTO jobs(id,tenant,idem,prompt,scenario,state,cost,max_attempts,due_at,created_at)
        VALUES(?,?,?,?,?,'queued',?,3,?,?)`).run(id,tenant,idem,prompt,scenario,cost,now,now);
      this.event(id,'queued','10 credits reserved');
      return { job: this.get(tenant,id)!, replayed: false };
    });
  }
  claim(leaseMs = 10_000): Job | undefined {
    return this.tx(() => {
      const now = this.now();
      const job = this.db.prepare(`SELECT * FROM jobs WHERE state IN ('queued','retry_wait') AND due_at<=? ORDER BY due_at, rowid LIMIT 1`).get(now) as Job | undefined;
      if (!job) return;
      const token = randomUUID();
      this.db.prepare(`UPDATE jobs SET state='running', attempts=attempts+1, lease_until=?, claim=? WHERE id=?`).run(now+leaseMs,token,job.id);
      this.event(job.id,'running',`Attempt ${job.attempts+1} claimed`);
      return this.get(job.tenant,job.id);
    });
  }
  finish(job: Job, result: { output: string } | { error: string; retryable: boolean }): boolean {
    return this.tx(() => {
      const current = this.get(job.tenant,job.id);
      // Fencing: an old or expired worker cannot overwrite a new attempt.
      if (!current || current.state !== 'running' || current.claim !== job.claim || current.lease_until! <= this.now()) return false;
      if ('output' in result) this.terminal(current,'succeeded',result.output,null);
      else this.fail(current,result.error,result.retryable);
      return true;
    });
  }
  fail(job: Job, error: string, retryable: boolean) {
    if (retryable && job.attempts < job.max_attempts) {
      const delay = 1000 * 2 ** (job.attempts-1);
      this.db.prepare(`UPDATE jobs SET state='retry_wait',due_at=?,lease_until=NULL,claim=NULL,error=? WHERE id=?`).run(this.now()+delay,error,job.id);
      this.event(job.id,'retry_wait',`${error}; retry in ${delay} ms`);
    } else this.terminal(job,'failed',null,error);
  }
  terminal(job: Job, state: 'succeeded' | 'failed', output: string | null, error: string | null) {
    this.db.prepare('UPDATE jobs SET state=?,output=?,error=?,lease_until=NULL,claim=NULL WHERE id=?').run(state,output,error,job.id);
    if (state === 'succeeded') this.db.prepare('UPDATE accounts SET reserved=reserved-?,spent=spent+? WHERE tenant=?').run(job.cost,job.cost,job.tenant);
    else this.db.prepare('UPDATE accounts SET reserved=reserved-?,available=available+? WHERE tenant=?').run(job.cost,job.cost,job.tenant);
    this.event(job.id,state,state === 'succeeded' ? 'Reserved credits settled' : `Reservation released: ${error}`);
  }
  recover() {
    return this.tx(() => {
      const expired = this.db.prepare("SELECT * FROM jobs WHERE state='running' AND lease_until<=?").all(this.now()) as Job[];
      for (const job of expired) {
        this.event(job.id,'lease_expired','Worker lease expired');
        this.fail(job,'Worker lease expired',true);
      }
      return expired.length;
    });
  }
}
