import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdirSync, chmodSync, closeSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { JobError } from '../skills/legba/scripts/runtime/errors.mjs';

const conflict = () =>
  new JobError('STALE', 'This checkpoint has already been claimed or changed. Refresh workflow state.', 409);
const gone = () => new JobError('GONE', 'Workflow unavailable.', 410);
const codec = 'legba-v1/codemode-2.5.1/psychoscript-0.16.0';
export function profile(worker) {
  return (
    worker.vm?.profile ??
    createHash('sha256')
      .update(
        JSON.stringify([
          worker.tenant,
          worker.region,
          worker.name,
          worker.url && !worker.origins ? worker.url : null,
          worker.origins,
        ]),
      )
      .digest('hex')
  );
}

// Only explicit checkpoints are resumable. A crash after the transactional
// claim may have reached a website. A running row must never be replayed.
export function openWorkflows({ path, key, ttlMs = 3600000, maxPaused = 8 }) {
  if (
    !/^[0-9a-fA-F]{64}$/.test(key) ||
    !Number.isInteger(ttlMs) ||
    ttlMs < 1000 ||
    ttlMs > 86400000 ||
    !Number.isInteger(maxPaused) ||
    maxPaused < 1 ||
    maxPaused > 128
  ) {
    throw new JobError('CONFIG', 'Set a separate 32-byte hex workflow key, lifetime and capacity.');
  }
  const secret = Buffer.from(key, 'hex');
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  closeSync(openSync(path, 'a', 0o600));
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
  db.exec(
    'CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY,tenant TEXT,worker TEXT,state TEXT,revision INTEGER,expires INTEGER,mode TEXT,payload BLOB)',
  );
  function seal(row, data) {
    const iv = randomBytes(12);
    const aes = createCipheriv('aes-256-gcm', secret, iv);
    aes.setAAD(
      Buffer.from(
        JSON.stringify([codec, row.tenant, row.id, row.worker, row.revision, row.expires, row.mode]),
      ),
    );
    return Buffer.concat([iv, aes.update(JSON.stringify(data)), aes.final(), aes.getAuthTag()]);
  }
  function read(row) {
    try {
      const bytes = Buffer.from(row.payload);
      const aes = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12));
      aes.setAAD(
        Buffer.from(
          JSON.stringify([codec, row.tenant, row.id, row.worker, row.revision, row.expires, row.mode]),
        ),
      );
      aes.setAuthTag(bytes.subarray(-16));
      return JSON.parse(Buffer.concat([aes.update(bytes.subarray(12, -16)), aes.final()]));
    } catch {
      throw new JobError(
        'CHECKPOINT_INVALID',
        'Cannot authenticate this checkpoint with the configured key and runtime.',
        409,
      );
    }
  }
  function find(tenant, id) {
    if (typeof id !== 'string') throw gone();
    const row = db
      .prepare('SELECT * FROM runs WHERE id=? AND tenant=? AND expires>?')
      .get(id, tenant, Date.now());
    if (!row) throw gone();
    return row;
  }
  function list(tenant) {
    return db
      .prepare(
        "SELECT id,worker,state,revision,expires AS expiresAt,mode FROM runs WHERE tenant=? AND expires>? ORDER BY state IN ('paused','running') DESC, expires DESC, rowid DESC LIMIT 128",
      )
      .all(tenant, Date.now());
  }
  function claim(tenant, id, revision) {
    const row = find(tenant, id);
    if (row.state !== 'paused' || row.revision !== revision) throw conflict();
    return { ...row, data: read(row) };
  }
  function begin(node, previous) {
    if (previous) {
      if (previous.data.profile !== profile(node))
        throw new JobError('POLICY_CHANGED', 'Original worker configuration required.', 409);
      const changed = db
        .prepare(
          "UPDATE runs SET state='running', payload=NULL WHERE id=? AND tenant=? AND state='paused' AND revision=? AND expires>?",
        )
        .run(previous.id, previous.tenant, previous.revision, Date.now()).changes;
      if (!changed) throw conflict();
      return { ...previous, payload: undefined };
    }
    const id = randomUUID(),
      expires = Date.now() + ttlMs;
    const mode = node.vm ? 'vm' : 'fresh';
    const created = db
      .prepare(
        "INSERT INTO runs SELECT ?,?,?,'running',0,?,?,NULL WHERE (SELECT count(*) FROM runs WHERE tenant=? AND expires>? AND state IN ('paused','running')) < ?",
      )
      .run(id, node.tenant, node.name, expires, mode, node.tenant, Date.now(), maxPaused).changes;
    if (!created) throw new JobError('WORKFLOW_LIMIT', 'Finish or discard an existing workflow first.', 429);
    return { id, tenant: node.tenant, worker: node.name, mode, revision: 0, expires };
  }
  function finish(row, node, result, remaining) {
    const { snapshot, ticket, label, ...visible } = result;
    const revision = row.revision + 1;
    const paused = Boolean(snapshot);
    const state = paused ? 'paused' : 'completed';
    if (paused && (row.expires <= Date.now() || remaining < 1))
      throw new JobError('TIMEOUT', 'Workflow budget expired.', 504);
    const payload = paused
      ? seal(
          { ...row, revision },
          { snapshot, ticket, label, remaining, bytesRead: result.bytesRead, profile: profile(node) },
        )
      : null;
    const changed = db
      .prepare("UPDATE runs SET state=?,revision=?,payload=? WHERE id=? AND state='running' AND revision=?")
      .run(state, revision, payload, row.id, row.revision).changes;
    if (!changed) throw conflict();
    return {
      ...visible,
      workflow: {
        id: row.id,
        state,
        revision,
        mode: row.mode,
        expiresAt: row.expires,
        ...(paused ? { label } : {}),
      },
    };
  }
  function fail(row) {
    db.prepare(
      "UPDATE runs SET state='interrupted', payload=NULL WHERE id=? AND revision=? AND state='running'",
    ).run(row.id, row.revision);
  }
  function discard(tenant, id, revision) {
    const row = find(tenant, id);
    if (!Number.isInteger(revision) || row.revision !== revision) throw conflict();
    const data = row.state === 'paused' ? read(row) : null;
    if (
      !db
        .prepare('DELETE FROM runs WHERE id=? AND tenant=? AND revision=? AND state=?')
        .run(id, tenant, revision, row.state).changes
    )
      throw conflict();
    return { worker: row.worker, ticket: data?.ticket };
  }
  function prune() {
    db.prepare('DELETE FROM runs WHERE expires<=?').run(Date.now());
    db.exec(
      "DELETE FROM runs WHERE rowid IN (SELECT rid FROM (SELECT rowid AS rid,row_number() OVER (PARTITION BY tenant ORDER BY rowid DESC) AS pos FROM runs WHERE state IN ('completed','interrupted')) WHERE pos>150)",
    );
  }
  prune();
  const timer = setInterval(prune, 60_000).unref();
  return {
    list,
    claim,
    begin,
    finish,
    fail,
    discard,
    ttlMs,
    close() {
      clearInterval(timer);
      db.close();
    },
  };
}
