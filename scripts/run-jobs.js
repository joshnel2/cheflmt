// Run the daily housekeeping job now. Usage: npm run run-jobs [-- --user 2]
import './env.js';
import { closeDb } from '../src/db.js';
import { runDaily } from '../src/jobs.js';

const args = process.argv.slice(2);
const i = args.indexOf('--user');
const report = await runDaily({ onlyUserId: i >= 0 ? Number(args[i + 1]) : null });
console.log(JSON.stringify(report, null, 2));
await closeDb();
