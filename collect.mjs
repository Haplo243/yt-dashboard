// Läuft alle 30 Minuten auf GitHub: merkt sich die Gesamtaufrufe und Abos jedes Kanals,
// damit das Dashboard "Aufrufe der letzten 48 Stunden" berechnen kann.
import fs from 'node:fs';

const KEY = process.env.YT_API_KEY;
if (!KEY) throw new Error('Secret YT_API_KEY fehlt');
// Der API-Schlüssel ist auf diese Website beschränkt
const REFERER = 'https://haplo243.github.io/';
const KEEP_MS = 8 * 864e5; // 8 Tage aufheben

// Kanal-Liste kommt aus index.html, damit es nur eine Liste gibt
const html = fs.readFileSync('index.html', 'utf8');
const handles = JSON.parse(html.match(/const DEFAULT_CHANNELS = (\[.*?\]);/)[1].replace(/'/g, '"'));

let hist = { ids: {}, points: [] };
try { hist = JSON.parse(fs.readFileSync('history.json', 'utf8')); } catch {}

async function api(path, params) {
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + path + '?' + new URLSearchParams({ ...params, key: KEY }),
    { headers: { Referer: REFERER } });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'HTTP ' + r.status);
  return j;
}

for (const h of handles) {
  if (hist.ids[h]) continue;
  const j = await api('channels', { part: 'id', forHandle: h });
  if (j.items?.[0]) hist.ids[h] = j.items[0].id;
  else console.warn('Kanal nicht gefunden:', h);
}

const ids = [...new Set(Object.values(hist.ids))];
const j = await api('channels', { part: 'statistics', id: ids.join(','), maxResults: 50 });
const point = { t: Date.now(), c: {} };
for (const c of j.items || []) point.c[c.id] = [+c.statistics.viewCount || 0, +c.statistics.subscriberCount || 0];

hist.points.push(point);
hist.points = hist.points.filter(p => point.t - p.t < KEEP_MS);
fs.writeFileSync('history.json', JSON.stringify(hist));
console.log('Gespeichert:', Object.keys(point.c).length, 'Kanäle,', hist.points.length, 'Messpunkte');
