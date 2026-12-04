// Seed data from "Chef LMT — Claude Systems Integration Plan" (Integration Plan, Priority, Pilots, System Matrix tabs).
// [system, category, brand, people, connection path, wave, pilot]

const P = {
  BROWSER: 'Browser (log-in portal)',
  EXPORT: 'Data export → shared folder',
  NOW: 'Connector — available now',
  ASK: 'Connector — ask admin',
  MANUAL: 'Browser — keep manual for now',
  DOCS: 'Documents → shared folder',
};

const NEXT = {
  [P.BROWSER]: 'Use Claude in the browser while the person is logged in, or download reports to SharePoint.',
  [P.EXPORT]: 'Set up a scheduled report export into a shared SharePoint folder for Claude to analyze.',
  [P.NOW]: 'Connect it in Claude settings (Connectors) and test with one real task.',
  [P.ASK]: 'Ask your Claude admin if a connector can be enabled; otherwise use browser or exports.',
  [P.MANUAL]: 'Banking: keep manual initially; use downloaded statements if needed.',
  [P.DOCS]: 'Save freight invoices to one SharePoint folder; Claude can track rate changes over time.',
};

const STATUS = {
  [P.BROWSER]: 'None found', [P.EXPORT]: 'None found', [P.ASK]: 'Not showing for your org',
  [P.NOW]: 'Available — not yet connected', [P.MANUAL]: 'None found', [P.DOCS]: 'n/a',
};

const KKJA = ['Kierstin', 'Jonathan', 'Kolleen', 'Andrew'];
const JA = ['Jonathan', 'Andrew'];

