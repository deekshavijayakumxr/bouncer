export type Credential = 'RBT' | 'BCBA';
export type POS = '12' | '11' | '02';
export type CPT = '97153' | '97155';
export type Verdict = 'ALLOW' | 'HOLD' | 'REJECT';

export interface AuthDoc {
  version: number;
  startDate: string;
  endDate: string;
  allowedCredentials: Credential[];
  allowedPOS: POS[];
  totalAuthorizedUnits: number;
  remainingTotalUnits: number;
  maxWeeklyUnits: number;
  expiresAtMs: number;
}
export interface WeeklyLedgerDoc {
  isoWeek: string;
  usedWeeklyUnits: number;
  direct97153Units: number;
  supervision97155Units: number;
  expiresAtMs: number;
}
export interface SessionCandidate {
  id: string;
  cpt: CPT;
  providerCredential: Credential;
  placeOfService: POS;
  serviceDate: string;
  units: number;
  isNoteSigned: boolean;
  approvedSnapshotHash?: string;
}
export interface SessionDoc extends SessionCandidate {
  status: 'READY_TO_ADVANCE' | 'HELD_PENDING_FIX';
  expiresAtMs: number;
}
export interface Violation {
  code: string;
  field: string;
  severity: 'HARD' | 'SOFT';
  message: string;
  fixHint: string;
}
export interface Evaluation {
  verdict: Verdict;
  bookingAllowed: boolean;
  payoutAdvanceAllowed: boolean;
  snapshotHash: string;
  violations: Violation[];
}
export interface AuditDoc extends Evaluation {
  auditDocId: string;
  sessionId: string;
  attemptKey: string;
  authVersion: number;
  txAttempts: number;
  createdAtMs: number;
  remainingUnitsAfter: number;
  remainingWeeklyUnitsAfter: number;
  expiresAtMs: number;
}

export type StoredDoc = Record<string, unknown>;

/** App memory uses expiresAtMs; storage uses expiresAt (Timestamp in Firestore, number locally). */
export function serializeDoc(doc: object, toExpiry: (ms: number) => unknown): StoredDoc {
  const { expiresAtMs, ...rest } = doc as { expiresAtMs: number };
  return { ...rest, expiresAt: toExpiry(expiresAtMs) };
}
export function deserializeDoc<T>(raw: StoredDoc): T {
  const { expiresAt, ...rest } = raw;
  const expiresAtMs =
    typeof expiresAt === 'number' ? expiresAt : (expiresAt as { toMillis(): number }).toMillis();
  return { ...rest, expiresAtMs } as T;
}
