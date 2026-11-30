import './env.js';
import { migrate, closeDb } from '../src/db.js';

await migrate();
console.log('Database schema is up to date.');
await closeDb();
