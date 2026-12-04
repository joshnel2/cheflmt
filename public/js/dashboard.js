import { api, loadMe, state, $, $$, esc, toast, topbar, fmtTime, fmtDay, fmtWhen, ago, money, bytes, scopeChip, sourceChip, md, modal } from './common.js';

let me;
let layout = [];
const W = {}; // window renderers

// ------------------------------------------------------------------ boot
(async function boot() {
  me = await loadMe();
  // Read-only agent logins (Fred, Valley Agent) have no personal dashboard: they only connect Claude.
  if (me.user.kind === 'agent') { location.replace('/settings'); return; }
  topbar('home');
  layout = me.user.layout && me.user.layout.length ? me.user.layout : ['brief', 'messages', 'calendar', 'priority', 'todos', 'approvals'];
  const first = me.user.name.split(' ')[0];
  const hour = Number(new Date().toLocaleString('en-US', { timeZone: me.user.timezone, hour: 'numeric', hourCycle: 'h23' }));
  $('#hello').textContent = `${hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'}, ${first}`;
  $('#today').textContent = new Date().toLocaleDateString('en-US', { timeZone: me.user.timezone, weekday: 'long', month: 'long', day: 'numeric' });
  $('#ask-title').textContent = `Talk to ${me.user.agent_name}`;
  if (!me.claude_connected) {
    $('#pulse').classList.add('off');
    $('#ask-note').innerHTML = `Claude isn't connected to ${esc(me.user.agent_name)} yet. <a href="/settings#claude">Connect it in Settings</a> (takes a minute).`;
  } else {
    $('#ask-note').textContent = `Opens Claude, which answers from your dashboard through the ${me.user.agent_name} connector.`;
  }
  renderGrid();
  loadGlance();
  $('#app').setAttribute('aria-busy', 'false');
  setInterval(loadGlance, 120000);
})();

async function loadGlance() {
  try {
    const g = await api('/api/glance');
    $('#g-next').textContent = g.next_meeting ? g.next_meeting.title : 'Nothing scheduled';
    $('#g-next-sub').innerHTML = g.next_meeting
      ? `${esc(fmtWhen(g.next_meeting.starts_at))}${g.next_meeting.location ? ` · ${esc(g.next_meeting.location)}` : ''} · ${g.next_meeting.scope === 'personal' ? 'Personal' : 'Work'}`
      : `${g.events_today} event${g.events_today === 1 ? '' : 's'} today`;
    $('#g-unread').textContent = g.priority_unread;
    $('#g-due').textContent = g.reminders_due;
    $('#g-approvals').textContent = g.approvals_pending;
  } catch (e) { /* the windows show their own errors */ }
}

// ------------------------------------------------------------------ grid + windows
function windowMeta(id) {
  return me.windows.find((w) => w.id === id) || { id, title: id };
}

function renderGrid() {
  const grid = $('#grid');
  grid.innerHTML = '';
  for (const id of layout) {
    const meta = windowMeta(id);
    const card = document.createElement('article');
    card.className = `card${['rollout', 'metrics', 'inventory', 'brief', 'messages'].includes(id) ? ' wide' : ''}`;
    card.dataset.window = id;
    card.innerHTML = `
      <div class="card-head"><h3>${esc(meta.title)}</h3><span class="count hidden"></span>
        <div class="tools"><button class="icon-btn" data-refresh title="Refresh" aria-label="Refresh ${esc(meta.title)}">↻</button></div></div>
      <div class="card-body"><div class="skeleton"></div><div class="skeleton w70"></div><div class="skeleton w85"></div></div>`;
    card.querySelector('[data-refresh]').addEventListener('click', () => loadWindow(card));
    grid.appendChild(card);
    loadWindow(card);
  }
  enableDrag();
}

async function loadWindow(card) {
  const id = card.dataset.window;
  const body = card.querySelector('.card-body');
  try {
    const data = await api(`/api/windows/${id}${card.dataset.query || ''}`);
    const out = (W[id] || W.unknown)(data, card);
    if (typeof out === 'string') body.innerHTML = out;
    if (W[id] && W[id].after) W[id].after(card, data);
  } catch (e) {
    body.innerHTML = `<div class="empty"><strong>Couldn't load this window</strong>${esc(e.message)}</div>`;
  }
}

function setCount(card, n) {
  const c = card.querySelector('.count');
  c.textContent = n;
  c.classList.toggle('hidden', !n);
}
const empty = (title, line) => `<div class="empty"><strong>${esc(title)}</strong>${esc(line)}</div>`;

