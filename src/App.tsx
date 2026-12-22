import { useEffect, useState } from 'react';
import { Braces, RotateCcw, ShieldCheck } from 'lucide-react';
import { commitSessionAttempt, loadState, resetSandbox, setSupervisionUnitsForDemo, type SandboxState } from './services/firestoreLedger';
import { MODE } from './services/firebase';
import type { AuditDoc, SessionCandidate, Verdict } from './types';

function getSandboxId(): string {
  const valid = /^[a-zA-Z0-9_-]{6,64}$/;
  const url = new URL(window.location.href);
  let id = url.searchParams.get('sandbox');
  if (!id || !valid.test(id)) {
    try { id = localStorage.getItem('bouncer:sandbox'); } catch { id = null; }
  }
  if (!id || !valid.test(id)) id = `sbx-${crypto.randomUUID().slice(0, 12)}`;
  try { localStorage.setItem('bouncer:sandbox', id); } catch { /* URL still carries it */ }
  url.searchParams.set('sandbox', id);
  history.replaceState(null, '', url);
  return id;
}
const SANDBOX = getSandboxId();

const newSession = (patch: Partial<SessionCandidate> = {}): SessionCandidate => ({
  id: `ses-${crypto.randomUUID().slice(0, 8)}`, cpt: '97153', providerCredential: 'RBT',
  placeOfService: '12', serviceDate: '2026-12-22', units: 8, isNoteSigned: true, ...patch,
});
const submit = (s: SessionCandidate) => commitSessionAttempt(SANDBOX, s, crypto.randomUUID());

const TONE: Record<Verdict, string> = {
  ALLOW: 'border-emerald-600 bg-emerald-50 text-emerald-900',
  HOLD: 'border-amber-500 bg-amber-50 text-amber-900',
  REJECT: 'border-red-600 bg-red-50 text-red-900',
};
const RULES = [
  ['0. Mutation drift', 'RETROACTIVE_MUTATION_DRIFT'],
  ['1. Authorization window', 'AUTH_WINDOW_EXCEEDED'],
  ['2. Credential and place', 'CREDENTIAL_NOT_ALLOWED POS_SCOPE_MISMATCH'],
  ['3. Unit caps', 'SIX_MONTH_CAP_EXCEEDED WEEKLY_CAP_EXCEEDED INVALID_UNITS'],
  ['4. Supervision ratio', 'SUPERVISION_RATIO_BELOW_MIN'],
  ['5. Signed note', 'UNSIGNED_CLINICAL_NOTE'],
];

