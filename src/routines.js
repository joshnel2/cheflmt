// Prompts each person schedules in Claude (Claude app → scheduled tasks), using their Communication Central connector.
// Claude does the thinking on its side and writes results back through the MCP tools.

export function routines(user) {
  const a = user.agent_name;
  const first = user.name.split(' ')[0];
  return [
    {
      id: 'morning',
      title: 'Morning brief',
      when: `Every day at 6:00am (${user.timezone})`,
      prompt:
        `Using the ${a} connector: first triage new email — call list_untriaged_email; for each email that truly needs ${first} ` +
        `(decisions, customers, key accounts, family, money, deadlines, direct questions) call flag_email with a one-line summary, ` +
        `the reason, a 0-100 score and a short draft reply; add_todo (with item_id) for any clear asks; then mark_triaged the rest. ` +
        `Then gather today: today_at_a_glance, list_calendar for today and tomorrow, priority_inbox, list_todos, waiting_on, ` +
        `meetings_follow_up and list_approvals. Write ${first}'s morning brief and save it with save_brief (kind "morning"): ` +
        `a 2-3 sentence spoken version, then markdown with what matters most today, schedule (call out conflicts), emails that need them, ` +
        `to-dos due, waiting-on, key accounts and anything waiting for approval. Label personal items. Reference items as #id. ` +
        `Never send anything; drafts go through draft_reply, which only queues an approval.`,
    },
    {
      id: 'triage',
      title: 'Inbox triage (during the day)',
      when: 'Every 2 hours, 8am-6pm on weekdays',
      prompt:
        `Using the ${a} connector: call list_untriaged_email. For each email that truly needs ${first}, call flag_email ` +
        `(one-line summary, reason, 0-100 score, short draft reply in their voice). Add to-dos with add_todo (with item_id) for clear asks. ` +
        `Then call mark_triaged for every remaining email you looked at. Do not send anything. Reply with one line: how many you flagged.`,
    },
    {
      id: 'weekly',
      title: 'Friday weekly review',
      when: 'Fridays at 3:00pm',
      prompt:
        `Using the ${a} connector: review ${first}'s week with search, list_calendar (this week and next), list_todos, waiting_on, ` +
        `meetings_follow_up and priority_inbox. Save a weekly review with save_brief (kind "weekly"): what happened, what's still open, ` +
        `what's waiting on others, key accounts, and the top 3 priorities for next week.`,
    },
    {
      id: 'cleanup',
      title: 'Contact cleanup (monthly)',
      when: 'First Monday of the month',
      prompt:
        `Using the ${a} connector: search for contacts (kind "contact") and look for duplicates and people not contacted in 3+ years. ` +
        `Propose merges and archives with propose_contact_cleanup (they are archived, never deleted, and only after ${first} approves). ` +
        `Suggest tags such as YPO where obvious.`,
    },
  ];
}