// Empty states name the sources that haven't sent anything yet, e.g. "No texts yet — the Mac helper has not pushed".
const WAITING_WHY = {
  imessage: 'the Mac helper has not pushed',
  news: 'the morning news job has not run',
  'mac-files': 'the Mac helper has not pushed',
  voicemail: 'no voicemail transcripts have been forwarded',
  linkedin: 'no LinkedIn emails have been forwarded',
};
function waitingOn(slugs) {
  const w = (me.sources || []).filter((s) => slugs.includes(s.slug) && s.status === 'waiting');
  if (!w.length) return '';
  return ` Waiting on ${w.map((s) => `${s.label} (${WAITING_WHY[s.slug] || 'nothing pushed yet'})`).join(', ')}.`;
}
const SOURCES_FOR = {
  messages: ['outlook-work', 'gmail', 'yahoo', 'teams', 'imessage', 'voicemail', 'linkedin'],
  message: ['imessage', 'teams'],
  voicemail: ['voicemail'],
  email: ['outlook-work', 'gmail', 'yahoo'],
  calendar: ['outlook-calendar', 'google-calendar', 'icloud-calendar', 'marlowe-family-calendar'],
  contacts: ['apple-contacts', 'outlook-work', 'gmail'],
  family: ['icloud-calendar', 'marlowe-family-calendar', 'google-calendar'],
  files: ['mac-files', 'sharepoint'],
  news: ['news'],
};
const localDay = (t) => (t ? new Date(t).toLocaleDateString('en-CA', { timeZone: me.user.timezone }) : '');
const reload = (id) => $$(`.card[data-window="${id}"]`).forEach(loadWindow);

W.unknown = () => empty('Unknown window', 'Pick a different one in Customize.');

// Morning brief
W.brief = ({ brief }, card) => {
  if (!card.querySelector('[data-run]')) card.querySelector('.tools').insertAdjacentHTML('afterbegin', '<button class="btn small ghost" data-run>Ask for it now</button>');
  card.querySelector('[data-run]').onclick = () => openClaude(`Using the ${me.user.agent_name} connector, write my morning brief for today and save it with save_brief.`);
  if (!brief) return empty('No brief yet', `${me.user.agent_name} saves one here each morning once the morning routine is scheduled in Claude (Settings → Routines).`);
  return `<div class="brief">
    <div class="muted small">${esc(fmtDay(brief.for_date + 'T12:00:00'))} · written ${esc(ago(brief.created_at))}</div>
    ${brief.spoken ? `<div class="spoken">${esc(brief.spoken)}</div>` : ''}
    <div class="prose">${md(brief.content)}</div></div>`;
};

// Messages: email, texts, Teams and voicemail together
const KIND_ICON = { email: '✉', message: '💬', voicemail: '☎' };
W.messages = ({ messages }, card) => {
  setCount(card, messages.filter((m) => m.unread).length ? `${messages.filter((m) => m.unread).length} unread` : 0);
  const cur = new URLSearchParams((card.dataset.query || '').slice(1));
  const tab = (label, params) => {
    const qs = new URLSearchParams(params).toString();
    const on = qs === cur.toString();
    return `<button class="btn small ${on ? 'forest' : 'ghost'}" data-q="${qs ? '?' + qs : ''}">${esc(label)}</button>`;
  };
  const tabs = `<div class="row gap wrap mb10">${tab('All', {})}${tab('Unread', { unread: '1' })}${tab('Work', { scope: 'work' })}${tab('Personal', { scope: 'personal' })}${tab('Email', { kind: 'email' })}${tab('Texts & chats', { kind: 'message' })}${tab('Voicemail', { kind: 'voicemail' })}</div>`;
  if (!messages.length) {
    const k = cur.get('kind');
    if (k === 'message' && !cur.get('scope') && !cur.get('unread')) return tabs + empty('No texts yet', `Texts and chats from Messages and Teams show up here.${waitingOn(SOURCES_FOR.message)}`);
    return tabs + empty('No messages here', `Your agents fill this in from Outlook, Gmail, Yahoo, texts, Teams and voicemail.${waitingOn(SOURCES_FOR[k] || SOURCES_FOR.messages)}`);
  }
  return tabs + `<ul class="list">${messages.map((m) => `<li class="${m.unread ? 'unread' : ''}">
    <div class="kind-icon" title="${esc(m.kind)}">${KIND_ICON[m.kind] || '•'}</div>
    <div class="main"><a href="#" class="title" data-item="${m.id}">${m.direction === 'out' ? '<span class="muted">You → </span>' : ''}${esc(m.author || (Array.isArray(m.to) ? m.to.join(', ') : m.to || ''))}${m.author || m.direction === 'out' ? ' · ' : ''}${esc(m.title || '')}</a>
      <div class="line">${esc(m.flag_summary || m.preview || '')}</div>
      <div class="meta">${m.vip ? `<span class="chip accent">★ VIP</span> ` : ""}${scopeChip(m.scope)} ${sourceChip(m.channel || m.source)} ${m.flag_id ? '<span class="chip accent">needs you</span>' : ''}</div></div>
    <div class="side">${esc(fmtDay(m.occurred_at))}<br>${esc(fmtTime(m.occurred_at))}</div></li>`).join('')}</ul>`;
};
W.messages.after = (card) => card.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', () => { card.dataset.query = b.dataset.q; loadWindow(card); }));

// Contacts
W.contacts = ({ contacts }, card) => {
  const qv = new URLSearchParams((card.dataset.query || '').slice(1)).get('q') || '';
  setCount(card, contacts.length);
  return `<form class="add-todo" data-find><input type="text" placeholder="Find a contact…" value="${esc(qv)}" aria-label="Find a contact"><button class="btn small">Find</button></form>
    ${contacts.length ? `<ul class="list">${contacts.map((c) => `<li><span class="avatar sm">${esc((c.name || '?').split(' ').map((p) => p[0]).join('').slice(0, 2))}</span>
      <div class="main"><a href="#" class="title" data-item="${c.id}">${esc(c.name)}</a>
      <div class="meta">${c.company ? `<span>${esc(c.company)}</span>` : ''} ${c.email ? `<span>${esc(c.email)}</span>` : ''} ${c.phone ? `<span>${esc(c.phone)}</span>` : ''}
        ${(Array.isArray(c.tags) ? c.tags : []).map((t) => `<span class="chip">${esc(t)}</span>`).join(' ')} ${sourceChip(c.source)}</div></div></li>`).join('')}</ul>`
    : empty('No contacts yet', `Agents bring these in from Apple, Outlook and Gmail contacts.${waitingOn(SOURCES_FOR.contacts)}`)}`;
};
W.contacts.after = (card) => card.querySelector('[data-find]').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = e.target.querySelector('input').value.trim();
  card.dataset.query = v ? `?q=${encodeURIComponent(v)}` : '';
  loadWindow(card);
});

