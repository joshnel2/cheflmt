// The agent's tools, served over MCP and always bound to ONE user.
// Claude does the thinking on its side and writes results back with save_brief / flag_email / add_todo.
// Outbound actions (send, accept, decline, archive) only ever create approvals.
import * as data from './data.js';
import { HttpError } from './http.js';
import { FINANCE_TOOLS } from './finance/tools.js';
import { hasFinance, isAgentAccount } from './finance/access.js';
import { sourceStatus } from './sources.js';

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });

export const TOOLS = [
  {
    name: 'search',
    description: "Search everything ingested for this person: email, texts, voicemail, LinkedIn, calendar, contacts, meetings, news, reminders, files, notes and to-dos. Returns one list, each result labeled with its source and whether it's work or personal.",
    input_schema: obj({
      query: str('Words to search for. Supports quotes and -exclusions.'),
      kind: { type: 'string', description: 'Optional filter: email, message (iMessage/SMS/Teams), voicemail, linkedin, event, meeting, contact, news, reminder, travel, note, doc, file, metric, account, inventory, deduction' },
      scope: { type: 'string', enum: ['work', 'personal'], description: 'Optional: only work or only personal items.' },
      limit: int('Max results (default 20, max 100).'),
    }, ['query']),
    readOnly: true,
    run: (u, a) => data.search(u, a.query, a),
  },
  {
    name: 'get_item',
    description: 'Read one ingested item in full (an email, event, contact, meeting, etc.) by its id from search results.',
    input_schema: obj({ id: int('Item id') }, ['id']),
    readOnly: true,
    run: (u, a) => data.getItem(u, a.id),
  },
  {
    name: 'today_at_a_glance',
    description: 'Next meeting, number of priority unread emails, reminders due today, events today and approvals waiting.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.glance(u),
  },
  {
    name: 'get_brief',
    description: "Read the person's morning brief (default: latest). Has a short spoken version and a detailed version. Also works for the Friday weekly review (kind=weekly) and the retail sales summary (kind=sales_weekly).",
    input_schema: obj({
      kind: { type: 'string', enum: ['morning', 'weekly', 'sales_weekly', 'pulse', 'meeting_prep'] },
      date: str('Optional YYYY-MM-DD'),
    }),
    readOnly: true,
    run: async (u, a) => {
      const kind = a.kind || 'morning';
      const b = a.date ? await data.briefFor(u, kind, a.date) : await data.latestBrief(u, kind);
      return b || { message: 'No brief yet. Briefs are written each morning before 7am once data is flowing.' };
    },
  },
  {
    name: 'priority_inbox',
    description: 'Emails flagged as needing the person, with a one-line summary, why, and a suggested draft reply.',
    input_schema: obj({ limit: int('Max items (default 15).') }),
    readOnly: true,
    run: (u, a) => data.priorityInbox(u, a.limit),
  },
  {
    name: 'list_calendar',
    description: 'Work and personal calendar events in a time range (default: next 7 days), with overlaps marked in conflicts_with.',
    input_schema: obj({ from: str('ISO date/time start'), to: str('ISO date/time end') }),
    readOnly: true,
    run: (u, a) => data.calendar(u, a),
  },
  {
    name: 'list_messages',
    description: 'Recent email, texts, Teams/chat messages and voicemail across all of the person\'s accounts, newest first, labeled work or personal with their source.',
    input_schema: obj({
      kind: { type: 'string', enum: ['email', 'message', 'voicemail', 'linkedin'], description: 'Optional: only one kind (message = iMessage, SMS and Teams chats)' },
      scope: { type: 'string', enum: ['work', 'personal'] },
      unread_only: { type: 'boolean' },
      limit: int('Max (default 40, max 200)'),
    }),
    readOnly: true,
    run: (u, a) => data.messages(u, { kind: a.kind, scope: a.scope, unread: a.unread_only, limit: a.limit }),
  },
  {
    name: 'list_contacts',
    description: "The person's contacts (Apple, Outlook, Gmail), optionally filtered by name, email, company or group. Archived contacts are hidden unless include_archived is true.",
    input_schema: obj({ query: str('Optional name, email, company or group'), limit: int('Max (default 100)'), include_archived: { type: 'boolean', description: 'Also list archived contacts (marked with archived_at).' } }),
    readOnly: true,
    run: (u, a) => data.contacts(u, a),
  },
  {
    name: 'list_source_status',
    description: "Every source feeding this person's Communication Central (Outlook, Gmail, iMessage, news...) with its status (waiting, healthy, error, paused), last push, item count and last error, plus which accounts are connected on the Connect page. Read-only; never includes credentials.",
    input_schema: obj({}),
    readOnly: true,
    run: (u) => sourceStatus(u.user),
  },
  {
    name: 'personal_and_family',
    description: 'Upcoming personal items: family calendars, travel, events and home items. Private to this person.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.family(u),
  },
  {
    name: 'key_accounts',
    description: 'Status notes for the person\'s key accounts, plus (for people with Valley access) what Valley Food Storage sold each one, from Fulfil.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.keyAccounts(u),
  },
  {
    name: 'business_metrics',
    description: 'All business numbers on the dashboard: metric series (including Valley Food Storage revenue, orders, margin, cash, receivables, payables and inventory synced from Fulfil, for people with Valley access), cold-storage inventory, open deductions, and a Valley summary. For detail use the valley_* tools.',
    input_schema: obj({}),
    readOnly: true,
    run: async (u) => {
      const { valleyForTools } = await import('./finance/bridge.js').catch(() => ({ valleyForTools: async () => null }));
      return { metrics: await data.metrics(u), inventory: await data.inventory(u), deductions: await data.deductions(u), valley: await valleyForTools(u.user) };
    },
  },
  {
    name: 'list_todos',
    description: "The person's one to-do list: to-dos they added, meeting action items and reminders mirrored from their sources, each with due date, scope (work/personal) and source.",
    input_schema: obj({ include_done: { type: 'boolean' } }),
    readOnly: true,
    run: (u, a) => data.listTodos(u, { includeDone: !!a.include_done }),
  },
  {
    name: 'add_todo',
    description: 'Add a to-do or reminder for the person. This only changes their own list, so it does not need approval.',
    input_schema: obj({
      title: str('What to do'),
      due_at: str('Optional due date/time, ISO 8601'),
      notes: str('Optional details'),
      scope: { type: 'string', enum: ['work', 'personal'] },
      item_id: int('Optional: the email or meeting this came from (links it on the dashboard)'),
    }, ['title']),
    run: (u, a, ctx) => data.addTodo(u, { ...a, source: a.item_id ? 'claude' : ctx.via }, ctx.via),
  },
  {
    name: 'list_untriaged_email',
    description: 'Inbound emails from the last 7 days that have not been triaged yet, with their text. Use this for the priority-inbox routine: flag the ones that need the person with flag_email, add to-dos with add_todo, then mark_triaged the rest.',
    input_schema: obj({ limit: int('Max emails (default 25, max 50)') }),
    readOnly: true,
    run: (u, a) => data.untriagedEmails(u, a.limit),
  },
  {
    name: 'flag_email',
    description: 'Put an email in the person\'s priority inbox with a one-line summary, why it needs them, a 0-100 priority score and an optional draft reply. This only updates their dashboard; the draft is never sent.',
    input_schema: obj({
      item_id: int('Email id'),
      summary: str('One line, under 20 words'),
      reason: str('Why it needs them, under 15 words'),
      draft_reply: str('Optional short reply in their voice'),
      score: int('0-100 priority'),
    }, ['item_id', 'summary']),
    run: (u, a, ctx) => data.flagItem(u, a, ctx.via),
  },
  {
    name: 'mark_triaged',
    description: 'Mark emails as looked at so they are not triaged again (use for the ones that do not need the person).',
    input_schema: obj({ item_ids: { type: 'array', items: { type: 'integer' }, description: 'Email ids' } }, ['item_ids']),
    run: (u, a) => data.markTriaged(u, a.item_ids),
  },
  {
    name: 'save_brief',
    description: 'Save the morning brief (or Friday weekly review, or Monday retail sales summary) to the person\'s dashboard. Include a 2-3 sentence spoken version and the full markdown. Reference item ids as #123 in the markdown so they become links. Saving again the same day replaces it.',
    input_schema: obj({
      kind: { type: 'string', enum: ['morning', 'weekly', 'sales_weekly', 'pulse', 'meeting_prep'] },
      spoken: str('Two or three sentences to say out loud'),
      markdown: str('The full brief in Markdown'),
      date: str('Optional YYYY-MM-DD (default: today in their timezone)'),
      based_on_ids: { type: 'array', items: { type: 'integer' }, description: 'Ids of the items the brief was based on' },
    }, ['markdown']),
    run: (u, a, ctx) => data.saveBrief(u, a, ctx.via),
  },
  {
    name: 'complete_todo',
    description: 'Mark one of the person\'s to-dos done.',
    input_schema: obj({ id: int('To-do id') }, ['id']),
    run: (u, a) => data.updateTodo(u, a.id, { done: true }),
  },
  {
    name: 'meetings_follow_up',
    description: 'Recent meetings with their summaries and action items.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.meetings(u),
  },
  {
    name: 'waiting_on',
    description: 'Emails the person sent more than 2 days ago that have had no reply.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.waitingOn(u),
  },
  {
    name: 'list_files',
    description: 'Files the person uploaded or agents ingested.',
    input_schema: obj({ limit: int('Max files') }),
    readOnly: true,
    run: (u, a) => data.listFiles(u, a.limit),
  },
  {
    name: 'read_file',
    description: 'Read the extracted text of one file by id.',
    input_schema: obj({ id: int('File id') }, ['id']),
    readOnly: true,
    run: (u, a) => data.readFileText(u, a.id),
  },
  {
    name: 'draft_reply',
    description: 'Draft an email reply (or a new email) for the person. It is NOT sent: it goes into their approvals queue, and is sent only after they approve it on the dashboard.',
    input_schema: obj({
      item_id: int('Id of the email being replied to (omit for a new email)'),
      to: { type: 'array', items: { type: 'string' }, description: 'Recipients (required for a new email)' },
      subject: str('Subject line'),
      body: str('The full draft text'),
      connector: str('For a new email: which account to send from (connector slug, e.g. outlook-work)'),
    }, ['body']),
    run: async (u, a, ctx) => {
      let subject = a.subject;
      if (a.item_id) {
        const it = await data.getItem(u, a.item_id);
        subject = subject || `Re: ${it.title}`;
      } else if (!a.to || !a.to.length) throw new HttpError(400, 'A new email needs at least one recipient.');
      return data.createApproval(u, {
        action_type: a.item_id ? 'reply_email' : 'send_email',
        title: `${a.item_id ? 'Reply' : 'Email'}: ${subject || '(no subject)'}`,
        detail: a.body,
        payload: { to: a.to || null, subject, body: a.body, connector: a.connector || null },
        item_id: a.item_id || null,
      }, ctx.via);
    },
  },
  {
    name: 'propose_calendar_action',
    description: 'Propose booking, moving, cancelling, accepting or declining a meeting (e.g. "Book 30 minutes with Grant Thursday", "Move my 2:00 to tomorrow"). Check list_calendar for free time first. Goes to the approvals queue; nothing happens until the person approves.',
    input_schema: obj({
      action: { type: 'string', enum: ['create_event', 'move_event', 'cancel_event', 'accept_event', 'decline_event'] },
      item_id: int('The existing event id (for move, cancel, accept, decline)'),
      title: str('Event title (for create)'),
      starts_at: str('ISO start (new time for create or move)'),
      ends_at: str('ISO end (new time for create or move)'),
      attendees: { type: 'array', items: { type: 'string' }, description: 'Emails to invite (for create)' },
      message: str('Optional note to attendees'),
      connector: str('Which calendar (source id) for create, e.g. outlook-work'),
    }, ['action']),
    run: async (u, a, ctx) => {
      let title = a.title;
      if (a.action !== 'create_event') {
        if (!a.item_id) throw new HttpError(400, 'item_id is required for that action.');
        const ev = await data.getItem(u, a.item_id);
        title = ev.title;
      } else if (!a.starts_at) throw new HttpError(400, 'starts_at is required to book a meeting.');
      if (a.action === 'move_event' && !a.starts_at) throw new HttpError(400, 'starts_at (the new time) is required to move a meeting.');
      const verb = { accept_event: 'Accept', decline_event: 'Decline', create_event: 'Book', move_event: 'Move', cancel_event: 'Cancel' }[a.action];
      const when = a.starts_at ? ` → ${a.starts_at}` : '';
      return data.createApproval(u, {
        action_type: a.action,
        title: `${verb}: ${title || 'meeting'}${a.action === 'move_event' || a.action === 'create_event' ? when : ''}`,
        detail: a.message || null,
        payload: { title, starts_at: a.starts_at || null, ends_at: a.ends_at || null, attendees: a.attendees || [], message: a.message || null, connector: a.connector || null },
        item_id: a.item_id || null,
      }, ctx.via);
    },
  },
  {
    name: 'propose_inbox_action',
    description: 'Inbox cleanup: propose junking an email (and blocking the sender) or unsubscribing from a mailing list. Goes to the approvals queue. To mark someone important, use set_vip instead (no approval needed).',
    input_schema: obj({
      action: { type: 'string', enum: ['junk_email', 'unsubscribe'] },
      item_id: int('The email id'),
      block_sender: { type: 'boolean', description: 'For junk: also block future mail from this sender (default true)' },
      reason: str('Optional short reason'),
    }, ['action', 'item_id']),
    run: async (u, a, ctx) => {
      const it = await data.getItem(u, a.item_id);
      const who = it.data?.from_email || it.author || 'sender';
      return data.createApproval(u, {
        action_type: a.action,
        title: a.action === 'junk_email' ? `Junk${a.block_sender === false ? '' : ' and block'}: ${who}` : `Unsubscribe: ${who}`,
        detail: a.reason || it.title,
        payload: { from: who, block_sender: a.block_sender !== false, subject: it.title },
        item_id: it.id,
      }, ctx.via);
    },
  },
  {
    name: 'draft_text',
    description: 'Draft a text message (iMessage/SMS). It is NOT sent: it goes to the approvals queue.',
    input_schema: obj({ to: str('Name or phone number'), body: str('The text'), item_id: int('Optional: the text being replied to') }, ['to', 'body']),
    run: (u, a, ctx) => data.createApproval(u, {
      action_type: 'send_text', title: `Text to ${a.to}`, detail: a.body, payload: { to: a.to, body: a.body, connector: 'imessage' }, item_id: a.item_id || null,
    }, ctx.via),
  },
  {
    name: 'save_items',
    description: 'Save items you read from the person\'s other accounts into their dashboard, so they show up in Messages, Calendar, Contacts, Projects, News and so on. Use the source\'s own id as external_id: saving the same external_id again updates it instead of duplicating, so it is safe to re-save. Kinds: email (data.direction in/out, unread, thread_id, from_email, to), message (texts, Teams chats: data.channel), voicemail, event (starts_at, ends_at; data.location, all_day, family_member), meeting (data.action_items [{title, owner, due}]), contact (data.email, phone, company, tags, last_interaction_at), project (status; data.owner, next_step, due), news (data.topic, url), decision (author = who decided), account (status; data.account), metric (data.name, value, unit), inventory, deduction, doc (text of a file on the Mac), linkedin, travel, reminder, home, note. Up to 500 per call.',
    input_schema: obj({
      source: str('Short id for where these came from, e.g. outlook-work, teams, gmail, yahoo, outlook-calendar, icloud-calendar, marlowe-family-calendar, apple-contacts, imessage, voicemail, linkedin, claude-meetings, fulfil, mac-files, news'),
      source_label: str('Friendly name for a new source, e.g. "Outlook (work)"'),
      scope: { type: 'string', enum: ['work', 'personal'], description: 'Default for items without their own scope' },
      items: {
        type: 'array',
        description: 'Items: { kind, external_id, title, body, author, occurred_at, starts_at, ends_at, status, scope, data, archived }',
        items: { type: 'object' },
      },
    }, ['source', 'items']),
    run: (u, a, ctx) => data.saveItems(u, a, ctx.via),
  },
  {
    name: 'set_vip',
    description: 'Add or remove VIPs (people whose messages always go to the top). Match by email address or name.',
    input_schema: obj({ add: { type: 'array', items: { type: 'string' } }, remove: { type: 'array', items: { type: 'string' } } }),
    run: (u, a) => data.setVip(u, a),
  },
  {
    name: 'set_windows',
    description: 'Change which windows show on the dashboard and their order (4-6 is best). Ids: brief, messages, priority, calendar, contacts, todos, meetings, approvals, waiting, accounts, metrics, family, files, projects, news, pulse, inventory, deductions, sales, rollout. Example: "replace Valley with Key accounts" = swap metrics for accounts.',
    input_schema: obj({ windows: { type: 'array', items: { type: 'string' } } }, ['windows']),
    run: (u, a) => data.setLayout(u, a.windows),
  },
  {
    name: 'list_projects',
    description: 'Open projects and initiatives (e.g. Le Caramel, jerky box) with status and next step.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.projects(u),
  },
  {
    name: 'industry_news',
    description: 'Saved industry and commodity news items.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.news(u),
  },
  {
    name: 'company_pulse',
    description: 'The latest Company Pulse digest and the decision log.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.pulse(u),
  },
  {
    name: 'take_approved_actions',
    description: 'Get the actions the person has APPROVED (send this reply, book this meeting, junk this, unsubscribe…) so you can carry them out with your own connectors. Each one returned is marked as in progress. After doing each, call report_action_result. Only ever act on what this returns.',
    input_schema: obj({}),
    run: (u) => data.claimApprovedActions(u),
  },
  {
    name: 'report_action_result',
    description: 'Report whether you carried out an approved action.',
    input_schema: obj({ id: int('Approval id'), ok: { type: 'boolean' }, detail: str('What happened, e.g. "Sent from Outlook"') }, ['id', 'ok']),
    run: (u, a) => data.reportActionResult(u, a.id, a.ok, a.detail),
  },
  {
    name: 'propose_contact_cleanup',
    description: 'Propose merging duplicate contacts or archiving inactive ones. Contacts are archived, never deleted, and only after the person approves.',
    input_schema: obj({
      action: { type: 'string', enum: ['merge_contacts', 'archive_contacts'] },
      keep_id: int('For merge: the contact to keep'),
      merge_ids: { type: 'array', items: { type: 'integer' }, description: 'For merge: duplicates to archive into keep_id' },
      contact_ids: { type: 'array', items: { type: 'integer' }, description: 'For archive: contacts to archive' },
      reason: str('Why'),
      tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags to add to the kept contact, e.g. YPO' },
    }, ['action', 'reason']),
    run: (u, a, ctx) => {
      const n = a.action === 'merge_contacts' ? (a.merge_ids || []).length : (a.contact_ids || []).length;
      if (!n) throw new HttpError(400, 'List the contacts to merge or archive.');
      if (a.action === 'merge_contacts' && !a.keep_id) throw new HttpError(400, 'keep_id is required for a merge.');
      return data.createApproval(u, {
        action_type: a.action,
        title: a.action === 'merge_contacts' ? `Merge ${n} duplicate contact(s)` : `Archive ${n} inactive contact(s)`,
        detail: a.reason,
        payload: { keep_id: a.keep_id || null, merge_ids: a.merge_ids || [], contact_ids: a.contact_ids || [], merged_fields: a.tags ? { tags: a.tags } : null },
      }, ctx.via);
    },
  },
  {
    name: 'list_approvals',
    description: 'Actions waiting for the person\'s OK (or recently decided ones).',
    input_schema: obj({ status: { type: 'string', enum: ['pending', 'approved', 'done', 'rejected', 'failed', 'all'] } }),
    readOnly: true,
    run: (u, a) => data.listApprovals(u, a.status || 'pending'),
  },
];