const ROWS = [
  ['A&D Cold Storage', 'Warehousing & Cold Storage', 'Nathans', KKJA, P.BROWSER, '2 – Next', 'Pilot 1'],
  ['First Choice Freezer', 'Warehousing & Cold Storage', 'PL, Nathans', KKJA, P.BROWSER, '2 – Next', 'Pilot 1'],
  ['i-3PL (Americold)', 'Warehousing & Cold Storage', 'PL, Nathans', KKJA, P.BROWSER, '2 – Next', 'Pilot 1'],
  ['Walmart Retail Link', 'Retailer & Distributor Portals', 'Nathans', ['Betsy', 'Jonathan', 'Kolleen', 'Andrew'], P.EXPORT, '1 – Start now', 'Pilot 3'],
  ['RJW', 'Warehousing & Cold Storage', 'Nathans', ['Kierstin', 'Jonathan', 'Kolleen'], P.BROWSER, '2 – Next', 'Pilot 1'],
  ['SPS Commerce', 'ERP, EDI & Order Management', 'PL, Nathans', ['Jonathan', 'Kolleen', 'Andrew'], P.NOW, '1 – Start now', null],
  ['Microsoft 365', 'Productivity & Collaboration', 'Corporate', ['Everyone'], P.NOW, '0 – Foundation', 'All pilots'],
  ['QuickBooks (Intuit)', 'Finance, Banking & Payments', 'Corporate', ['Kolleen', 'Andrew'], P.NOW, '1 – Start now', 'Pilot 2'],
  ['Circana', 'Sales Data & Analytics', 'Nathans', ['Betsy'], P.EXPORT, '1 – Start now', 'Pilot 3'],
  ['Davy Cold Storage', 'Warehousing & Cold Storage', 'PL', ['Andrew'], P.BROWSER, 'Later', 'Pilot 1'],
  ['Nielsen Brand IQ', 'Sales Data & Analytics', 'Nathans', ['Betsy'], P.EXPORT, '2 – Next', 'Pilot 3'],
  ['PRGX ClaimTrax (Kroger)', 'Deductions & Claims', 'Nathans', ['Jonathan'], P.BROWSER, '2 – Next', 'Pilot 2'],
  ['SharePoint', 'Productivity & Collaboration', 'Corporate', ['Andrew'], P.NOW, '0 – Foundation', 'All pilots'],
  ['Walmart HighRadius', 'Deductions & Claims', 'Nathans', ['Jonathan'], P.BROWSER, '2 – Next', 'Pilot 2'],
  ['TraceGains', 'Food Safety, Quality & Compliance', 'PL, Nathans', ['Jonathan', 'Christine', 'Andrew', 'Brian', 'Grant'], P.ASK, '2 – Next', null],
  ['FedEx', 'Shipping & Freight', 'PL, Nathans, Valley', ['Jonathan', 'Christine', 'Andrew'], P.ASK, 'Later', null],
  ['Wakefern Portal', 'Retailer & Distributor Portals', 'PL, Nathans', ['Jonathan', 'Kolleen', 'Andrew'], P.BROWSER, 'Later', null],
  ['1WorldSync', 'Product Content & Creative', 'Nathans', ['Betsy', 'Andrew'], P.ASK, 'Later', null],
  ['Amazon Seller Central', 'E-commerce & Marketplaces', 'Valley', ['Diana', 'Jonathan'], P.ASK, 'Valley – in progress', null],
  ['C&S Portal / Paybox', 'Retailer & Distributor Portals', 'Nathans', JA, P.BROWSER, 'Later', null],
  ['E2open / BluJay (HelloFresh orders)', 'Retailer & Distributor Portals', 'PL', ['Kierstin', 'Andrew'], P.BROWSER, 'Later', null],
  ['Filestage', 'Product Content & Creative', 'PL, Nathans', ['Betsy', 'Christine'], P.ASK, 'Later', null],
  ['GoDaddy', 'Website & Domain', 'Corporate', ['Betsy', 'Andrew'], P.ASK, 'Later', null],
  ['KeHE Connect', 'Retailer & Distributor Portals', 'Nathans', JA, P.BROWSER, 'Later', null],
  ['Kroger Supplier Portal / Partner Pass', 'Retailer & Distributor Portals', 'Nathans', JA, P.BROWSER, 'Later', null],
  ['PayPal', 'Finance, Banking & Payments', 'Corporate', JA, P.ASK, 'Later', null],
  ['Sedex', 'Food Safety, Quality & Compliance', 'PL', JA, P.ASK, 'Later', null],
  ['Shopify', 'E-commerce & Marketplaces', 'Valley', ['Diana', 'Jonathan'], P.ASK, 'Valley – in progress', null],
  ['UNFI', 'Retailer & Distributor Portals', 'Nathans', JA, P.BROWSER, 'Later', null],
  ['USPS', 'Shipping & Freight', 'PL, Nathans, Valley', ['Betsy', 'Andrew'], P.ASK, 'Later', null],
  ['Walmart Marketplace / Seller Center', 'E-commerce & Marketplaces', 'Nathans', JA, P.ASK, 'Later', null],
  ['Freightos', 'Shipping & Freight', 'PL, Nathans', ['Jonathan'], P.ASK, 'Later', null],
  ['Fulfil', 'ERP, EDI & Order Management', 'Valley', ['Jonathan'], P.ASK, 'Valley – in progress', null],
  ['Google Drive', 'Productivity & Collaboration', 'Valley', ['Diana'], P.ASK, 'Valley – in progress', null],
  ['Klaviyo', 'Marketing & Retail Media', 'Valley', ['Diana'], P.ASK, 'Valley – in progress', null],
  ['Mailchimp', 'Marketing & Retail Media', 'Nathans, Valley', ['Betsy'], P.ASK, 'Later', null],
  ['Nielsen Brandbank', 'Product Content & Creative', 'Nathans', ['Andrew'], P.ASK, 'Later', null],
  ['ReposiTrak', 'Food Safety, Quality & Compliance', 'PL, Nathans', ['Andrew'], P.ASK, 'Later', null],
  ['SafetyChain', 'Food Safety, Quality & Compliance', 'PL, Nathans', ['Andrew'], P.ASK, 'Later', null],
  ['Stripe', 'Finance, Banking & Payments', 'Corporate', ['Betsy'], P.ASK, 'Later', null],
  ['Supermetrics', 'Marketing & Retail Media', 'Valley', ['Diana'], P.ASK, 'Valley – in progress', null],
  ['Tallie', 'Finance, Banking & Payments', 'Corporate', ['Everyone'], P.ASK, 'Later', null],
  ['Tax1099', 'Finance, Banking & Payments', 'Corporate', ['Jonathan'], P.ASK, 'Later', null],
  ['UPS', 'Shipping & Freight', 'Corporate', ['Andrew'], P.ASK, 'Later', null],
  ['WordPress', 'Website & Domain', 'Nathans', ['Betsy'], P.ASK, 'Later', null],
  ['Zoom', 'Productivity & Collaboration', 'Corporate', ['Andrew'], P.ASK, 'Later', null],
  ['ABI Walmart Dashboard', 'Sales Data & Analytics', 'Nathans', ['Betsy'], P.EXPORT, 'Later', null],
  ['Ahold Delhaize STEP', 'Retailer & Distributor Portals', 'Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['Albertsons Portal', 'Retailer & Distributor Portals', 'Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['Anchin Portal', 'Finance, Banking & Payments', 'Corporate', ['Andrew'], P.BROWSER, 'Later', null],
  ['Approv', 'Food Safety, Quality & Compliance', 'PL, Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['AWG', 'Retailer & Distributor Portals', 'Nathans', ['Jonathan'], P.BROWSER, 'Later', null],
  ["Bozzuto's", 'Retailer & Distributor Portals', 'Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['Chase', 'Finance, Banking & Payments', 'Corporate', ['Andrew'], P.MANUAL, 'Later', null],
  ['Claude', 'Productivity & Collaboration', 'Corporate', ['Andrew'], 'Already in use', 'Later', null],
  ['FoodLabels.com', 'Nutrition & Labeling', 'PL, Nathans', ['Christine'], P.BROWSER, 'Later', null],
  ['Freight invoices (market-shift tracking)', 'Shipping & Freight', 'PL, Nathans', ['Kolleen'], P.DOCS, 'Later', null],
  ['Home Chef', 'Retailer & Distributor Portals', 'PL, Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['Hy-Vee', 'Retailer & Distributor Portals', 'Nathans', ['Jonathan'], P.BROWSER, 'Later', null],
  ['Instacart', 'E-commerce & Marketplaces', 'Nathans', ['Betsy'], P.BROWSER, 'Later', null],
  ['Insurance Certificates', 'Insurance', 'Corporate', ['Andrew'], 'Unclear — confirm', 'Later', null],
  ['Insurlink', 'Insurance', 'Corporate', ['Andrew'], P.BROWSER, 'Later', null],
  ['IWI', 'Warehousing & Cold Storage', 'Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['Peapack Private Bank', 'Finance, Banking & Payments', 'Corporate', ['Andrew'], P.MANUAL, 'Later', null],
  ['ReciPal', 'Nutrition & Labeling', 'PL, Nathans', ['Christine'], P.BROWSER, 'Later', null],
  ['Right Networks', 'Finance, Banking & Payments', 'Corporate', ['Andrew'], 'Hosting for QuickBooks', 'Later', null],
  ['SBS Store Brand Source (Wakefern)', 'Retailer & Distributor Portals', 'Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['SEG (Southeastern Grocers)', 'Retailer & Distributor Portals', 'Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['Utica Insurance', 'Insurance', 'Corporate', ['Andrew'], P.BROWSER, 'Later', null],
  ['Wakefern SAP & Ad Management', 'Retailer & Distributor Portals', 'Nathans', ['Betsy'], P.BROWSER, 'Later', null],
  ['Wakefern Supplier Engage', 'Retailer & Distributor Portals', 'Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['Walmart CAT 44', 'Retailer & Distributor Portals', 'Nathans', ['Andrew'], P.BROWSER, 'Later', null],
  ['Walmart Connect (WM Connect)', 'Marketing & Retail Media', 'Nathans', ['Betsy'], P.BROWSER, 'Later', null],
  ['Walmart Supplier Account (General Login)', 'Retailer & Distributor Portals', 'Nathans', ['Jonathan'], P.BROWSER, 'Later', null],
  ['Where to Buy Dashboard', 'Sales Data & Analytics', 'Nathans', ['Betsy'], P.EXPORT, 'Later', null],
];

const SPECIAL_NEXT = {
  'Claude': 'Roll out to everyone on the team; this is the hub for the other systems.',
  'Insurance Certificates': 'Confirm what system this is (see Follow-ups).',
  'Right Networks': 'Confirm QuickBooks Online vs Desktop before connecting.',
  'Microsoft 365': 'Reconnect in Claude settings (Connectors), then each person asks for a summary of their week.',
  'SharePoint': 'Create the shared "Claude Data" folder where Circana and Retail Link exports land.',
};

export const CATALOG = ROWS.map(([name, category, brand, people, path, wave, pilot], i) => ({
  name, category, brand, people, connection_path: path, wave, pilot,
  connector_status: name === 'Microsoft 365' || name === 'SharePoint' ? 'Available — needs reconnect' : STATUS[path] || 'n/a',
  next_step: SPECIAL_NEXT[name] || NEXT[path] || '',
  status: wave === 'Valley – in progress' ? 'In progress' : 'Not started',
  sort: i,
}));

// Personal sources (Steven's list in the brief, plus the December source plan). These are connector templates, not
// catalog rows. `kinds` documents what each source usually pushes (README, Settings); slugs never get renamed.
export const PERSONAL_SOURCES = [
  { slug: 'outlook-work', label: 'Microsoft 365 / Outlook (work)', system: 'Microsoft 365', scope: 'work', kinds: ['email', 'contact'] },
  { slug: 'outlook-calendar', label: 'Outlook calendar (work)', system: 'Microsoft 365', scope: 'work', kinds: ['event'] },
  { slug: 'teams', label: 'Teams', system: 'Microsoft 365', scope: 'work', kinds: ['message', 'meeting'] },
  { slug: 'sharepoint', label: 'SharePoint files', system: 'SharePoint', scope: 'work', kinds: ['doc'] },
  { slug: 'gmail', label: 'Gmail (personal)', system: null, scope: 'personal', kinds: ['email', 'contact'] },
  { slug: 'yahoo', label: 'Yahoo Mail (personal, forwarded)', system: null, scope: 'personal', kinds: ['email'] },
  { slug: 'google-calendar', label: 'Google Calendar', system: null, scope: 'personal', kinds: ['event'] },
  { slug: 'icloud-calendar', label: 'iCloud / Apple Calendar', system: null, scope: 'personal', kinds: ['event'] },
  { slug: 'marlowe-family-calendar', label: 'Marlowe Family calendar', system: null, scope: 'personal', kinds: ['event'] },
  { slug: 'apple-contacts', label: 'Apple Contacts', system: null, scope: 'personal', kinds: ['contact'] },
  { slug: 'imessage', label: 'Messages (iMessage and SMS)', system: null, scope: 'personal', kinds: ['message'] },
  { slug: 'voicemail', label: 'Voicemail transcripts', system: null, scope: 'work', kinds: ['voicemail'] },
  { slug: 'linkedin', label: 'LinkedIn notification emails', system: null, scope: 'work', kinds: ['linkedin'] },
  { slug: 'mac-files', label: 'Files from the Mac', system: null, scope: 'personal', kinds: ['doc'] },
  { slug: 'news', label: 'Industry and commodity news', system: null, scope: 'work', kinds: ['news'] },
  { slug: 'claude-meetings', label: 'Claude Meetings', system: 'Claude', scope: 'work', kinds: ['meeting'] },
  { slug: 'fulfil', label: 'Fulfil ERP (Valley Food Storage)', system: 'Fulfil', scope: 'work', kinds: ['metric'] },
];

export const PILOTS = [
  {
    name: 'Pilot 1: One inventory view across cold storage',
    who: 'Jonathan, Kolleen, Andrew (Kierstin for i-3PL / A&D / RJW)',
    systems: 'A&D Cold Storage, First Choice Freezer (BranZan + ChefLMT), i-3PL/Americold, RJW, Davy Cold Storage',
    what: 'Pull or read on-hand inventory from each warehouse and combine it into one report by item and location, flagging low stock and aging lots.',
    path: 'Browser (log-in portals) or downloaded reports saved to SharePoint',
    success: 'One combined inventory report produced weekly without logging into 5 portals by hand.',
  },
  {
    name: 'Pilot 2: Deductions reconciliation',
    who: 'Jonathan, Andrew',
    systems: 'Walmart HighRadius, PRGX ClaimTrax (Kroger), QuickBooks',
    what: 'Gather open deductions/claims, match them to invoices in QuickBooks, and list which are valid vs. worth disputing.',
    path: 'QuickBooks connector + browser/exports for HighRadius and PRGX',
    success: 'Open deductions reviewed faster; disputes identified that would otherwise be missed.',
  },
  {
    name: 'Pilot 3: Weekly retail sales summary',
    who: 'Betsy, Kolleen, Andrew',
    systems: 'Walmart Retail Link, Circana, Nielsen Brand IQ, ABI Walmart Dashboard',
    what: 'Turn the latest POS and syndicated data exports into a one-page weekly summary: trends, wins, and items to watch by retailer.',
    path: 'Data exports → shared SharePoint folder',
    success: 'A consistent weekly summary the team actually uses, in a fraction of the prep time.',
  },
];

export const TEAM = ['Betsy', 'Diana', 'Kierstin', 'Jonathan', 'Kolleen', 'Christine', 'Andrew', 'Brian', 'Grant'];
