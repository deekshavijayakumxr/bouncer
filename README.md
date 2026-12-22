# Bouncer: ABA authorization and cash-advance gatekeeper

Live demo: https://aba-bouncer.vercel.app

Demo only, with synthetic data. No login, no LLM calls. Durations are 15-minute units (4 units = 1 hour).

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
- Scenarios 3 to 6 reset the sandbox first when fewer than 8 units remain.

## Limits
Rules are evaluated in the browser and the sandbox rules are open to anyone who knows a sandbox ID.
Audit entries cannot be updated, but can be deleted so Reset Sandbox works. For real use, move evaluation
and writes to a trusted server, add authentication and make the audit log non-deletable.
The local adapter's locking covers one browser tab, not several processes.