// Priority inbox
W.priority =({ triaged, items }, card) => {
  setCount(card, items.length);
  if (!items.length) return empty('Inbox zero (for what matters)', 'Nothing flagged as needing you right now.');
  const note = triaged ? '' : `<p class="muted small">Showing recent unread mail. ${esc(me.user.agent_name)} will flag what needs you after the next triage run.</p>`;
  return note + `<ul class="list">${items.map((i) => `
    <li data-flag="${i.flag_id || ''}">
      ${i.score != null ? `<div class="score ${i.score < 60 ? 'mid' : ''}" title="Priority score">${i.score}</div>` : ''}
      <div class="main">
        <a href="#" class="title" data-item="${i.id}">${esc(i.title)}</a>
        <div class="line">${esc(i.summary || '')}</div>
        <div class="meta">${i.vip ? `<span class="chip accent">★ VIP</span> ` : ""}${scopeChip(i.scope)} ${sourceChip(i.source)} <span>${esc(i.author || '')}</span> · <span>${esc(ago(i.occurred_at))}</span></div>
        ${i.draft_reply ? `<details><summary class="muted small">Suggested reply</summary>
          <textarea class="draft" rows="4">${esc(i.draft_reply)}</textarea>
          <div class="draft-actions"><button class="btn small primary" data-use>Send for approval</button><button class="btn small ghost" data-done>Mark handled</button></div></details>`
        : i.flag_id ? '<div class="draft-actions"><button class="btn small ghost" data-done>Mark handled</button></div>' : ''}
      </div></li>`).join('')}</ul>`;
};
W.priority.after = (card) => {
  card.querySelectorAll('[data-done]').forEach((b) => b.addEventListener('click', async () => {
    const li = b.closest('li');
    await api(`/api/flags/${li.dataset.flag}/resolve`, { method: 'POST' });
    li.remove(); loadGlance();
  }));
  card.querySelectorAll('[data-use]').forEach((b) => b.addEventListener('click', async () => {
    const li = b.closest('li');
    try {
      await api(`/api/flags/${li.dataset.flag}/draft`, { method: 'POST', body: { body: li.querySelector('textarea').value } });
      await api(`/api/flags/${li.dataset.flag}/resolve`, { method: 'POST' });
      toast('Draft is waiting for your OK in the approvals window'); li.remove(); reload('approvals'); loadGlance();
    } catch (e) { toast(e.message, 'err'); }
  }));
};

// Combined calendar
W.calendar = ({ events }, card) => {
  const conflicts = events.filter((e) => e.conflicts_with.length).length;
  setCount(card, conflicts ? `${conflicts} overlapping` : 0);
  if (!events.length) return empty('Clear week', `No events in the next 7 days.${waitingOn(SOURCES_FOR.calendar)}`);
  let html = '';
  let day = '';
  for (const e of events) {
    const d = fmtDay(e.starts_at);
    if (d !== day) { html += `<div class="day-label">${esc(d)}</div>`; day = d; }
    html += `<div class="event ${e.scope === 'personal' ? 'personal' : ''} ${e.conflicts_with.length ? 'conflict' : ''}">
      <div class="time">${e.all_day ? 'All day' : esc(fmtTime(e.starts_at))}</div><div class="bar"></div>
      <div class="what"><a href="#" class="title" data-item="${e.id}">${esc(e.title)}</a>
        <div class="list"><div class="meta">${scopeChip(e.scope)} ${sourceChip(e.source)}${e.location ? ` <span>${esc(e.location)}</span>` : ''}${e.conflicts_with.length ? ' <span class="chip bad">Overlaps</span>' : ''}${e.family_member ? ` <span class="chip personal">${esc(e.family_member)}</span>` : ''}</div></div></div></div>`;
  }
  return html;
};

