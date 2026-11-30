// Creates the organization, the integration-plan catalog and the first accounts (same as on first start).
// Safe to re-run.
import './env.js';
import { migrate, closeDb } from '../src/db.js';
import { bootstrap } from '../src/bootstrap.js';

await migrate();
const r = await bootstrap();
console.log(r.created.length ? `Created: ${r.created.join(', ')}` : 'Accounts already exist; nothing to do.');
await closeDb();
