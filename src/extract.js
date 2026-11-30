// File type checks and text extraction for search and for Claude.
import path from 'node:path';
import zlib from 'node:zlib';
import { readZip } from './zip.js';

// Allowed uploads: extension -> { mime, check(buffer) }
const ZIP_MAGIC = (b) => b.length > 4 && b.readUInt32LE(0) === 0x04034b50;
const TEXTISH = (b) => !b.subarray(0, 8000).includes(0);
export const ALLOWED = {
  '.pdf': { mime: 'application/pdf', check: (b) => b.subarray(0, 5).toString() === '%PDF-' },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', check: ZIP_MAGIC },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', check: ZIP_MAGIC },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', check: ZIP_MAGIC },
  '.txt': { mime: 'text/plain', check: TEXTISH },
  '.md': { mime: 'text/markdown', check: TEXTISH },
  '.csv': { mime: 'text/csv', check: TEXTISH },
  '.tsv': { mime: 'text/tab-separated-values', check: TEXTISH },
  '.json': { mime: 'application/json', check: TEXTISH },
  '.html': { mime: 'text/html', check: TEXTISH },
  '.eml': { mime: 'message/rfc822', check: TEXTISH },
  '.ics': { mime: 'text/calendar', check: TEXTISH },
  '.vcf': { mime: 'text/vcard', check: TEXTISH },
  '.png': { mime: 'image/png', check: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  '.jpg': { mime: 'image/jpeg', check: (b) => b[0] === 0xff && b[1] === 0xd8 },
  '.jpeg': { mime: 'image/jpeg', check: (b) => b[0] === 0xff && b[1] === 0xd8 },
};

export function validateFile(name, buf) {
  const safeName = String(name || '').replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 200).trim();
  const ext = path.extname(safeName).toLowerCase();
  const rule = ALLOWED[ext];
  if (!safeName || !rule) {
    return { error: `That file type isn't allowed. Allowed: ${Object.keys(ALLOWED).join(', ')}` };
  }
  if (!buf.length) return { error: 'The file is empty.' };
  if (!rule.check(buf)) return { error: `The file contents don't look like a real ${ext} file.` };
  return { name: safeName, ext, mime: rule.mime };
}

const xmlText = (xml) =>
  xml
    .replace(/<\/(w:p|a:p|row)>/g, '\n')
    .replace(/<(w:tab|w:br)\/?>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

function docx(buf) {
  const z = readZip(buf);
  const parts = [...z.keys()].filter((k) => /^word\/(document|header\d*|footer\d*)\.xml$/.test(k)).sort();
  return parts.map((k) => xmlText(z.get(k)().toString('utf8'))).join('\n\n');
}

function pptx(buf) {
  const z = readZip(buf);
  const slides = [...z.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
  return slides.map((k, i) => `--- Slide ${i + 1} ---\n${xmlText(z.get(k)().toString('utf8'))}`).join('\n\n');
}

function xlsx(buf) {
  const z = readZip(buf);
  const shared = [];
  if (z.has('xl/sharedStrings.xml')) {
    const xml = z.get('xl/sharedStrings.xml')().toString('utf8');
    for (const si of xml.match(/<si>[\s\S]*?<\/si>/g) || []) shared.push(xmlText(si.replace(/<rPh[\s\S]*?<\/rPh>/g, '')));
  }
  const names = [];
  if (z.has('xl/workbook.xml')) {
    const wb = z.get('xl/workbook.xml')().toString('utf8');
    for (const m of wb.matchAll(/<sheet [^>]*name="([^"]+)"/g)) names.push(m[1]);
  }
  const sheets = [...z.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort((a, b) => parseInt(a.match(/(\d+)\.xml/)[1]) - parseInt(b.match(/(\d+)\.xml/)[1]));
  const out = [];
  sheets.forEach((k, i) => {
    const xml = z.get(k)().toString('utf8');
    const lines = [];
    for (const row of xml.match(/<row[\s\S]*?<\/row>/g) || []) {
      const cells = [];
      for (const c of row.match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) || []) {
        const t = (c.match(/ t="(\w+)"/) || [])[1];
        const v = (c.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        const inline = (c.match(/<is>([\s\S]*?)<\/is>/) || [])[1];
        let val = '';
        if (t === 's' && v != null) val = shared[+v] ?? '';
        else if (t === 'inlineStr' && inline) val = xmlText(inline);
        else if (v != null) val = xmlText(v);
        cells.push(val.replace(/\t|\n/g, ' '));
      }
      if (cells.some((c) => c !== '')) lines.push(cells.join('\t'));
    }
    out.push(`=== Sheet: ${names[i] || `Sheet${i + 1}`} ===\n${lines.join('\n')}`);
  });
  return out.join('\n\n');
}

// Best-effort text from ordinary (text-based) PDFs: inflate content streams and read the string operators.
// Scanned PDFs have no text layer; those stay searchable by file name only.
function pdf(buf) {
  const src = buf.toString('latin1');
  const out = [];
  const re = /<<([^]*?)>>\s*stream\r?\n/g;
  let m;
  let total = 0;
  while ((m = re.exec(src)) && total < 3_000_000) {
    const start = m.index + m[0].length;
    const end = src.indexOf('endstream', start);
    if (end < 0) break;
    re.lastIndex = end;
    const dict = m[1];
    if (/\/Subtype\s*\/(Image|XML)|\/Type\s*\/(XRef|ObjStm|Metadata)|\/Length1/.test(dict)) continue;
    let data = buf.subarray(start, end);
    if (/\/FlateDecode/.test(dict)) {
      try { data = zlib.inflateSync(data, { maxOutputLength: 20 * 1024 * 1024 }); } catch { continue; }
    } else if (/\/Filter/.test(dict)) continue;
    const s = data.toString('latin1');
    if (!/T[Jj*]|'/.test(s)) continue;
    total += s.length;
    const page = [];
    for (const op of s.matchAll(/\[((?:\\.|[^\]])*)\]\s*TJ|\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")|(T\*|ET|Td|TD)\b/g)) {
      if (op[3]) { page.push('\n'); continue; }
      const raw = op[1] != null ? [...op[1].matchAll(/\(((?:\\.|[^\\)])*)\)|(-?\d+(?:\.\d+)?)/g)].map((p) => (p[1] != null ? p[1] : Number(p[2]) < -200 ? ' ' : '')).join('') : op[2];
      page.push(raw.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e) => ({ n: '\n', r: '', t: '\t', b: '', f: '', '(': '(', ')': ')', '\\': '\\' }[e] ?? String.fromCharCode(parseInt(e, 8)))));
    }
    out.push(page.join(''));
  }
  return out.join('\n').replace(/[^\S\n]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

// Returns { text, status }. 'none' = stored but not text-searchable (images, scanned PDFs).
export function extractLocal(ext, buf) {
  try {
    switch (ext) {
      case '.docx': return { text: docx(buf), status: 'done' };
      case '.xlsx': return { text: xlsx(buf), status: 'done' };
      case '.pptx': return { text: pptx(buf), status: 'done' };
      case '.html': return { text: xmlText(buf.toString('utf8').replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')), status: 'done' };
      case '.pdf': {
        const text = pdf(buf);
        return text.replace(/\s/g, '').length > 20 ? { text, status: 'done' } : { text: '', status: 'none' };
      }
      case '.png': case '.jpg': case '.jpeg': return { text: '', status: 'none' };
      default: return { text: buf.toString('utf8'), status: 'done' };
    }
  } catch (e) {
    return { text: '', status: 'failed', error: e.message };
  }
}
