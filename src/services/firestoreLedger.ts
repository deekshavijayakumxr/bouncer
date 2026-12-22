import { collection, doc, getDoc, getDocs, runTransaction, Timestamp, writeBatch } from 'firebase/firestore';
import { db } from './firebase';
import { computeSnapshotHash, evaluateSession } from '../engine/authGatekeeper';
import {
  serializeDoc, deserializeDoc, type AuditDoc, type AuthDoc, type SessionCandidate,
  type SessionDoc, type StoredDoc, type WeeklyLedgerDoc,
} from '../types';

const DAY = 86_400_000;
const AUTH = 'state/auth';
const LEDGER = 'state/weeklyLedger';

interface Tx {
  get<T>(path: string): Promise<T | null>;
  set(path: string, value: object): void;
}

// ---------- Local adapter: version-checked compare-and-swap ----------
interface LocalDb { rev: number; docs: Record<string, StoredDoc> }
const memory = new Map<string, string>();
const key = (sid: string) => `bouncer:${sid}`;

function readLocal(sid: string): LocalDb {
  let raw = memory.get(sid);
  try { raw = window.localStorage.getItem(key(sid)) ?? raw; } catch { /* memory fallback */ }
  return raw ? (JSON.parse(raw) as LocalDb) : { rev: 0, docs: {} };
}
function writeLocal(sid: string, data: LocalDb): void {
  const raw = JSON.stringify(data);
  memory.set(sid, raw);
  try { window.localStorage.setItem(key(sid), raw); } catch { /* memory fallback */ }
}

async function transact<T>(sid: string, body: (tx: Tx) => Promise<T>): Promise<T> {
  if (db) {
    const store = db;
    return runTransaction(store, (t) =>
      body({
        async get<D>(path: string) {
          const snap = await t.get(doc(store, `sandboxes/${sid}/${path}`));
          return snap.exists() ? deserializeDoc<D>(snap.data()) : null;
        },
        set(path, value) {
          t.set(doc(store, `sandboxes/${sid}/${path}`), serializeDoc(value, (ms) => Timestamp.fromMillis(ms)));
        },
      }),
    );
  }
  for (let i = 0; i < 10; i++) {
    const snapshot = readLocal(sid);
    const writes: Record<string, StoredDoc> = {};
    const out = await body({
      async get<D>(path: string) {
        const raw = snapshot.docs[path];
        return raw ? deserializeDoc<D>(raw) : null;
      },
      set(path, value) { writes[path] = serializeDoc(value, (ms) => ms); },
    });
    // Yield between read and CAS so parallel callers really interleave.
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
    const current = readLocal(sid);
    if (current.rev !== snapshot.rev) continue; // version conflict: retry
    writeLocal(sid, { rev: current.rev + 1, docs: { ...current.docs, ...writes } });
    return out;
  }
  throw new Error('Too much contention. Try again.');
}

// ---------- Seeding ----------
function seed(): { auth: AuthDoc; ledger: WeeklyLedgerDoc } {
  const expiresAtMs = Date.now() + DAY;
  return {
    auth: {
      version: 12, startDate: '2026-07-01', endDate: '2026-12-31',
      allowedCredentials: ['RBT', 'BCBA'], allowedPOS: ['12', '11'],
      totalAuthorizedUnits: 160, remainingTotalUnits: 8, maxWeeklyUnits: 80, expiresAtMs,
    },
    ledger: {
      isoWeek: '2026-W51', usedWeeklyUnits: 72, direct97153Units: 152,
      supervision97155Units: 12, expiresAtMs,
    },
  };
}

export async function resetSandbox(sid: string): Promise<void> {
  const { auth, ledger } = seed();
  if (!db) {
    writeLocal(sid, {
      rev: readLocal(sid).rev + 1,
      docs: { [AUTH]: serializeDoc(auth, (m) => m), [LEDGER]: serializeDoc(ledger, (m) => m) },
    });
    return;
  }
  const batch = writeBatch(db);
  for (const name of ['sessions', 'auditLogs']) {
    const snap = await getDocs(collection(db, `sandboxes/${sid}/${name}`));
    snap.forEach((d) => batch.delete(d.ref));
  }
  const ts = (ms: number) => Timestamp.fromMillis(ms);
  batch.set(doc(db, `sandboxes/${sid}/${AUTH}`), serializeDoc(auth, ts));
  batch.set(doc(db, `sandboxes/${sid}/${LEDGER}`), serializeDoc(ledger, ts));
  await batch.commit();
}

export interface SandboxState {
  auth: AuthDoc;
  weeklyLedger: WeeklyLedgerDoc;
  sessions: SessionDoc[];
  auditLogs: AuditDoc[];
}

