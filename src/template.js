// The company template: what every new person starts from. No personal data lives here.

export const WINDOWS = [
  { id: 'brief', title: 'Morning brief', blurb: 'A daily summary written before 7am.' },
  { id: 'messages', title: 'Messages', blurb: 'Every email, text, Teams message and voicemail in one inbox, work and personal.' },
  { id: 'priority', title: 'Priority inbox', blurb: 'Emails that need you, with a one-line summary and a draft reply.' },
  { id: 'calendar', title: 'Combined calendar', blurb: 'Work, personal and family calendars on one timeline, conflicts highlighted.' },
  { id: 'contacts', title: 'Contacts', blurb: 'Everyone from Apple, Outlook and Gmail contacts in one list.' },
  { id: 'todos', title: 'To-dos & reminders', blurb: 'Things you gave your agent, with due dates.' },
  { id: 'meetings', title: 'Meetings follow-up', blurb: 'Action items from recent meetings.' },
  { id: 'approvals', title: 'Waiting for your OK', blurb: 'Anything your agent wants to send, accept, decline or clean up.' },
  { id: 'waiting', title: 'Waiting on', blurb: 'Emails you sent that have no reply yet.' },
  { id: 'accounts', title: 'Key accounts', blurb: 'Status notes per account.' },
  { id: 'metrics', title: 'Dashboard Central', blurb: 'Business metrics and charts (starting with Fulfil).' },
  { id: 'family', title: 'Family & personal', blurb: 'Travel, events and home items. Private to you.' },
  { id: 'files', title: 'Files', blurb: 'Uploads and ingested documents.' },
  { id: 'projects', title: 'Projects', blurb: 'Open initiatives with status and next step.' },
  { id: 'pulse', title: 'Company Pulse', blurb: 'What moved, what is stuck, what needs you, plus the decision log.' },
  { id: 'news', title: 'Industry news', blurb: 'Pork and beef prices, competitors, customers, food-industry headlines.' },
  { id: 'inventory', title: 'Cold storage inventory', blurb: 'Pilot 1: on-hand inventory across every warehouse.' },
  { id: 'deductions', title: 'Deductions', blurb: 'Pilot 2: open deductions and claims to match or dispute.' },
  { id: 'sales', title: 'Weekly retail sales', blurb: 'Pilot 3: POS and syndicated data, summarized weekly.' },
  { id: 'rollout', title: 'Claude rollout plan', blurb: 'Company integration plan: systems, waves and pilots.' },
];

export const DEFAULT_LAYOUT = ['brief', 'messages', 'calendar', 'priority', 'todos', 'approvals'];

export const HOUSE_RULES = [
  'Approve before acting: nothing is sent, accepted, declined or deleted under the person\'s name without their yes. Put it in the approvals queue instead.',
  'Archive, never delete, contacts or data you propose to clean up.',
  'Short answers when spoken; put the detail on the page.',
  'Work and personal items are shown together but always labeled.',
  'Never ask for or repeat passwords. Agents hold their own access.',
];

export const DEFAULT_TEMPLATE = {
  windows: WINDOWS.map((w) => w.id),
  default_layout: DEFAULT_LAYOUT,
  house_rules: HOUSE_RULES,
  agent_skills: [
    'Morning brief before 7am in your timezone',
    'Priority-inbox triage with draft replies',
    'To-do extraction from email and meetings',
    'Meeting action items',
    'Contact cleanup proposals (merge duplicates, archive inactive; never delete)',
    'Friday weekly review',
  ],
};

// Steve's key customer accounts. (Valley Food Storage is the sister company, not a customer; its numbers are in the
// Valley data tools.)
export const STEVEN_ACCOUNTS = ["Nathan's", 'Smithfield', 'Monogram', 'Fillo Factory'];