// To-dos
W.todos = ({ todos }, card) => {
  setCount(card, todos.filter((t) => !t.done_at).length);
  const now = Date.now();
  const from = (t) => (t.source === 'user' ? '' : t.source === 'claude' ? me.user.agent_name : t.source === 'reminder' ? `reminder · ${t.source_label || 'source'}` : t.source);
  return `<form class="add-todo"><input type="text" placeholder="Add a to-do or reminder…" aria-label="New to-do" required><input type="date" aria-label="Due date">
      <select aria-label="Work or personal"><option value="work">Work</option><option value="personal">Personal</option></select><button class="btn small primary">Add</button></form>
    ${todos.length ? todos.map((t) => `<div class="todo ${t.done_at ? 'done' : ''}" data-id="${t.id}">
      <input type="checkbox" ${t.done_at ? 'checked' : ''} aria-label="Done">
      <div class="main"><div class="title">${esc(t.title)}</div>
        <div class="row gap wrap">${scopeChip(t.scope === 'personal' ? 'personal' : 'work')}
        <label class="due ${!t.done_at && t.due_at && new Date(t.due_at) < now ? 'over' : ''}">Due <input type="date" class="due-edit" value="${esc(localDay(t.due_at))}" aria-label="Due date for ${esc(t.title)}"></label>
        ${from(t) ? `<span class="chip accent">from ${esc(from(t))}</span>` : ''}
        ${t.from_title && t.source !== 'reminder' ? `<a href="#" class="small" data-item="${t.item_id}">${esc(t.from_title)}</a>` : ''}</div></div>
      <button class="icon-btn" data-del aria-label="Archive" title="Archive">✕</button></div>`).join('') : empty('Nothing on your list', 'Add one above or ask your agent. Reminders from your sources land here too.')}`;
};
W.todos.after = (card) => {
  const form = card.querySelector('.add-todo');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const [title, date] = form.querySelectorAll('input');
    try {
      await api('/api/todos', { method: 'POST', body: { title: title.value, due_at: date.value ? `${date.value}T17:00:00` : null, scope: form.querySelector('select').value } });
      loadWindow(card); loadGlance();
    } catch (ex) { toast(ex.message, 'err'); }
  });
  card.querySelectorAll('.todo input[type=checkbox]').forEach((cb) => cb.addEventListener('change', async () => {
    const row = cb.closest('.todo');
    row.classList.toggle('done', cb.checked);
    await api(`/api/todos/${row.dataset.id}`, { method: 'PATCH', body: { done: cb.checked } }).catch((e) => toast(e.message, 'err'));
    loadGlance();
  }));
  card.querySelectorAll('.due-edit').forEach((inp) => inp.addEventListener('change', async () => {
    const row = inp.closest('.todo');
    try {
      await api(`/api/todos/${row.dataset.id}`, { method: 'PATCH', body: { due_at: inp.value ? `${inp.value}T17:00:00` : null } });
      toast(inp.value ? 'Due date saved' : 'Due date cleared'); loadGlance();
    } catch (ex) { toast(ex.message, 'err'); }
  }));
  card.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    const row = b.closest('.todo');
    await api(`/api/todos/${row.dataset.id}`, { method: 'DELETE' });
    row.remove(); loadGlance();
  }));
};

// Meetings follow-up
W.meetings = ({ meetings }, card) => {
  setCount(card, meetings.reduce((n, m) => n + m.action_items.filter((a) => !a.done_at).length, 0));
  if (!meetings.length) return empty('No recent meetings', 'Meeting summaries from Claude Meetings or Teams show up here with their action items.');
  return `<ul class="list">${meetings.map((m) => `<li><div class="main">
    <a href="#" class="title" data-item="${m.id}">${esc(m.title)}</a>
    <div class="meta">${sourceChip(m.source)} <span>${esc(fmtWhen(m.starts_at || m.occurred_at))}</span></div>
    ${m.action_items.length ? m.action_items.map((a) => `<div class="todo ${a.done_at ? 'done' : ''}" data-id="${a.id}"><input type="checkbox" ${a.done_at ? 'checked' : ''} aria-label="Done"><div class="main"><div class="title">${esc(a.title)}</div>${a.due_at ? `<span class="due">Due ${esc(fmtWhen(a.due_at))}</span>` : ''}</div></div>`).join('') : '<div class="muted small">No action items for you.</div>'}
  </div></li>`).join('')}</ul>`;
};
W.meetings.after = (card) => card.querySelectorAll('.todo input').forEach((cb) => cb.addEventListener('change', async () => {
  cb.closest('.todo').classList.toggle('done', cb.checked);
  await api(`/api/todos/${cb.closest('.todo').dataset.id}`, { method: 'PATCH', body: { done: cb.checked } });
  reload('todos');
}));

// Approvals queue
const ACTION_LABEL = { send_email: 'Send email', reply_email: 'Send reply', accept_event: 'Accept invite', decline_event: 'Decline invite', create_event: 'Book meeting', move_event: 'Move meeting', cancel_event: 'Cancel meeting', junk_email: 'Junk', unsubscribe: 'Unsubscribe', send_text: 'Send text', merge_contacts: 'Merge contacts', archive_contacts: 'Archive contacts', archive_items: 'Archive', other: 'Action' };
W.approvals = ({ approvals, recent }, card) => {
  setCount(card, approvals.length);
  const pending = approvals.length ? approvals.map((a) => `<div class="approval" data-id="${a.id}">
      <div class="row gap wrap"><span class="chip accent">${esc(ACTION_LABEL[a.action_type] || a.action_type)}</span><span class="what">${esc(a.title)}</span></div>
      ${a.detail ? `<div class="detail">${esc(a.detail)}</div>` : ''}
      <div class="meta muted small mt6">Asked by ${esc(a.requested_by === 'cron' ? me.user.agent_name : a.requested_by)} · ${esc(ago(a.created_at))}${a.connector ? ` · ${esc(a.connector)}` : ''}</div>
      <div class="actions"><button class="btn small forest" data-yes>Approve</button><button class="btn small ghost" data-no>Not now</button></div></div>`).join('')
    : empty('All clear', 'Nothing is waiting for your OK.');
  const done = recent.length ? `<div class="day-label">Recently decided</div><ul class="list">${recent.slice(0, 5).map((a) => `<li><div class="main"><span class="title">${esc(a.title)}</span><div class="meta"><span class="chip ${a.status === 'done' ? 'good' : a.status === 'rejected' || a.status === 'failed' ? 'bad' : 'warn'}">${esc(a.status)}</span> ${esc(a.result || '')}</div></div></li>`).join('')}</ul>` : '';
  return pending + done;
};
W.approvals.after = (card) => card.querySelectorAll('.approval').forEach((el) => {
  const decide = async (decision) => {
    try {
      const r = await api(`/api/approvals/${el.dataset.id}`, { method: 'POST', body: { decision } });
      toast(decision === 'approve' ? (r.result || 'Approved') : 'Dismissed');
      loadWindow(card); loadGlance();
    } catch (e) { toast(e.message, 'err'); }
  };
  el.querySelector('[data-yes]').onclick = () => decide('approve');
  el.querySelector('[data-no]').onclick = () => decide('reject');
});

