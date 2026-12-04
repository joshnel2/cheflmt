// Remote MCP server (Streamable HTTP, stateless JSON responses). Each request is authenticated
// with a per-user bearer token (OAuth access token or personal token) and only sees that user's data.
import { toolsFor, runTool } from './tools.js';
import { isAgentAccount, hasFinance } from './finance/access.js';
import { safeError } from './finance/secure.js';
import { HOUSE_RULES } from './template.js';
import { accountFromToken } from './accounts.js';
import { json, send, readJson, bearer, baseUrl, HttpError } from './http.js';

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26'];

function instructions(acct) {
  const user = acct.user;
  if (isAgentAccount(user)) {
    return [
      `You are ${user.agent_name || user.name}, with read-only access to Valley Food Storage's business data (finance, sales, inventory, purchasing, customers), synced from Fulfil, Valley's system of record.`,
      'Every tool here is read-only. Chef LMT corporate finance is in QuickBooks and is not part of this data.',
      'Start with valley_overview for headline numbers; use valley_customers / valley_suppliers to find ids before the tools that take customer_id, supplier_id or party_id.',
      'For individual documents use valley_orders, valley_invoices (customer or supplier side) and valley_purchase_orders; give a number to get its lines. valley_dashboard_page returns everything a Valley dashboard page shows.',
      'Each answer says when the data last synced (data_synced_at); mention it when freshness matters, and check valley_data_status if figures look incomplete.',
      'When account_mapping.estimate is true, cash, balance-sheet, ledger, income-statement (margin, net income), cash-forecast and month-end receivables/payables figures rest on guessed account categories: call them "Estimate - account mapping not confirmed" when you report them. Invoice-based figures (sales, open invoices, aging) are exact.',
      'Inventory value and on-hand are company totals counted once; when per_warehouse.per_warehouse_available is false, say a per-warehouse breakdown is not available rather than splitting the total.',
      'This is private company data: share it only with the person who asked you, and never paste it into public places.',
    ].join('\n');
  }
  const valley = hasFinance(user)
    ? ['Valley Food Storage data (finance, sales, inventory, purchasing, customers from Fulfil) is available through the read-only valley_* tools; Chef LMT corporate finance is in QuickBooks, not here.',
      'When a Valley answer has account_mapping.estimate true, label its cash, balance-sheet, ledger, margin/net income, cash-forecast and month-end AR/AP figures "Estimate - account mapping not confirmed".']
    : [];
  return [
    `You are ${user.agent_name}, ${user.name}'s personal agent at Chef LMT Foods, working from their personal and business dashboard.`,
    'House rules:',
    ...HOUSE_RULES.map((r) => `- ${r}`),
    'Use draft_reply, propose_calendar_action and propose_contact_cleanup for anything outbound or destructive: they only queue an approval.',
    'Keep the dashboard up to date: when you read their email, calendars, texts, contacts, meetings, Fulfil or Mac files with your other connectors, save what you find with save_items (source = where it came from, external_id = that source\'s own id, so re-saving never duplicates).',
    'Write your work back to the dashboard: save_brief for the morning brief (before 7am in their timezone), meeting prep, Company Pulse, weekly review (Fridays); list_untriaged_email + flag_email + mark_triaged for the priority inbox; add_todo (with item_id) for to-dos; set_vip for important people; set_windows to change their layout.',
    'After the person approves something, take_approved_actions gives it to you: carry it out with your connectors, then report_action_result.',
    `Their timezone is ${user.timezone}.`,
    'Label work vs personal when you mention items. When the person is speaking (voice), answer in one or two sentences.',
    ...valley,
  ].join('\n');
}

function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}
function error(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handleMessage(acct, msg) {
  const user = acct.user;
  const { id, method, params = {} } = msg || {};
  const isNotification = id === undefined;
  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return error(id, -32600, 'Invalid request');
  switch (method) {
    case 'initialize': {
      const v = SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0];
      return result(id, {
        protocolVersion: v,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'chef-lmt-dashboard', title: `${user.agent_name} · Dashboard`, version: '0.2.0' },
        instructions: instructions(acct),
      });
    }
    case 'ping':
      return isNotification ? null : result(id, {});
    case 'tools/list':
      return result(id, {
        tools: toolsFor(user).map((t) => ({
          name: t.name,
          title: t.name.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
          description: t.description,
          inputSchema: t.input_schema,
          annotations: { readOnlyHint: !!t.readOnly, destructiveHint: false, openWorldHint: false },
        })),
      });
    case 'tools/call': {
      const name = params.name;
      try {
        const out = await runTool(acct, name, params.arguments || {}, { via: 'mcp' });
        return result(id, {
          content: [{ type: 'text', text: JSON.stringify(out, null, 1) }],
          structuredContent: Array.isArray(out) ? { results: out } : out && typeof out === 'object' ? out : { value: out },
          isError: false,
        });
      } catch (e) {
        const msgText = e instanceof HttpError ? e.message : 'Something went wrong running that tool.';
        if (!(e instanceof HttpError)) console.error('MCP tool error', name, safeError(e)); // never the error object: it can carry data
        return result(id, { content: [{ type: 'text', text: msgText }], isError: true });
      }
    }
    default:
      if (method.startsWith('notifications/')) return null;
      return isNotification ? null : error(id, -32601, `Method not found: ${method}`);
  }
}

export async function handleMcp(req, res) {
  const base = baseUrl(req);
  const auth = await accountFromToken(bearer(req));
  if (!auth) {
    return json(res, { error: 'unauthorized', error_description: 'Sign in to your dashboard to connect.' }, 401, {
      'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    });
  }
  if (req.method === 'GET') return send(res, 405, 'This MCP server does not open a server-to-client stream.', { Allow: 'POST, DELETE' });
  if (req.method === 'DELETE') return send(res, 204, '');
  if (req.method !== 'POST') return send(res, 405, 'Method not allowed', { Allow: 'POST' });

  let body;
  try {
    body = await readJson(req);
  } catch {
    return json(res, error(null, -32700, 'Parse error'), 400);
  }
  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  const out = [];
  for (const m of msgs) {
    const r = await handleMessage(auth, m);
    if (r) out.push(r);
  }
  if (!out.length) return send(res, 202, '');
  return json(res, batch ? out : out[0]);
}
