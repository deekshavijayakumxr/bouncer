# Bouncer: ABA authorization and cash-advance gatekeeper

**Live demo: https://aba-bouncer.vercel.app**

## Why this matters
A cash advance on a denied claim leaves whoever paid it holding the bag.
Bouncer checks every 15-minute unit against the authorization before booking, blocks over-drawn sessions,
and holds the advance when a note is unsigned or supervision is too low.

A proof-of-concept with synthetic data and simplified rules. No login, no LLM calls. 4 units = 1 hour.

## Try the scenarios
| # | Scenario | Rule triggered | Outcome |
|---|---|---|---|
| 1 | Date after authorization ends | Authorization window | `REJECT` |
| 2 | 12 units when 8 remain | 6-month and weekly caps | `REJECT` |
| 3 | Unsigned session note | Signed note | `HOLD` |
| 4 | Supervision below 5% | Supervision ratio | `HOLD` |
| 5 | +2 units after approval | Snapshot hash mismatch | `REJECT` |
| 6 | Two bookings for the last 8 units | Version check and retry | one `ALLOW`, one `REJECT` |

`HOLD` means the session is booked but the cash advance waits.
Scenarios 3 to 6 reset the sandbox first if fewer than 8 units remain.

## What the tests cover
`npm test` runs 6 tests against the rules and the local adapter:
- A valid session is allowed, and its hash ignores the session ID.
- An edit after approval is rejected before any cap errors are reported.
- Date, credential, place-of-service and unit-cap violations are rejected.
- Low supervision and unsigned notes hold the advance but allow booking.
- A held session still reserves its units.
- Two concurrent bookings for the last 8 units: one is `ALLOW` (`v12` to `v13`), the other retries (`txAttempts >= 2`) and fails with `SIX_MONTH_CAP_EXCEEDED`. Replaying the winner adds no duplicate audit row or charge.

Not covered by tests: live Firestore mode, the UI and the invalid-units guard.

## Run
Requires Node 18 or 20+.

    npm install
    npm run dev      # works with no .env (local adapter)
    npm test
    npm run build

## Firestore mode
1. Create a Firebase project, a Firestore database and a web app.
2. Copy `.env.example` to `.env`, fill in the values, restart the dev server.
3. Publish `firestore.rules` (console, or `firebase deploy --only firestore:rules`).
4. Enable TTL on `expiresAt` for each collection group (deletion can lag by about a day):

       gcloud firestore fields ttls update expiresAt --collection-group=state --enable-ttl
       gcloud firestore fields ttls update expiresAt --collection-group=sessions --enable-ttl
       gcloud firestore fields ttls update expiresAt --collection-group=auditLogs --enable-ttl

## Design notes
- This single-service build uses the client Firestore SDK for zero-cost static hosting, keeping the same
  optimistic-locking transaction semantics as a Node.js `firebase-admin` service.
- `ALLOW` and `HOLD` both reserve units, so a held session cannot be double-spent. `REJECT` only writes an audit entry.
- Audit ID is `sandboxId_sessionId_attemptKey`, so retries and replays map to one record.
- Supervision shortfalls are soft: care is booked, the cash advance waits.
- An extra `INVALID_UNITS` guard rejects zero, negative or fractional units.

## Limits
Rules are evaluated in the browser and the sandbox rules are open to anyone who knows a sandbox ID.
Audit entries cannot be updated, but can be deleted so Reset Sandbox works. For real use, move evaluation
and writes to a trusted server, add authentication and make the audit log non-deletable.
The local adapter's locking covers one browser tab, not several processes.