// Waiting on
W.waiting = ({ emails }, card) => {
  setCount(card, emails.length);
  if (!emails.length) return empty('Nobody owes you a reply', 'Emails you send that go unanswered for 2+ days show up here.');
  return `<ul class="list">${emails.map((e) => `<li><div class="main"><a href="#" class="title" data-item="${e.id}">${esc(e.title)}</a>
    <div class="meta">${scopeChip(e.scope)} ${sourceChip(e.source)} <span>to ${esc(Array.isArray(e.to) ? e.to.join(', ') : e.to || '')}</span></div></div>
    <div class="side"><span class="chip warn">${e.days_waiting} days</span></div></li>`).join('')}</ul>`;
};

// Key accounts
W.accounts = ({ accounts }) => {
  if (!accounts.length) return empty('No key accounts yet', 'Add them in Settings → Profile.');
  const tone = (s) => (/risk|watch|late|issue/i.test(s || '') ? 'warn' : /track|good|green|won/i.test(s || '') ? 'good' : '');
  return `<ul class="list">${accounts.map((a) => `<li><div class="main"><span class="title">${esc(a.name)}</span>
    <div class="line">${a.note ? esc(a.note) : '<span class="muted">No notes yet.</span>'}</div>
    ${a.valley ? `<div class="line small"><span class="chip">Valley</span> ${esc(money(a.valley.invoiced_revenue))} invoiced · ${esc(String(a.valley.orders_booked ?? 0))} orders${a.valley.open_receivable ? ` · ${esc(money(a.valley.open_receivable))} open` : ''}${a.valley.last_order_date ? ` · last order ${esc(fmtDay(a.valley.last_order_date + 'T12:00:00'))}` : ''}</div>` : ''}
    ${a.updated_at ? `<div class="meta">${sourceChip(a.source)} <span>updated ${esc(ago(a.updated_at))}</span></div>` : ''}</div>
    <div class="side">${a.status ? `<span class="chip ${tone(a.status)}">${esc(a.status)}</span>` : ''}</div></li>`).join('')}</ul>`;
};

// Dashboard Central (metrics)
function sparkline(points) {
  if (points.length < 2) return '';
  const vals = points.map((p) => p.value);
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = max - min || 1;
  const xy = vals.map((v, i) => [(i / (vals.length - 1)) * 200, 50 - ((v - min) / span) * 44 - 3]);
  const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const [lx, ly] = xy.at(-1);
  return `<svg viewBox="0 0 200 54" preserveAspectRatio="none" role="img" aria-label="Trend from ${min} to ${max}">
    <path d="${line} L200,54 L0,54 Z" fill="var(--forest-soft)"/><path d="${line}" fill="none" stroke="var(--forest)" stroke-width="2" vector-effect="non-scaling-stroke"/>
    <circle cx="${lx}" cy="${ly}" r="3" fill="var(--forest)"/></svg>`;
}
const fmtVal = (v, unit) => (unit === '$' ? `$${Math.round(v).toLocaleString('en-US')}` : `${Number(v).toLocaleString('en-US')}${unit ? ` ${unit}` : ''}`);
W.metrics = ({ series }) => {
  if (!series.length) return empty('No metrics yet', 'Metrics pushed by agents (starting with Fulfil for Valley Food Storage) chart here.');
  return `<div class="metric-grid">${series.map((s) => {
    const last = s.points.at(-1), prev = s.points.at(-2);
    const d = prev && prev.value ? ((last.value - prev.value) / Math.abs(prev.value)) * 100 : null;
    return `<div class="metric"><div class="name">${esc(s.name)}</div><div class="big">${esc(fmtVal(last.value, s.unit))}</div>
      ${d != null ? `<div class="delta ${d >= 0 ? 'up' : 'down'}">${d >= 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(1)}% vs prior</div>` : ''}
      ${sparkline(s.points)}<div class="muted small">${esc(s.group || s.source || '')}</div>${s.estimate ? `<span class="est">${esc(s.estimate)}</span>` : ''}</div>`;
  }).join('')}</div>`;
};