export async function loadState(sid: string): Promise<SandboxState> {
  const read = async (): Promise<SandboxState | null> => {
    let docs: Record<string, StoredDoc> = {};
    if (db) {
      for (const p of [AUTH, LEDGER]) {
        const snap = await getDoc(doc(db, `sandboxes/${sid}/${p}`));
        if (snap.exists()) docs[p] = snap.data();
      }
      for (const name of ['sessions', 'auditLogs']) {
        const snap = await getDocs(collection(db, `sandboxes/${sid}/${name}`));
        snap.forEach((d) => { docs[`${name}/${d.id}`] = d.data(); });
      }
    } else docs = readLocal(sid).docs;
    if (!docs[AUTH] || !docs[LEDGER]) return null;
    const list = <T,>(prefix: string) =>
      Object.entries(docs).filter(([p]) => p.startsWith(prefix)).map(([, d]) => deserializeDoc<T>(d));
    return {
      auth: deserializeDoc<AuthDoc>(docs[AUTH]),
      weeklyLedger: deserializeDoc<WeeklyLedgerDoc>(docs[LEDGER]),
      sessions: list<SessionDoc>('sessions/'),
      auditLogs: list<AuditDoc>('auditLogs/').sort((a, b) => b.createdAtMs - a.createdAtMs),
    };
  };
  let state = await read();
  if (!state || state.auth.expiresAtMs < Date.now()) {
    await resetSandbox(sid);
    state = await read();
  }
  if (!state) throw new Error('Sandbox could not be seeded.');
  return state;
}

// ---------- Commands ----------
export async function commitSessionAttempt(
  sid: string, session: SessionCandidate, attemptKey: string,
): Promise<AuditDoc> {
  const auditDocId = `${sid}_${session.id}_${attemptKey}`;
  let txAttempts = 0;
  return transact(sid, async (tx) => {
    txAttempts += 1;
    const existing = await tx.get<AuditDoc>(`auditLogs/${auditDocId}`);
    if (existing) return existing; // idempotent replay
    const auth = await tx.get<AuthDoc>(AUTH);
    const ledger = await tx.get<WeeklyLedgerDoc>(LEDGER);
    const prior = await tx.get<SessionDoc>(`sessions/${session.id}`);
    if (!auth || !ledger) throw new Error('Sandbox is not seeded.');

    // The stored approval wins over whatever the caller sends.
    const candidate = { ...session, approvedSnapshotHash: prior?.approvedSnapshotHash ?? session.approvedSnapshotHash };
    if (prior && prior.approvedSnapshotHash === computeSnapshotHash(candidate))
      throw new Error('This session already has units reserved.');
    const result = evaluateSession(auth, ledger, candidate);
    const expiresAtMs = Date.now() + DAY;
    let version = auth.version;
    let remaining = auth.remainingTotalUnits;
    let used = ledger.usedWeeklyUnits;

    if (result.bookingAllowed) { // ALLOW and HOLD both reserve units
      version += 1;
      remaining -= session.units;
      used += session.units;
      tx.set(AUTH, { ...auth, version, remainingTotalUnits: remaining });
      tx.set(LEDGER, {
        ...ledger,
        usedWeeklyUnits: used,
        direct97153Units: ledger.direct97153Units + (session.cpt === '97153' ? session.units : 0),
        supervision97155Units: ledger.supervision97155Units + (session.cpt === '97155' ? session.units : 0),
      });
      tx.set(`sessions/${session.id}`, {
        ...session,
        approvedSnapshotHash: result.snapshotHash,
        status: result.verdict === 'ALLOW' ? 'READY_TO_ADVANCE' : 'HELD_PENDING_FIX',
        expiresAtMs,
      });
    }
    const audit: AuditDoc = {
      ...result, auditDocId, sessionId: session.id, attemptKey, authVersion: version, txAttempts,
      createdAtMs: Date.now(), remainingUnitsAfter: remaining,
      remainingWeeklyUnitsAfter: auth.maxWeeklyUnits - used, expiresAtMs,
    };
    tx.set(`auditLogs/${auditDocId}`, audit);
    return audit;
  });
}

export async function setSupervisionUnitsForDemo(sid: string, units: number): Promise<void> {
  if (!Number.isInteger(units) || units < 0) throw new Error('Units must be a non-negative integer.');
  await transact(sid, async (tx) => {
    const ledger = await tx.get<WeeklyLedgerDoc>(LEDGER);
    if (!ledger) throw new Error('Sandbox is not seeded.');
    tx.set(LEDGER, { ...ledger, supervision97155Units: units });
  });
}
