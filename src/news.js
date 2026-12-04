// Weekday-morning industry and commodity news (Vercel Cron, see vercel.json). Reads a fixed list of public RSS feeds,
// keeps the 5-10 most relevant headlines and drops them into the inbox of every person who has a "news" source.
// Free public feeds only: no paid news API, no login-only or bot-blocking sites. A feed that fails is skipped and
// reported; the job only fails when every feed does.
import { listProfiles, updateProfile } from './accounts.js';
import { dropNote } from './store.js';
import { normalizeItems } from './ingest.js';

const gnews = (q) => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

// Edit this list to change what the morning job reads. `topic` labels the items (data.topic).
export const NEWS_FEEDS = [
  { name: 'Pork and hog markets', topic: 'commodities: pork', url: gnews('pork cutout OR "hog prices" OR "lean hog" USDA when:3d') },
  { name: 'Beef and cattle markets', topic: 'commodities: beef', url: gnews('"boxed beef" OR "cattle prices" OR "beef prices" USDA when:3d') },
  { name: 'USDA news releases', topic: 'USDA', url: 'https://www.usda.gov/rss/latest-releases.xml' },
  { name: 'Food Dive', topic: 'food industry', url: 'https://www.fooddive.com/feeds/news/' },
  { name: 'Meat + Poultry', topic: 'food industry', url: 'https://www.meatpoultry.com/rss/articles' },
  { name: 'Watch list', topic: 'watch list', url: gnews('"Nathan\'s Famous" OR Smithfield OR "Monogram Foods" OR "Fillo Factory" when:7d') },
];

// Headlines that mention these are kept first (and labeled "watch: <term>").
export const WATCH_TERMS = ["Nathan's", 'Smithfield', 'Monogram', 'Fillo Factory'];

const MAX_ITEMS = 10;
const MAX_BYTES = 2_000_000;
const FEED_TIMEOUT_MS = 8000;

// ---------------------------------------------------------------- RSS / Atom (just enough of both)
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decode(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
}
const text = (s) => decode(decode(s).replace(/<[^>]*>/g, ' ')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
function tag(block, names) {
  for (const n of names) {
    const m = block.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, 'i'));
    if (m) return m[1];
  }
  return '';
}
function link(block) {
  const atom = block.match(/<link\b[^>]*\bhref="([^"]+)"[^>]*\/?>/i);
  const rss = tag(block, ['link']);
  const u = decode(rss || (atom ? atom[1] : '')).trim();
  return /^https?:\/\//i.test(u) ? u : '';
}

export function parseFeed(xml) {
  const blocks = String(xml).match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  return blocks.map((b) => {
    const when = new Date(decode(tag(b, ['pubDate', 'published', 'updated', 'dc:date'])).trim());
    return {
      title: text(tag(b, ['title'])).slice(0, 300),
      url: link(b),
      summary: text(tag(b, ['description', 'summary', 'content'])).slice(0, 600),
      source: text(tag(b, ['source'])).slice(0, 120) || null,
      occurred_at: isNaN(when) ? null : when.toISOString(),
    };
  }).filter((x) => x.title && x.url);
}

async function fetchFeed(feed, fetchImpl) {
  const r = await fetchImpl(feed.url, {
    headers: { 'User-Agent': 'ChefLMT-News/1.0 (+RSS reader)', Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const body = await r.text();
  if (body.length > MAX_BYTES) throw new Error('feed too large');
  const items = parseFeed(body);
  if (!items.length) throw new Error('no items in feed');
  return items;
}

const watchHit = (s) => WATCH_TERMS.find((t) => s.toLowerCase().includes(t.toLowerCase()));

// Reads every feed and picks the headlines: watch-list hits first, then the newest, one copy per url, a few per feed.
export async function collectNews({ feeds = NEWS_FEEDS, fetchImpl = fetch, now = Date.now() } = {}) {
  const failed = [];
  const all = [];
  await Promise.all(feeds.map(async (feed) => {
    try {
      const items = await fetchFeed(feed, fetchImpl);
      for (const it of items) all.push({ ...it, feed: feed.name, topic: feed.topic });
    } catch (e) {
      failed.push({ feed: feed.name, error: String(e?.name === 'TimeoutError' ? 'timed out' : e?.message || e).slice(0, 200) });
    }
  }));
  const fresh = (x) => !x.occurred_at || now - new Date(x.occurred_at) < 7 * 86400e3;
  const seen = new Set();
  const perFeed = {};
  const ranked = all.filter(fresh)
    .map((x) => ({ ...x, watch: watchHit(`${x.title} ${x.summary}`) }))
    .sort((a, b) => (!!b.watch - !!a.watch) || String(b.occurred_at || '').localeCompare(String(a.occurred_at || '')));
  const picked = [];
  for (const x of ranked) {
    const key = x.url.replace(/[#?].*$/, '').toLowerCase();
    if (seen.has(key)) continue;
    if (!x.watch && (perFeed[x.feed] || 0) >= 3) continue;
    seen.add(key);
    perFeed[x.feed] = (perFeed[x.feed] || 0) + 1;
    picked.push(x);
    if (picked.length >= MAX_ITEMS) break;
  }
  const items = picked.map((x) => ({
    kind: 'news',
    external_id: x.url,
    title: x.title,
    body: x.summary,
    author: x.source || x.feed,
    occurred_at: x.occurred_at,
    data: { topic: x.watch ? `watch: ${x.watch}` : x.topic, url: x.url, feed: x.feed },
  }));
  return { items, failed, feeds: feeds.length };
}

// The cron job: one read of the feeds, then a sealed inbox note per person who has a "news" source.
export async function runNewsJob(opts = {}) {
  const { items, failed, feeds } = await collectNews(opts);
  const ok = items.length > 0;
  const message = ok
    ? (failed.length ? `Skipped ${failed.length} of ${feeds} feeds: ${failed.map((f) => `${f.feed} (${f.error})`).join('; ')}`.slice(0, 1000) : null)
    : `No headlines: every feed failed (${failed.map((f) => `${f.feed}: ${f.error}`).join('; ')})`.slice(0, 1000);
  const people = (await listProfiles()).filter((p) => p.kind !== 'agent' && !p.disabled_at && (p.connectors || []).some((c) => c.slug === 'news' && c.status !== 'paused'));
  const delivered = [];
  const skipped = [];
  for (const p of people) {
    const c = p.connectors.find((x) => x.slug === 'news');
    let patch;
    if (!ok) patch = { status: 'error', last_error: message };
    else if (!p.keyring) { skipped.push(p.username); patch = { status: 'error', last_error: 'Sign in once so news can be saved (that is when your encryption keys are made).' }; }
    else {
      const rows = normalizeItems(items, c.scope || 'work');
      await dropNote(p, { type: 'items', connector: 'news', items: rows });
      delivered.push(p.username);
      patch = { status: 'healthy', last_error: message, last_push_at: new Date().toISOString(), push_count: (c.push_count || 0) + rows.length };
    }
    await updateProfile(p.username, (cur) => ({ ...cur, connectors: cur.connectors.map((x) => (x.slug === 'news' ? { ...x, ...patch } : x)) }));
  }
  return { ok, items: items.length, people: delivered.length, waiting_for_sign_in: skipped.length, failed };
}
