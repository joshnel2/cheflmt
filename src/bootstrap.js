// First start: create the organization, the integration-plan catalog and the first two accounts.
// Only one-way password hashes live here; the passwords themselves were handed over privately.
// Each person's encryption keys are made from their password the first time they sign in.
import { one } from './db.js';
import { ensureOrg, onboardUser, addConnector } from './users.js';
import { PERSONAL_SOURCES } from './catalog.js';
import { STEVEN_ACCOUNTS } from './template.js';

const FIRST_ACCOUNTS = [
  {
    email: 'josh', name: 'Josh Nelson', role: 'admin', agentName: 'Fred',
    passwordHash: 'pbkdf2-sha256$210000$aM7FijL+DRY6YoMnEIKvXw==$pd/LadItqt0PgtBZznX5p9SljaI8+inkrN9y/OqYWIY=',
  },
  {
    email: 'steven', name: 'Steven Marlowe', role: 'user', agentName: 'Fred',
    passwordHash: 'pbkdf2-sha256$210000$zDATrtb866EG3slC1sKTtQ==$VMYZLElR9KgT72HHk4IvTFG11g6BB842SKMtmTtkPLs=',
    keyAccounts: STEVEN_ACCOUNTS,
    layout: ['brief', 'messages', 'calendar', 'priority', 'todos', 'approvals'],
    sources: PERSONAL_SOURCES,
  },
];

let done = null;

export function bootstrap() {
  if (!done) done = run().catch((e) => { done = null; throw e; });
  return done;
}

async function run() {
  const org = await ensureOrg();
  const made = [];
  for (const a of FIRST_ACCOUNTS) {
    if (await one('SELECT id FROM users WHERE email = $1', [a.email])) continue;
    const user = await onboardUser({ orgId: org.id, ...a });
    for (const s of a.sources || []) await addConnector(user.id, s).catch(() => {});
    made.push(a.email);
  }
  return { created: made };
}