function VerdictCard({ a }: { a: AuditDoc }) {
  const short = a.violations.some((v) => v.code === 'RETROACTIVE_MUTATION_DRIFT' || v.code === 'INVALID_UNITS');
  const payout = a.payoutAdvanceAllowed ? 'Ready' : a.bookingAllowed ? 'Held' : 'Blocked';
  return (
    <article className={`rounded-md border-2 p-4 ${TONE[a.verdict]}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-3xl font-black">{a.verdict}</h3>
        <code className="text-xs">{a.sessionId} / {a.snapshotHash}</code>
      </div>
      <div className="my-2 flex flex-wrap gap-2 text-sm font-semibold">
        <span className="rounded-full border border-current px-3 py-0.5">Clinic booking: {a.bookingAllowed ? 'Allowed' : 'Blocked'}</span>
        <span className="rounded-full border border-current px-3 py-0.5">Cash advance: {payout}</span>
        <span className="py-0.5 font-mono">txAttempts {a.txAttempts}</span>
      </div>
      <ol className="divide-y divide-slate-200 rounded bg-white text-sm text-slate-800">
        {RULES.map(([name, codes], i) => {
          const hits = a.violations.filter((v) => codes.split(' ').includes(v.code));
          return (
            <li key={name} className="p-2">
              <div className="flex justify-between"><span>{name}</span>
                <span className="font-mono text-xs">{hits.length ? 'FAIL' : short && i > 0 ? 'SKIPPED' : 'PASS'}</span></div>
              {hits.map((v) => (
                <div key={v.code} className="mt-1 border-l-4 border-current pl-2">
                  <code className="break-all text-xs font-bold">{v.severity} {v.code} ({v.field})</code>
                  <p>{v.message}</p><p className="text-slate-500">Fix: {v.fixHint}</p>
                </div>
              ))}
            </li>
          );
        })}
      </ol>
    </article>
  );
}

export default function App() {
  const [state, setState] = useState<SandboxState | null>(null);
  const [verdicts, setVerdicts] = useState<AuditDoc[]>([]);
  const [draft, setDraft] = useState(() => newSession());
  const [raw, setRaw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (task: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await task(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    try { setState(await loadState(SANDBOX)); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
  };
  useEffect(() => { void run(async () => {}); }, []);

  const reset = async () => { await resetSandbox(SANDBOX); setVerdicts([]); };
  const one = async (s: SessionCandidate) => setVerdicts([await submit(s)]);
  const ensureUnits = async () => {
    if ((await loadState(SANDBOX)).auth.remainingTotalUnits < 8) await reset();
  };

  const scenarios: [string, () => Promise<void>][] = [
    ['Move past auth expiration', () => one(newSession({ serviceDate: '2027-01-04' }))],
    ['Exceed weekly or 6-month cap', () => one(newSession({ units: 12 }))],
    ['Un-sign therapist session note', async () => { await ensureUnits(); await one(newSession({ isNoteSigned: false })); }],
    ['Drop BCBA 97155 supervision below 5%', async () => {
      await ensureUnits();
      await setSupervisionUnitsForDemo(SANDBOX, 6);
      await one(newSession());
    }],
    ['Retroactive edit (+2 units after approval)', async () => {
      await ensureUnits();
      let approved: SessionCandidate | undefined = (await loadState(SANDBOX)).sessions[0];
      if (!approved) {
        const base = newSession();
        const first = await submit(base);
        if (!first.bookingAllowed) { setVerdicts([first]); return; }
        approved = { ...base, approvedSnapshotHash: first.snapshotHash };
      }
      const { id, cpt, providerCredential, placeOfService, serviceDate, units, isNoteSigned, approvedSnapshotHash } = approved;
      await one({ id, cpt, providerCredential, placeOfService, serviceDate, units: units + 2, isNoteSigned, approvedSnapshotHash });
    }],
    ['Simulate concurrent double-booking', async () => {
      await ensureUnits();
      setVerdicts(await Promise.all([submit(newSession()), submit(newSession())]));
    }],
  ];

  if (!state) return <p className="p-6">{error || 'Loading sandbox…'}</p>;
  const { auth, weeklyLedger: w, sessions, auditLogs } = state;
  const weekLeft = auth.maxWeeklyUnits - w.usedWeeklyUnits;
  const stats = [
    ['Auth version', `v${auth.version}`],
    ['6-month units left', `${auth.remainingTotalUnits} (${auth.remainingTotalUnits / 4} h)`],
    ['Week used / left', `${w.usedWeeklyUnits} / ${weekLeft} (${weekLeft / 4} h left)`],
    ['97155 / 97153', `${((w.supervision97155Units / w.direct97153Units) * 100).toFixed(2)}%`],
  ];
  const select = (label: string, k: 'cpt' | 'providerCredential' | 'placeOfService', options: string[]) => (
    <label className="text-xs">{label}
      <select className="field" value={draft[k]} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}>
        {options.map((o) => <option key={o}>{o}</option>)}
      </select>
    </label>
  );

  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4">
      <header className="panel space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck size={22} /><h1 className="text-lg font-bold">Bouncer</h1>
          <span className="rounded bg-slate-900 px-2 py-0.5 text-xs text-white">{MODE}</span>
          <code className="rounded-full bg-slate-200 px-2 py-0.5 text-xs">{SANDBOX}</code>
          <div className="ml-auto flex gap-2">
            <button className="btn" disabled={busy} onClick={() => run(reset)}><RotateCcw size={14} />Reset Sandbox</button>
            <button className="btn" aria-expanded={raw} onClick={() => setRaw(!raw)}><Braces size={14} />Raw JSON</button>
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {stats.map(([k, v]) => (
            <div key={k} className="border-l-2 border-slate-900 pl-2">
              <dt className="text-xs text-slate-500">{k}</dt><dd className="font-mono text-base">{v}</dd>
            </div>
          ))}
        </dl>
        {raw && (
          <pre className="max-h-80 overflow-auto rounded bg-slate-50 p-3 text-xs">
            {JSON.stringify({ 'state/auth': auth, 'state/weeklyLedger': w, sessions, auditLogs }, null, 2)}
          </pre>
        )}
      </header>
      {error && <p role="alert" className="rounded border border-red-600 bg-red-50 p-2 text-sm">{error}</p>}
      <main className="grid items-start gap-4 md:grid-cols-[2fr_3fr]">
        <section className="panel space-y-3">
          <h2 className="font-bold">Session builder</h2>
          <div className="grid grid-cols-2 gap-2">
            {select('CPT', 'cpt', ['97153', '97155'])}
            {select('Credential', 'providerCredential', ['RBT', 'BCBA'])}
            {select('Place of service', 'placeOfService', ['12', '11', '02'])}
            <label className="text-xs">Units ({draft.units / 4} h)
              <input className="field" type="number" min={1} step={1} value={draft.units}
                onChange={(e) => setDraft({ ...draft, units: Number(e.target.value) })} />
            </label>
            <label className="text-xs">Service date
              <input className="field" type="date" value={draft.serviceDate}
                onChange={(e) => setDraft({ ...draft, serviceDate: e.target.value })} />
            </label>
            <label className="flex items-end gap-2 text-sm">
              <input type="checkbox" checked={draft.isNoteSigned}
                onChange={(e) => setDraft({ ...draft, isNoteSigned: e.target.checked })} />Note signed
            </label>
          </div>
          <button className="btn justify-center !bg-slate-900 font-semibold text-white" disabled={busy}
            onClick={() => run(() => one({ ...draft, id: newSession().id }))}>Submit session</button>
          <h2 className="pt-2 font-bold">Scenarios</h2>
          {scenarios.map(([label, task], i) => (
            <button key={label} className="btn" disabled={busy} onClick={() => run(task)}>
              <span className="font-mono text-slate-400">{i + 1}</span>{label}
            </button>
          ))}
        </section>
        <section className="space-y-4">
          <div className={`grid gap-3 ${verdicts.length > 1 ? 'lg:grid-cols-2' : ''}`} aria-live="polite">
            {verdicts.length
              ? verdicts.map((a) => <VerdictCard key={a.auditDocId} a={a} />)
              : <p className="panel text-sm">Submit a session or run a scenario to see a verdict.</p>}
          </div>
          <div className="panel">
            <h2 className="font-bold">Audit log</h2>
            {!auditLogs.length && <p className="text-sm text-slate-500">No entries yet.</p>}
            <ul className="divide-y divide-slate-200">
              {auditLogs.map((a) => (
                <li key={a.auditDocId} className="py-2 font-mono text-xs">
                  <span className={`mr-2 rounded border px-1 ${TONE[a.verdict]}`}>{a.verdict}</span>
                  v{a.authVersion}, txAttempts {a.txAttempts}, hash {a.snapshotHash},
                  left {a.remainingUnitsAfter} (6 mo) / {a.remainingWeeklyUnitsAfter} (week)
                  <div className="break-all text-slate-500">{a.auditDocId}</div>
                </li>
              ))}
            </ul>
          </div>
        </section>
      </main>
    </div>
  );
}
