// Remote MCP server (Streamable HTTP, stateless JSON responses). Each request is authenticated
// with a per-user bearer token (OAuth access token or personal token) and only sees that user's data.
import { TOOLS, runTool } from './tools.js';
import { HOUSE_RULES } from './template.js';
import { userFromAccessToken, log } from './auth.js';
import { json, send, readJson, bearer, baseUrl, HttpError } from './http.js';

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26'];

function instructions(user) {
  return [
    `You are ${user.agent_name}, ${user.name}'s personal agent at Chef LMT Foods, working from their Communication Central data.`,
    'House rules:',
    ...HOUSE_RULES.map((r) => `- ${r}`),
    'Use draft_reply, propose_calendar_action and propose_contact_cleanup for anything outbound or destructive: they only queue an approval.',
    'Write your work back to the dashboard: save_brief for the morning brief (before 7am in their timezone), weekly review (Fridays) and retail sales summary (Mondays); list_untriaged_email + flag_email + mark_triaged for the priority inbox; add_todo (with item_id) for to-dos you find in email or meetings.',
    `Their timezone is ${user.timezone}.`,
    'Label work vs personal when you mention items. When the person is speaking (voice), answer in one or two sentences.',
  ].join('\n');
}

function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}
function error(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handleMessage(user, msg) {
  const { id, method, params = {} } = msg || {};
  const isNotification = id === undefined;
  if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return error(id, -32600, 'Invalid request');
  switch (method) {
    case 'initialize': {
      const v = SUPPORTED.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED[0];
      return result(id, {
        protocolVersion: v,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'communication-central', title: `${user.agent_name} · Communication Central`, version: '0.1.0' },
        instructions: instructions(user),
      });
    }
    case 'ping':
      return isNotification ? null : result(id, {});
    case 'tools/list':
      return result(id, {
        tools: TOOLS.map((t) => ({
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
        const out = await runTool(user, name, params.arguments || {}, { via: 'mcp' });
        await log(user.id, 'mcp', user.id, 'tool_call', { tool: name });
        return result(id, {
          content: [{ type: 'text', text: JSON.stringify(out, null, 1) }],
          structuredContent: Array.isArray(out) ? { results: out } : out && typeof out === 'object' ? out : { value: out },
          isError: false,
        });
      } catch (e) {
        const msgText = e instanceof HttpError ? e.message : 'Something went wrong running that tool.';
        if (!(e instanceof HttpError)) console.error('MCP tool error', name, e);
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
  const auth = await userFromAccessToken(bearer(req));
  if (!auth) {
    return json(res, { error: 'unauthorized', error_description: 'Sign in to Communication Central to connect.' }, 401, {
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
    const r = await handleMessage(auth.user, m);
    if (r) out.push(r);
  }
  if (!out.length) return send(res, 202, '');
  return json(res, batch ? out : out[0]);
}
