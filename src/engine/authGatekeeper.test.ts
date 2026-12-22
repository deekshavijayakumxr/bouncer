import { describe, it, expect } from 'vitest';
import { computeSnapshotHash, evaluateSession } from './authGatekeeper';
import { commitSessionAttempt, loadState } from '../services/firestoreLedger';
import type { AuthDoc, SessionCandidate, WeeklyLedgerDoc } from '../types';

const auth: AuthDoc = {
  version: 12, startDate: '2026-07-01', endDate: '2026-12-31', allowedCredentials: ['RBT', 'BCBA'],
  allowedPOS: ['12', '11'], totalAuthorizedUnits: 160, remainingTotalUnits: 8, maxWeeklyUnits: 80, expiresAtMs: 0,
};
const ledger: WeeklyLedgerDoc = {
  isoWeek: '2026-W51', usedWeeklyUnits: 72, direct97153Units: 152, supervision97155Units: 12, expiresAtMs: 0,
};
const session: SessionCandidate = {
  id: 's1', cpt: '97153', providerCredential: 'RBT', placeOfService: '12',
  serviceDate: '2026-12-22', units: 8, isNoteSigned: true,
};
const codes = (s: Partial<SessionCandidate>, l = ledger, a = auth) =>
  evaluateSession(a, l, { ...session, ...s }).violations.map((v) => v.code);

describe('evaluateSession', () => {
  it('allows a valid session with a deterministic hash', () => {
    expect(evaluateSession(auth, ledger, session).verdict).toBe('ALLOW');
    expect(computeSnapshotHash(session)).toMatch(/^[0-9a-f]{8}$/);
    expect(computeSnapshotHash({ ...session, id: 'other' })).toBe(computeSnapshotHash(session));
  });
  it('rule 0 short-circuits ahead of cap errors', () => {
    const r = evaluateSession(auth, ledger, { ...session, units: 10, approvedSnapshotHash: computeSnapshotHash(session) });
    expect(r.verdict).toBe('REJECT');
    expect(r.violations.map((v) => v.code)).toEqual(['RETROACTIVE_MUTATION_DRIFT']);
  });
  it('rules 1 to 3 hard reject', () => {
    expect(codes({ serviceDate: '2027-01-01' })).toEqual(['AUTH_WINDOW_EXCEEDED']);
    expect(codes({ providerCredential: 'BCBA' }, ledger, { ...auth, allowedCredentials: ['RBT'] })).toEqual(['CREDENTIAL_NOT_ALLOWED']);
    expect(codes({ placeOfService: '02' })).toEqual(['POS_SCOPE_MISMATCH']);
    expect(codes({ units: 9 })).toEqual(['SIX_MONTH_CAP_EXCEEDED', 'WEEKLY_CAP_EXCEEDED']);
  });
  it('rules 4 and 5 hold payout but allow booking', () => {
    const low = evaluateSession(auth, { ...ledger, supervision97155Units: 6 }, session);
    expect(low.violations[0].code).toBe('SUPERVISION_RATIO_BELOW_MIN');
    const unsigned = evaluateSession(auth, ledger, { ...session, isNoteSigned: false });
    expect(unsigned.violations[0].code).toBe('UNSIGNED_CLINICAL_NOTE');
    for (const r of [low, unsigned])
      expect(r).toMatchObject({ verdict: 'HOLD', bookingAllowed: true, payoutAdvanceAllowed: false });
  });
});

describe('ledger transactions', () => {
  it('reserves units on HOLD', async () => {
    await loadState('test-hold');
    const r = await commitSessionAttempt('test-hold', { ...session, isNoteSigned: false }, 'k1');
    expect(r.verdict).toBe('HOLD');
    expect((await loadState('test-hold')).auth.remainingTotalUnits).toBe(0);
  });
  it('resolves contention without overdraw and replays idempotently', async () => {
    const sid = 'test-race';
    await loadState(sid);
    const calls: [SessionCandidate, string][] = [[{ ...session, id: 'a' }, 'kA'], [{ ...session, id: 'b' }, 'kB']];
    const results = await Promise.all(calls.map(([s, k]) => commitSessionAttempt(sid, s, k)));
    const winner = results.findIndex((r) => r.verdict === 'ALLOW');
    const loser = results[1 - winner];
    expect(results[winner].authVersion).toBe(13);
    expect(loser.verdict).toBe('REJECT');
    expect(loser.txAttempts).toBeGreaterThanOrEqual(2);
    expect(loser.violations.map((v) => v.code)).toContain('SIX_MONTH_CAP_EXCEEDED');

    const replay = await commitSessionAttempt(sid, ...calls[winner]);
    expect(replay).toEqual(results[winner]);
    const state = await loadState(sid);
    expect(state.auth).toMatchObject({ version: 13, remainingTotalUnits: 0 });
    expect(state.weeklyLedger.usedWeeklyUnits).toBe(80);
    expect(state.auditLogs).toHaveLength(2);
    expect(state.sessions).toHaveLength(1);
  });
});