// Family & personal
W.family = ({ items }) => {
  if (!items.length) return empty('Nothing coming up', `Family calendars, travel and home items appear here. Only you can see this.${waitingOn(SOURCES_FOR.family)}`);
  return `<p class="muted small">🔒 Private to you.</p><ul class="list">${items.map((i) => `<li><div class="main"><a href="#" class="title" data-item="${i.id}">${esc(i.title)}</a>
    <div class="meta">${sourceChip(i.source)} ${i.family_member ? `<span class="chip personal">${esc(i.family_member)}</span>` : ''} <span>${esc(fmtWhen(i.starts_at || i.occurred_at))}</span></div></div></li>`).join('')}</ul>`;
};

// Files
W.files = ({ files }, card) => {
  setCount(card, files.length);
  return `<div class="dropzone" tabindex="0" role="button"><strong>Drop files here</strong> or click to upload<br><span class="small">PDF, Word, Excel, PowerPoint, CSV, text, images · up to 4 MB · encrypted at rest</span></div>
  ${!files.length && waitingOn(SOURCES_FOR.files) ? `<p class="muted small">${esc(waitingOn(SOURCES_FOR.files).trim())}</p>` : ''}
  ${files.length ? `<ul class="list">${files.map((f) => `<li><div class="file-icon">${esc((f.name.split('.').pop() || '').slice(0, 4))}</div>
    <div class="main"><a class="title" href="/api/files/${f.id}/download">${esc(f.name)}</a>
    <div class="meta">${sourceChip(f.source)} <span>${esc(bytes(Number(f.size)))}</span> · <span>${esc(ago(f.created_at))}</span>
    ${f.extract_status === 'done' ? '<span class="chip good">searchable</span>' : '<span class="chip warn" title="Images and scanned PDFs are found by file name only">name only</span>'}</div></div></li>`).join('')}</ul>` : ''}`;
};
W.files.after = (card) => {
  const dz = card.querySelector('.dropzone');
  dz.onclick = () => $('#file-input').click();
  dz.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#file-input').click(); } };
};

// Pilot 1: inventory
W.inventory = ({ rows }, card) => {
  const low = rows.filter((r) => r.low || (r.reorder_point != null && Number(r.on_hand) < Number(r.reorder_point)));
  setCount(card, low.length ? `${low.length} low` : 0);
  if (!rows.length) return empty('No inventory yet', 'Agents push on-hand reports from A&D, First Choice, i-3PL, RJW and Davy here (Pilot 1).');
  return `<table class="data"><thead><tr><th>Item</th><th>SKU</th><th>Warehouse</th><th class="num">On hand</th><th class="num">Reorder at</th><th>Oldest lot / supply</th><th>As of</th></tr></thead><tbody>
    ${rows.map((r) => `<tr class="${low.includes(r) ? 'low' : ''}"><td>${esc(r.item)}</td><td>${esc(r.sku)}</td><td>${esc(r.location)}</td>
      <td class="num">${Number(r.on_hand).toLocaleString()} ${esc(r.unit || '')}</td><td class="num">${r.reorder_point != null ? Number(r.reorder_point).toLocaleString() : '—'}</td>
      <td>${r.days_of_supply != null ? esc(`${r.days_of_supply} days of supply`) : esc(r.oldest_lot_date || '—')}</td><td>${esc(ago(r.as_of))}</td></tr>`).join('')}</tbody></table>`;
};

// Pilot 2: deductions
W.deductions = ({ rows }, card) => {
  const total = rows.reduce((n, r) => n + Number(r.amount || 0), 0);
  setCount(card, rows.length);
  if (!rows.length) return empty('No open deductions', 'Agents push open claims from Walmart HighRadius and PRGX ClaimTrax here (Pilot 2).');
  return `<p class="muted small">${rows.length} open · ${esc(money(total))} total</p><ul class="list">${rows.map((r) => `<li><div class="main">
    <a href="#" class="title" data-item="${r.id}">${esc(r.title)}</a>
    <div class="line">${esc(r.recommendation || '')}</div>
    <div class="meta"><span class="chip">${esc(r.retailer || '')}</span> <span>${esc(r.reason_code || '')}</span> · <span>${esc(r.invoice || '')}</span></div></div>
    <div class="side"><strong>${esc(money(r.amount))}</strong><br>${/dispute/i.test(r.recommendation || '') ? '<span class="chip warn">Dispute</span>' : /valid/i.test(r.recommendation || '') ? '<span class="chip good">Valid</span>' : ''}</div></li>`).join('')}</ul>`;
};

// Pilot 3: sales
W.sales = ({ brief, series }) => {
  if (!brief && !series.length) return empty('No sales summary yet', 'Retail Link, Circana and Nielsen exports become a one-page weekly summary every Monday (Pilot 3).');
  return `${brief ? `<div class="prose">${md(brief.content)}</div>` : ''}${series.length ? W.metrics({ series }) : ''}`;
};


// Projects
W.projects = ({ projects }, card) => {
  setCount(card, projects.length);
  if (!projects.length) return empty('No projects yet', `Tell ${me.user.agent_name} "add Le Caramel to my projects" and it shows up here.`);
  const tone = (s) => (/stuck|blocked|late|risk/i.test(s || '') ? 'bad' : /done|live|launched/i.test(s || '') ? 'good' : s ? 'warn' : '');
  return `<ul class="list">${projects.map((p) => `<li><div class="main"><a href="#" class="title" data-item="${p.id}">${esc(p.title)}</a>
    <div class="line">${esc(p.next_step ? `Next: ${p.next_step}` : p.note || '')}</div>
    <div class="meta">${p.owner ? `<span>${esc(p.owner)}</span>` : ''}${p.due ? ` <span>due ${esc(fmtDay(p.due))}</span>` : ''} <span>updated ${esc(ago(p.updated_at))}</span></div></div>
    <div class="side">${p.status ? `<span class="chip ${tone(p.status)}">${esc(p.status)}</span>` : ''}</div></li>`).join('')}</ul>`;
};

