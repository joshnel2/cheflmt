// Prompts each person schedules in Claude (scheduled tasks), with their dashboard connector turned on
// alongside their other connectors (Microsoft 365, Gmail, Google Calendar, Claude Meetings) and,
// (Fulfil is no longer read by Claude: the server syncs Valley's Fulfil data itself; see src/finance.)
// on the Mac, the Claude desktop app (Calendar, Contacts, Messages, Mail, files).
// Claude reads the sources, then writes everything back to the dashboard through the MCP tools.

import { hasFinance } from './finance/access.js';

export function routines(user) {
  const a = user.agent_name;
  const first = user.name.split(' ')[0];
  const accounts = (user.settings?.key_accounts || []).join(', ') || 'their key accounts';
  const valley = hasFinance(user)
    ? ` Add a short "Valley Food Storage" section from valley_overview (and valley_receivables if anything is over 60 days): revenue and orders vs last month, cash-relevant AR/AP, inventory, and anything unusual; say when the data last synced.`
    : '';
  const rules = `Never send, accept, decline, junk, unsubscribe or delete anything yourself unless take_approved_actions gave it to you.`;
  return [
    {
      id: 'sync',
      title: 'Sync my accounts',
      when: 'Every hour',
      prompt:
        `You are ${a}. Using my ${a} connector together with my other connectors, bring my dashboard up to date. ` +
        `For each source below, read what is new or changed since the last sync (look back 2 hours; it is safe to re-save, external_id prevents duplicates) and save it with save_items, using the source id shown: ` +
        `Outlook email (outlook-work), Teams chats (teams), Outlook calendar (outlook-calendar), Gmail including forwarded Yahoo mail (gmail), Google Calendar (google-calendar), ` +
        `Claude Meetings summaries with action items (claude-meetings); ` +
        `and if this computer is my Mac with the Claude app: Mac Calendar iCloud events (icloud-calendar) and the shared Marlowe Family calendar (marlowe-family-calendar), Messages texts (imessage), Contacts (apple-contacts), ` +
        `voicemail transcripts that arrive by email (voicemail), LinkedIn notification emails as kind linkedin (linkedin). ` +
        `Mail that Yahoo forwarded into Gmail is saved with source yahoo (not gmail), so it stays labeled as Yahoo. ` +
        `Use kind email/message/event/meeting/contact/metric, the source's own message or event id as external_id, data.direction "out" for mail I sent, data.unread, data.thread_id and data.from_email; ` +
        `events carry data.calendar_name, data.location, data.attendees and data.all_day; texts carry data.direction, data.thread_id, data.from_handle, data.is_group and data.service. Label personal sources scope personal. ` +
        `Then: list_untriaged_email; flag_email the ones that truly need ${first} (with a short draft reply), add_todo for clear asks (with item_id), mark_triaged the rest. ` +
        `Finally call take_approved_actions and carry out each approved action with my connectors (send the reply, book or move the meeting, junk or unsubscribe), then report_action_result. ${rules} ` +
        `Reply with one line: what you saved and flagged.`,
    },
    {
      id: 'morning',
      title: 'Morning brief',
      when: `Every day at 6:00am (${user.timezone})`,
      prompt:
        `Using the ${a} connector: run the sync first if it hasn't run in the last hour. Then gather today: today_at_a_glance, list_calendar for today and tomorrow, priority_inbox, list_messages (unread), ` +
        `list_todos, waiting_on, meetings_follow_up, key_accounts, list_projects, business_metrics and list_approvals. ` +
        `Write ${first}'s morning brief and save it with save_brief (kind "morning"): a 2-3 sentence spoken version, then markdown with what matters most today, schedule (call out conflicts), ` +
        `emails that need them (VIPs first), to-dos due, waiting-on, key accounts (${accounts}), and anything waiting for approval. Label personal items. Reference items as #id.${valley}`,
    },
    {
      id: 'meeting_prep',
      title: 'Meeting prep cards',
      when: 'Every weekday at 7:00am',
      prompt:
        `Using the ${a} connector: for each of today's meetings from list_calendar, search for recent emails, notes, files and meeting history with the attendees and topic. ` +
        `Save one prep note per meeting with save_brief (kind "meeting_prep") in markdown: who, why, what's open, what to ask. After each meeting, add its action items with add_todo.`,
    },
    {
      id: 'pulse',
      title: 'Company Pulse',
      when: 'Weekdays at 4:30pm',
      prompt:
        `Using my ${a} and Microsoft 365 connectors: read today's company email, Teams and meeting summaries I have access to. ` +
        `Save decisions you find with save_items (kind decision, source "pulse", author = who decided, occurred_at = when). ` +
        `Then save_brief (kind "pulse"): by team and by account (${accounts}): what moved, what's stuck, what needs ${first}; ` +
        `early warnings on words like late shipment, recall, short, price increase, cancel, complaint. Also update key accounts with save_items (kind account, data.account, status, body = last contact and open issues).`,
    },
    {
      id: 'news',
      title: 'Industry news',
      when: 'Every day at 6:30am',
      prompt:
        `Search the web for today's pork and beef prices, news on competitors and customers (Nathan's, Smithfield, Monogram, Fillo Factory), and food-industry headlines. ` +
        `Save the 5-10 most relevant with save_items (source "news", kind news, title, body = 2-sentence summary, data.topic, data.url, external_id = the url). ` +
        `A server job also saves headlines from public feeds on weekday mornings with the same source and external_id (the url), so re-saving a story improves its summary instead of duplicating it.`,
    },
    {
      id: 'weekly',
      title: 'Friday weekly review',
      when: 'Fridays at 3:00pm',
      prompt:
        `Using the ${a} connector: review ${first}'s week with search, list_calendar (this week and next), list_todos, waiting_on, list_projects, meetings_follow_up and priority_inbox. ` +
        `Save a weekly review with save_brief (kind "weekly"): what got done, what slipped, what's waiting on others, key accounts, projects, and the top 3 priorities for next week. ` +
        `Also list newsletters ${first} never opens and propose unsubscribing with propose_inbox_action.`,
    },
    {
      id: 'cleanup',
      title: 'Contact cleanup (monthly)',
      when: 'First Monday of the month',
      prompt:
        `Using the ${a} connector: list_contacts and look for duplicates across Apple, Outlook and Gmail, bad entries, people not contacted in 3+ years (check email and calendar history), and YPO members. ` +
        `Propose merges and archives with propose_contact_cleanup (archived, never deleted, only after ${first} approves); tag YPO contacts. Add new people from recent email signatures with save_items (kind contact).`,
    },
  ];
}
