// Usage: npm run create-user -- --email jonathan@cheflmt.com --name "Jonathan" --agent "Ava" [--admin] [--tz America/Chicago]
// Prints a one-time password. (Admins can also add people from the Admin page.)
import './env.js';
import crypto from 'node:crypto';
import { closeDb } from '../src/db.js';
import { ensureOrg, onboardUser } from '../src/users.js';

const args = process.argv.slice(2);
const get = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const email = get('--email');
const name = get('--name');
if (!email || !name) {
  console.error('Usage: npm run create-user -- --email person@company.com --name "Full Name" [--agent Fred] [--tz America/New_York] [--admin]');
  process.exit(1);
}
const org = await ensureOrg();
const password = crypto.randomBytes(12).toString('base64url');
const user = await onboardUser({
  orgId: org.id, email, name, password, agentName: get('--agent') || 'Fred', timezone: get('--tz'), role: args.includes('--admin') ? 'admin' : 'user',
});
console.log(`Created ${user.role} ${user.email} (id ${user.id}). One-time password: ${password}`);
await closeDb();
