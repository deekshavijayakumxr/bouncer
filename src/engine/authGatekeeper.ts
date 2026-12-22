import type { AuthDoc, Evaluation, SessionCandidate, Violation, WeeklyLedgerDoc } from '../types';

export function computeSnapshotHash(s: SessionCandidate): string {
  const input = [s.cpt, s.providerCredential, s.placeOfService, s.serviceDate, s.units].join('|');
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function evaluateSession(
  auth: AuthDoc,
  weeklyLedger: WeeklyLedgerDoc,
  session: SessionCandidate,
): Evaluation {
  const snapshotHash = computeSnapshotHash(session);
  const violations: Violation[] = [];
  const add = (severity: Violation['severity'], code: string, field: string, message: string, fixHint: string) =>
    violations.push({ code, field, severity, message, fixHint });
  const result = (): Evaluation => {
    const hard = violations.some((v) => v.severity === 'HARD');
    return {
      verdict: hard ? 'REJECT' : violations.length ? 'HOLD' : 'ALLOW',
      bookingAllowed: !hard,
      payoutAdvanceAllowed: violations.length === 0,
      snapshotHash,
      violations,
    };
  };

  // Rule 0: short-circuit so tampering is not buried under cap errors.
  if (session.approvedSnapshotHash && session.approvedSnapshotHash !== snapshotHash) {
    add('HARD', 'RETROACTIVE_MUTATION_DRIFT', 'approvedSnapshotHash',
      `Approved hash ${session.approvedSnapshotHash} no longer matches ${snapshotHash}.`,
      'Restore the approved values or void the session and submit a new one.');
    return result();
  }
  // Units must be a positive whole number of 15-minute units.
  if (!Number.isInteger(session.units) || session.units <= 0) {
    add('HARD', 'INVALID_UNITS', 'units', 'Units must be a positive integer.', 'Enter whole 15-minute units.');
    return result();
  }
  // Rule 1
  if (session.serviceDate < auth.startDate || session.serviceDate > auth.endDate)
    add('HARD', 'AUTH_WINDOW_EXCEEDED', 'serviceDate',
      `${session.serviceDate} is outside ${auth.startDate} to ${auth.endDate}.`,
      'Use a date inside the window or request a new authorization.');
  // Rule 2
  if (!auth.allowedCredentials.includes(session.providerCredential))
    add('HARD', 'CREDENTIAL_NOT_ALLOWED', 'providerCredential',
      `${session.providerCredential} is not authorized.`, 'Assign an authorized provider.');
  if (!auth.allowedPOS.includes(session.placeOfService))
    add('HARD', 'POS_SCOPE_MISMATCH', 'placeOfService',
      `POS ${session.placeOfService} is not authorized.`, `Use POS ${auth.allowedPOS.join(' or ')}.`);
  // Rule 3
  if (session.units > auth.remainingTotalUnits)
    add('HARD', 'SIX_MONTH_CAP_EXCEEDED', 'units',
      `${session.units} units requested, ${auth.remainingTotalUnits} remain.`,
      'Shorten the session or request more units.');
  if (session.units + weeklyLedger.usedWeeklyUnits > auth.maxWeeklyUnits)
    add('HARD', 'WEEKLY_CAP_EXCEEDED', 'units',
      `Week would reach ${session.units + weeklyLedger.usedWeeklyUnits} of ${auth.maxWeeklyUnits} units.`,
      'Shorten the session or move it to another week.');
  // Rule 4: SOFT, never REJECT. In real ABA operations therapists book 97153 before BCBAs
  // log weekly 97155 notes, so a hard reject at booking is a chicken-and-egg trap that
  // cancels legitimate care. Hold the cash advance instead.
  const nextDirect = weeklyLedger.direct97153Units + (session.cpt === '97153' ? session.units : 0);
  const nextSup = weeklyLedger.supervision97155Units + (session.cpt === '97155' ? session.units : 0);
  if (nextDirect >= 40 && nextSup / nextDirect < 0.05)
    add('SOFT', 'SUPERVISION_RATIO_BELOW_MIN', 'supervision97155Units',
      `Supervision would be ${((nextSup / nextDirect) * 100).toFixed(2)}% (minimum 5%).`,
      'Log the BCBA 97155 supervision note to release the advance.');
  // Rule 5
  if (!session.isNoteSigned)
    add('SOFT', 'UNSIGNED_CLINICAL_NOTE', 'isNoteSigned', 'The session note is unsigned.',
      'Have the therapist sign the note.');
  return result();
}