// Company Pulse
W.pulse = ({ brief, decisions }, card) => {
  setCount(card, decisions.length ? `${decisions.length} decisions` : 0);
  if (!brief && !decisions.length) return empty('No pulse yet', `${me.user.agent_name} writes this from company email, Teams and meetings once the Company Pulse routine is scheduled.`);
  return `${brief ? `<div class="muted small">${esc(fmtDay(brief.for_date + 'T12:00:00'))}</div>${brief.spoken ? `<div class="spoken">${esc(brief.spoken)}</div>` : ''}<div class="prose">${md(brief.content)}</div>` : ''}
    ${decisions.length ? `<div class="day-label">Decision log</div><ul class="list">${decisions.map((x) => `<li><div class="main"><a href="#" class="title" data-item="${x.id}">${esc(x.title)}</a>
      <div class="meta">${x.who ? `<span>${esc(x.who)}</span>` : ''} <span>${esc(fmtDay(x.occurred_at))}</span> ${sourceChip(x.source)}</div></div></li>`).join('')}</ul>` : ''}`;
};

// Industry news
W.news = ({ news }) => {
  if (!news.length) return empty('No news yet', `${me.user.agent_name} fills this each weekday morning: pork and beef prices, competitors, customers, food-industry headlines.${waitingOn(SOURCES_FOR.news)}`);
  return `<ul class="list">${news.map((n) => `<li><div class="main"><a href="#" class="title" data-item="${n.id}">${esc(n.title)}</a>
    <div class="line">${esc(n.summary || '')}</div>
    <div class="meta">${n.topic ? `<span class="chip">${esc(n.topic)}</span>` : ''} <span>${esc(fmtDay(n.occurred_at))}</span>${n.url && /^https?:\/\//.test(n.url) ? ` <a href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">source ↗</a>` : ''}</div></div></li>`).join('')}</ul>`;
};

// Rollout plan
W.rollout = ({ systems, pilots }) => {
  const waves = ['0 – Foundation', '1 – Start now', '2 – Next', 'Valley – in progress'];
  const later = systems.filter((s) => !waves.includes(s.wave)).length;
  const tone = (s) => (s === 'Done' || s === 'Live' ? 'good' : s === 'In progress' ? 'warn' : '');
  return `<div class="waves">${waves.map((w) => `<div class="wave"><h4>${esc(w)}</h4><ul>${systems.filter((s) => s.wave === w).map((s) => `
      <li title="${esc(s.next_step || '')}"><span>${esc(s.name)} <span class="muted small">· ${s.people.includes('Everyone') ? 'everyone' : s.people.length}</span></span><span class="chip ${tone(s.status)}">${esc(s.status)}</span></li>`).join('')}</ul></div>`).join('')}</div>
    <p class="muted small mt12">${later} more systems are planned for later waves. ${systems.length} systems across 9 people.</p>
    <div class="day-label">Pilots</div>${pilots.map((p) => `<div class="pilot"><strong>${esc(p.name)}</strong> <span class="chip ${tone(p.status)}">${esc(p.status)}</span>
      <div class="small">${esc(p.what)}</div><div class="muted small">Who: ${esc(p.who)} · Done when: ${esc(p.success)}</div></div>`).join('')}`;
};

// ------------------------------------------------------------------ uploads (files window, page-wide drop)
async function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  for (const f of files) {
    if (f.size > 4 * 1024 * 1024) { toast(`${f.name} is over 4 MB`, 'err'); continue; }
    try {
      const r = await api('/api/files', { method: 'POST', raw: f, headers: { 'X-Filename': encodeURIComponent(f.name), 'Content-Type': 'application/octet-stream' } });
      toast(r.duplicate ? `${f.name} was already uploaded` : `Uploaded ${f.name}`);
    } catch (e) { toast(`${f.name}: ${e.message}`, 'err'); }
  }
  reload('files');
}
$('#file-input').addEventListener('change', (e) => { uploadFiles(e.target.files); e.target.value = ''; });
let dragDepth = 0;
const overlay = () => $('.page-drop');
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer || ![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  if (!overlay()) document.body.insertAdjacentHTML('beforeend', '<div class="page-drop"><div>Drop to upload to your files</div></div>');
});
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; overlay()?.remove(); } });
window.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault(); dragDepth = 0; overlay()?.remove();
  uploadFiles(e.dataTransfer.files);
});

