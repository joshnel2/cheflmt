// The agent's tools, served over MCP and always bound to ONE user.
// Claude does the thinking on its side and writes results back with save_brief / flag_email / add_todo.
// Outbound actions (send, accept, decline, archive) only ever create approvals.
import * as data from './data.js';
import { HttpError } from './http.js';

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });

export const TOOLS = [
  {
    name: 'search',
    description: "Search everything ingested for this person: email, calendar, contacts, meetings, files, notes and to-dos. Returns one list, each result labeled with its source and whether it's work or personal.",
    input_schema: obj({
      query: str('Words to search for. Supports quotes and -exclusions.'),
      kind: { type: 'string', description: 'Optional filter: email, event, meeting, contact, message, metric, account, inventory, deduction, note, doc, file' },
      scope: { type: 'string', enum: ['work', 'personal'], description: 'Optional: only work or only personal items.' },
      limit: int('Max results (default 20, max 100).'),
    }, ['query']),
    readOnly: true,
    run: (u, a) => data.search(u.id, a.query, a),
  },
  {
    name: 'get_item',
    description: 'Read one ingested item in full (an email, event, contact, meeting, etc.) by its id from search results.',
    input_schema: obj({ id: int('Item id') }, ['id']),
    readOnly: true,
    run: (u, a) => data.getItem(u.id, a.id),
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
      kind: { type: 'string', enum: ['morning', 'weekly', 'sales_weekly'] },
      date: str('Optional YYYY-MM-DD'),
    }),
    readOnly: true,
    run: async (u, a) => {
      const kind = a.kind || 'morning';
      const b = a.date ? await data.briefFor(u.id, kind, a.date) : await data.latestBrief(u.id, kind);
      return b || { message: 'No brief yet. Briefs are written each morning before 7am once data is flowing.' };
    },
  },
  {
    name: 'priority_inbox',
    description: 'Emails flagged as needing the person, with a one-line summary, why, and a suggested draft reply.',
    input_schema: obj({ limit: int('Max items (default 15).') }),
    readOnly: true,
    run: (u, a) => data.priorityInbox(u.id, a.limit),
  },
  {
    name: 'list_calendar',
    description: 'Work and personal calendar events in a time range (default: next 7 days), with overlaps marked in conflicts_with.',
    input_schema: obj({ from: str('ISO date/time start'), to: str('ISO date/time end') }),
    readOnly: true,
    run: (u, a) => data.calendar(u.id, a),
  },
  {
    name: 'list_messages',
    description: 'Recent email, texts, Teams/chat messages and voicemail across all of the person\'s accounts, newest first, labeled work or personal with their source.',
    input_schema: obj({
      kind: { type: 'string', enum: ['email', 'message', 'voicemail'], description: 'Optional: only one kind' },
      scope: { type: 'string', enum: ['work', 'personal'] },
      unread_only: { type: 'boolean' },
      limit: int('Max (default 40, max 200)'),
    }),
    readOnly: true,
    run: (u, a) => data.messages(u.id, { kind: a.kind, scope: a.scope, unread: a.unread_only, limit: a.limit }),
  },
  {
    name: 'list_contacts',
    description: "The person's contacts (Apple, Outlook, Gmail), optionally filtered by name, email or company.",
    input_schema: obj({ query: str('Optional name, email or company'), limit: int('Max (default 100)') }),
    readOnly: true,
    run: (u, a) => data.contacts(u.id, a),
  },
  {
    name: 'personal_and_family',
    description: 'Upcoming personal items: family calendars, travel, events and home items. Private to this person.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.family(u.id),
  },
  {
    name: 'key_accounts',
    description: 'Status notes for the person\'s key accounts.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.keyAccounts(u),
  },
  {
    name: 'business_metrics',
    description: 'Business metrics series pushed by agents (e.g. Fulfil for Valley Food Storage), plus cold-storage inventory and open deductions.',
    input_schema: obj({}),
    readOnly: true,
    run: async (u) => ({ metrics: await data.metrics(u.id), inventory: await data.inventory(u.id), deductions: await data.deductions(u.id) }),
  },
  {
    name: 'list_todos',
    description: "The person's open to-dos and reminders with due dates.",
    input_schema: obj({ include_done: { type: 'boolean' } }),
    readOnly: true,
    run: (u, a) => data.listTodos(u.id, { includeDone: !!a.include_done }),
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
    run: (u, a, ctx) => data.addTodo(u.id, { ...a, source: a.item_id ? 'claude' : ctx.via }, [ctx.via, u.id]),
  },
  {
    name: 'list_untriaged_email',
    description: 'Inbound emails from the last 7 days that have not been triaged yet, with their text. Use this for the priority-inbox routine: flag the ones that need the person with flag_email, add to-dos with add_todo, then mark_triaged the rest.',
    input_schema: obj({ limit: int('Max emails (default 25, max 50)') }),
    readOnly: true,
    run: (u, a) => data.untriagedEmails(u.id, a.limit),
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
    run: (u, a, ctx) => data.flagItem(u.id, a, [ctx.via, u.id]),
  },
  {
    name: 'mark_triaged',
    description: 'Mark emails as looked at so they are not triaged again (use for the ones that do not need the person).',
    input_schema: obj({ item_ids: { type: 'array', items: { type: 'integer' }, description: 'Email ids' } }, ['item_ids']),
    run: (u, a) => data.markTriaged(u.id, a.item_ids),
  },
  {
    name: 'save_brief',
    description: 'Save the morning brief (or Friday weekly review, or Monday retail sales summary) to the person\'s dashboard. Include a 2-3 sentence spoken version and the full markdown. Reference item ids as #123 in the markdown so they become links. Saving again the same day replaces it.',
    input_schema: obj({
      kind: { type: 'string', enum: ['morning', 'weekly', 'sales_weekly'] },
      spoken: str('Two or three sentences to say out loud'),
      markdown: str('The full brief in Markdown'),
      date: str('Optional YYYY-MM-DD (default: today in their timezone)'),
      based_on_ids: { type: 'array', items: { type: 'integer' }, description: 'Ids of the items the brief was based on' },
    }, ['markdown']),
    run: (u, a, ctx) => data.saveBrief(u, a, [ctx.via, u.id]),
  },
  {
    name: 'complete_todo',
    description: 'Mark one of the person\'s to-dos done.',
    input_schema: obj({ id: int('To-do id') }, ['id']),
    run: (u, a) => data.updateTodo(u.id, a.id, { done: true }),
  },
  {
    name: 'meetings_follow_up',
    description: 'Recent meetings with their summaries and action items.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.meetings(u.id),
  },
  {
    name: 'waiting_on',
    description: 'Emails the person sent more than 2 days ago that have had no reply.',
    input_schema: obj({}),
    readOnly: true,
    run: (u) => data.waitingOn(u.id),
  },
  {
    name: 'list_files',
    description: 'Files the person uploaded or agents ingested.',
    input_schema: obj({ limit: int('Max files') }),
    readOnly: true,
    run: (u, a) => data.listFiles(u.id, a.limit),
  },
  {
    name: 'read_file',
    description: 'Read the extracted text of one file by id.',
    input_schema: obj({ id: int('File id') }, ['id']),
    readOnly: true,
    run: (u, a) => data.readFileText(u.id, a.id),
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
        const it = await data.getItem(u.id, a.item_id);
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
    description: 'Propose accepting, declining or creating a calendar event. Goes to the approvals queue; nothing happens until the person approves.',
    input_schema: obj({
      action: { type: 'string', enum: ['accept_event', 'decline_event', 'create_event'] },
      item_id: int('Event id for accept/decline'),
      title: str('Event title (for create)'),
      starts_at: str('ISO start (for create)'),
      ends_at: str('ISO end (for create)'),
      message: str('Optional note to include'),
      connector: str('Which calendar (connector slug) for create'),
    }, ['action']),
    run: async (u, a, ctx) => {
      let title = a.title;
      if (a.action !== 'create_event') {
        if (!a.item_id) throw new HttpError(400, 'item_id is required to accept or decline.');
        const ev = await data.getItem(u.id, a.item_id);
        title = ev.title;
      }
      const verb = { accept_event: 'Accept', decline_event: 'Decline', create_event: 'Create' }[a.action];
      return data.createApproval(u, {
        action_type: a.action,
        title: `${verb}: ${title || 'event'}`,
        detail: a.message || null,
        payload: { title, starts_at: a.starts_at || null, ends_at: a.ends_at || null, message: a.message || null, connector: a.connector || null },
        item_id: a.item_id || null,
      }, ctx.via);
    },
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
    run: (u, a) => data.listApprovals(u.id, a.status || 'pending'),
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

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
  if (!tool) throw new HttpError(404, `Unknown tool ${name}.`);
  validate(tool, args);
  return tool.run(user, args, ctx);
}

