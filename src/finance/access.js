// Who may see Valley data.
//   - admins (Josh) see everything;
//   - people with the "finance" permission (Steve) see all of Valley's data;
//   - agent accounts (Fred, Valley Agent) are read-only service logins that ONLY see the Valley tools: no personal
//     data, no writes, no sources or agent keys of their own.
import { HttpError } from '../http.js';

export const FINANCE = 'finance';

export const isAgentAccount = (user) => !!user && user.kind === 'agent';

export function hasFinance(user) {
  if (!user || user.disabled_at) return false;
  return user.role === 'admin' || (Array.isArray(user.permissions) && user.permissions.includes(FINANCE));
}

export function requireFinance(user) {
  if (!hasFinance(user)) throw new HttpError(403, 'Valley data is only available to people with finance access.');
}

// Personal-dashboard features that agent accounts must never use.
export function requirePerson(user) {
  if (isAgentAccount(user)) throw new HttpError(403, 'Agent accounts are read-only and only see Valley data.');
}
