// Operator commands for the Valley (Fulfil → Postgres) sync. Reads DATABASE_URL, FULFIL_SUBDOMAIN, FULFIL_API_KEY and
// FINANCE_ENCRYPTION_KEY from the environment (or a local .env, never committed). Prints progress only, never records.
//
//   node scripts/fulfil.js migrate            create/upgrade the "valley" schema
//   node scripts/fulfil.js probe [--counts]   check the token, which models/fields this instance has (and row counts)
//   node scripts/fulfil.js backfill           run the sync until every model has finished its backfill, then the nightly job
//   node scripts/fulfil.js sync|nightly|weekly   run one job (up to 4 minutes)
//   node scripts/fulfil.js status             show sync progress
import './env.js';
import { migrate, closePool } from '../src/finance/db.js';
import { runSync, runNightly, runWeekly, syncStatus, backfillFrom } from '../src/finance/sync.js';
import { MODELS, backfillDomains, fieldsOf } from '../src/finance/models.js';
import { FulfilClient } from '../src/finance/fulfil.js';
import { financeKey, safeError } from '../src/finance/secure.js';

const [cmd = 'status', ...flags] = process.argv.slice(2);

function table(rows) {
  for (const r of rows) console.log(Object.values(r).map((v) => String(v ?? '')).join('  |  '));
}

async function printStatus() {
  const s = await syncStatus();
  table(s.models.map((m) => ({ model: m.model.padEnd(16), phase: m.phase.padEnd(11), rows: String(m.rows_total).padStart(8), ok: m.last_success_at ? new Date(m.last_success_at).toISOString() : '-', err: m.last_error ? 'ERROR: ' + m.last_error : '' })));
}

async function main() {
  switch (cmd) {
    case 'migrate':
      await migrate();
      console.log('Schema "valley" is up to date.');
      break;
    case 'probe': {
      const f = new FulfilClient();
      const counts = flags.includes('--counts');
      console.log(`Probing Fulfil (backfill from ${backfillFrom()})…`);
      for (const spec of MODELS) {
        try {
          const ctx = spec.ref ? { active_test: false } : undefined;
          const bad = await f.invalidFields(spec.model, fieldsOf(spec).concat(['create_date', 'write_date']), ctx);
          let n = '';
          if (counts) {
            for (const dom of backfillDomains(spec, backfillFrom())) {
              try { n = String(await f.searchCount(spec.model, dom, ctx)); break; } catch (e) { n = `count failed (${safeError(e)})`; }
            }
          }
          console.log(`ok   ${spec.model.padEnd(28)} ${bad.length ? 'missing fields: ' + bad.join(', ') : 'all fields'} ${n ? '· ' + n + ' to backfill' : ''}`);
        } catch (e) {
          console.log(`${spec.optional ? 'skip' : 'FAIL'} ${spec.model.padEnd(28)} ${safeError(e)}`);
        }
      }
      console.log(`Auth header that worked: ${f.authMode === 'bearer' ? 'Authorization: Bearer' : 'X-API-KEY'} · ${f.calls} requests`);
      break;
    }
    case 'backfill': {
      financeKey();
      await migrate();
      for (let round = 1; ; round++) {
        const r = await runSync({ deadline: Date.now() + 10 * 60e3 });
        const s = await syncStatus();
        const left = s.models.filter((m) => m.phase === 'backfill');
        const errs = s.models.filter((m) => m.last_error && m.phase !== 'unavailable');
        console.log(`round ${round}: ${r.skipped || (r.ok ? 'ok' : 'with errors')} · ${left.length} models still backfilling${errs.length ? ' · errors: ' + errs.map((m) => m.model).join(', ') : ''}`);
        if (!left.length) break;
        if (errs.length && left.every((m) => m.last_error)) throw new Error('Every remaining model is failing; see status.');
      }
      console.log('Backfill done; running the nightly job (balances, inventory, aging)…');
      const n = await runNightly({ deadline: Date.now() + 30 * 60e3 });
      console.log(`nightly: ${n.ok ? 'ok' : 'with errors: ' + (n.failed || []).join(', ')}`);
      await printStatus();
      break;
    }
    case 'sync':
    case 'nightly':
    case 'weekly': {
      financeKey();
      const fn = { sync: runSync, nightly: runNightly, weekly: runWeekly }[cmd];
      const r = await fn({ deadline: Date.now() + 240e3 });
      console.log(`${cmd}: ${r.skipped || (r.ok ? 'ok' : 'with errors: ' + [r.error, ...(r.failed || [])].filter(Boolean).join(', '))}`);
      break;
    }
    case 'status':
      await printStatus();
      break;
    default:
      console.log('Usage: node scripts/fulfil.js migrate | probe [--counts] | backfill | sync | nightly | weekly | status');
      process.exitCode = 2;
  }
}

main().catch((e) => { console.error(`Failed: ${safeError(e)}`); process.exitCode = 1; }).finally(closePool);