TOOLS.push(...FINANCE_TOOLS);

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// Which tools an account may see and call:
//   agent accounts (Fred, Valley Agent): only the read-only Valley tools;
//   people: their personal tools, plus the Valley tools if they have finance access.
export function toolsFor(user) {
  if (isAgentAccount(user)) return hasFinance(user) ? TOOLS.filter((t) => t.finance) : [];
  return TOOLS.filter((t) => !t.finance || hasFinance(user));
}

function allowed(user, tool) {
  if (isAgentAccount(user)) return !!tool.finance && hasFinance(user);
  return !tool.finance || hasFinance(user);
}

// Light validation against the schema: required fields, types, and no unknown fields.
function validate(tool, args) {
  const s = tool.input_schema;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new HttpError(400, 'Arguments must be an object.');
  for (const r of s.required || []) if (args[r] === undefined || args[r] === null || args[r] === '') throw new HttpError(400, `Missing ${r}.`);
  for (const [k, v] of Object.entries(args)) {
    const p = s.properties[k];
    if (!p) throw new HttpError(400, `Unknown argument ${k}.`);
    if (v == null) continue;
    if (p.type === 'integer' && !Number.isInteger(Number(v))) throw new HttpError(400, `${k} must be an integer.`);
    if (p.type === 'string' && typeof v !== 'string') throw new HttpError(400, `${k} must be text.`);
    if (p.type === 'array' && !Array.isArray(v)) throw new HttpError(400, `${k} must be a list.`);
    if (p.enum && !p.enum.includes(v)) throw new HttpError(400, `${k} must be one of ${p.enum.join(', ')}.`);
  }
}

export async function runTool(user, name, args = {}, ctx = { via: 'mcp' }) {
  const tool = BY_NAME.get(name);
  if (!tool || !allowed(user.user, tool)) throw new HttpError(404, `Unknown tool ${name}.`);
  validate(tool, args);
  return tool.run(user, args, ctx);
}