// ------------------------------------------------------------------ search
let searchTimer;
const results = $('#results');
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const qv = e.target.value.trim();
  if (qv.length < 2) { results.classList.add('hidden'); return; }
  searchTimer = setTimeout(async () => {
    try {
      const { results: rs } = await api(`/api/search?q=${encodeURIComponent(qv)}`);
      results.innerHTML = rs.length ? rs.map((r) => {
        const attr = r.type === 'file' ? `href="/api/files/${r.id}/download"` : r.type === 'item' ? `href="#" data-item="${r.id}"` : 'href="#"';
        const snip = esc(r.snippet || '').replace(/\[\[/g, '<mark>').replace(/\]\]/g, '</mark>');
        return `<a class="result" ${attr}><div class="row gap wrap"><strong>${esc(r.title || '(untitled)')}</strong></div>
          <div class="snip">${snip}</div>
          <div class="list"><div class="meta">${scopeChip(r.scope)} ${sourceChip(r.source)} <span class="chip">${esc(r.kind)}</span> <span>${esc(fmtDay(r.at))}</span></div></div></a>`;
      }).join('') : '<div class="empty">No matches.</div>';
      results.classList.remove('hidden');
    } catch (ex) { toast(ex.message, 'err'); }
  }, 220);
});
document.addEventListener('click', (e) => { if (!e.target.closest('.searchbar')) results.classList.add('hidden'); });
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) { e.preventDefault(); $('#search').focus(); }
  if (e.key === 'Escape') results.classList.add('hidden');
});

// ------------------------------------------------------------------ talk to the agent (in Claude, through the connector)
function openClaude(text) {
  const prompt = `${text}\n\n(Use my ${me.user.agent_name} connector.)`;
  window.open(`https://claude.ai/new?q=${encodeURIComponent(prompt)}`, '_blank', 'noopener');
}
$('#ask').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#ask-input').value.trim();
  if (!text) return;
  openClaude(text);
  $('#ask-input').value = '';
});
$$('#suggestions button').forEach((b) => b.addEventListener('click', () => openClaude(b.textContent)));
window.addEventListener('focus', () => { loadGlance(); $$('#grid .card').forEach(loadWindow); });

// ------------------------------------------------------------------ customize (drawer + drag to reorder)
let draft = [];
function renderPicks() {
  const order = [...draft, ...me.windows.map((w) => w.id).filter((id) => !draft.includes(id))];
  $('#picks').innerHTML = order.map((id) => {
    const w = windowMeta(id);
    const on = draft.includes(id);
    return `<label class="pick ${on ? 'on' : ''}" data-id="${id}"><input type="checkbox" ${on ? 'checked' : ''}>
      <span><strong>${esc(w.title)}</strong><br><span class="muted small">${esc(w.blurb || '')}</span></span>
      ${on ? `<span class="order"><button type="button" class="icon-btn" data-up aria-label="Move up">▲</button><button type="button" class="icon-btn" data-down aria-label="Move down">▼</button></span>` : ''}</label>`;
  }).join('');
  $('#pick-count').textContent = `${draft.length} selected`;
  $('#save-layout').disabled = draft.length < 1 || draft.length > 8;
  $$('#picks .pick').forEach((p) => {
    const id = p.dataset.id;
    p.querySelector('input').onchange = (e) => {
      draft = e.target.checked ? [...draft, id] : draft.filter((x) => x !== id);
      renderPicks();
    };
    const mv = (d) => { const i = draft.indexOf(id); const j = i + d; if (j < 0 || j >= draft.length) return; [draft[i], draft[j]] = [draft[j], draft[i]]; renderPicks(); };
    p.querySelector('[data-up]')?.addEventListener('click', (e) => { e.preventDefault(); mv(-1); });
    p.querySelector('[data-down]')?.addEventListener('click', (e) => { e.preventDefault(); mv(1); });
  });
}
function openDrawer() { draft = [...layout]; renderPicks(); $('#drawer').classList.add('open'); $('#drawer').setAttribute('aria-hidden', 'false'); }
function closeDrawer() { $('#drawer').classList.remove('open'); $('#drawer').setAttribute('aria-hidden', 'true'); }
$('#customize').onclick = openDrawer;
$('#drawer-close').onclick = closeDrawer;
async function saveLayout(next) {
  const r = await api('/api/layout', { method: 'PUT', body: { layout: next } });
  layout = r.layout;
}
$('#save-layout').onclick = async () => {
  try { await saveLayout(draft); closeDrawer(); renderGrid(); toast('Layout saved'); } catch (e) { toast(e.message, 'err'); }
};

function enableDrag() {
  let dragged = null;
  $$('#grid .card').forEach((card) => {
    const head = card.querySelector('.card-head');
    head.setAttribute('draggable', 'true');
    head.style.cursor = 'grab';
    head.title = 'Drag to reorder';
    head.addEventListener('dragstart', (e) => { dragged = card; card.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', card.dataset.window); });
    head.addEventListener('dragend', () => { card.classList.remove('dragging'); $$('.drop-target').forEach((c) => c.classList.remove('drop-target')); });
    card.addEventListener('dragover', (e) => { if (dragged && dragged !== card) { e.preventDefault(); card.classList.add('drop-target'); } });
    card.addEventListener('dragleave', () => card.classList.remove('drop-target'));
    card.addEventListener('drop', async (e) => {
      if (!dragged || dragged === card) return;
      e.preventDefault(); e.stopPropagation();
      card.classList.remove('drop-target');
      const grid = $('#grid');
      const cards = [...grid.children];
      if (cards.indexOf(dragged) < cards.indexOf(card)) card.after(dragged); else card.before(dragged);
      const next = [...grid.children].map((c) => c.dataset.window);
      try { await saveLayout(next); } catch (ex) { toast(ex.message, 'err'); }
      dragged = null;
    });
  });
}
