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
const j = await api('channels', { part: 'snippet,statistics,contentDetails', id: ids.join(','), maxResults: 50 });
const point = { t: Date.now(), c: {} };
// Alles, was die Seite anzeigt, steht in history.json: Die Seite braucht so keinen API-Schlüssel.
const channels = {};
// Pro Kanal: [Gesamtaufrufe laut Kanal, Abos, Summe der Aufrufe aller Videos].
// YouTube aktualisiert die Kanal-Gesamtaufrufe nur selten, die Video-Aufrufe dagegen laufend.
for (const c of j.items || []) {
  let sum = null, recent = [];
  try {
    const vids = [];
    let pageToken;
    do {
      const pl = await api('playlistItems', { part: 'contentDetails', playlistId: c.contentDetails.relatedPlaylists.uploads, maxResults: 50, ...(pageToken ? { pageToken } : {}) });
      vids.push(...(pl.items || []).map(i => i.contentDetails.videoId));
      pageToken = pl.nextPageToken;
    } while (pageToken && vids.length < 2000);
    sum = 0;
    const byId = {};
    for (let i = 0; i < vids.length; i += 50) {
      const part = i === 0 ? 'snippet,statistics,liveStreamingDetails' : 'statistics';
      const v = await api('videos', { part, id: vids.slice(i, i + 50).join(','), maxResults: 50 });
      for (const x of v.items || []) { sum += +x.statistics.viewCount || 0; byId[x.id] = x; }
    }
    recent = vids.slice(0, 5).map(id => byId[id]).filter(v => v?.snippet).map(v => ({
      id: v.id, title: v.snippet.title, thumb: v.snippet.thumbnails?.medium?.url || '',
      at: v.snippet.publishedAt, views: +v.statistics.viewCount || 0,
      live: v.snippet.liveBroadcastContent === 'live', watching: +v.liveStreamingDetails?.concurrentViewers || 0
    }));
  } catch (e) { console.warn('Video-Aufrufe fehlgeschlagen:', c.id, e.message); }
  point.c[c.id] = [+c.statistics.viewCount || 0, +c.statistics.subscriberCount || 0, ...(sum == null ? [] : [sum])];
  channels[c.id] = {
    title: c.snippet.title, handle: c.snippet.customUrl || '', thumb: c.snippet.thumbnails?.default?.url || '',
    subs: +c.statistics.subscriberCount || 0, views: +c.statistics.viewCount || 0, videos: +c.statistics.videoCount || 0,
    recent
  };
}
hist.updated = point.t;
hist.order = handles.map(h => hist.ids[h]).filter(id => channels[id]);
hist.channels = channels;

hist.points.push(point);
hist.points = hist.points.filter(p => point.t - p.t < KEEP_MS);

// ---- Wiedergabezeit (YouTube Analytics, braucht eine Anmeldung pro Kanal) ----
// Secrets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, YT_RT_1 … YT_RT_8 (ein Zugangscode pro Kanal).
// Google liefert die Wiedergabezeit nur pro Tag und 2–3 Tage verzögert, daher reicht ein Abruf alle 6 Stunden.
const CID = process.env.GOOGLE_CLIENT_ID, CSEC = process.env.GOOGLE_CLIENT_SECRET;
const tokens = Object.keys(process.env).filter(k => /^YT_RT_\d+$/.test(k)).sort().map(k => [k, process.env[k].trim()]).filter(([, v]) => v);
const due = !hist.watch || Date.now() - hist.watch.t > 6 * 3600e3 || process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
if (CID && CSEC && tokens.length && due) {
  const watch = { t: Date.now(), ch: {}, errors: {} };
  const day = d => d.toISOString().slice(0, 10);
  const end = new Date(), start = new Date(Date.now() - 35 * 864e5);
  for (const [name, rt] of tokens) {
    try {
      const tr = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: new URLSearchParams({ client_id: CID, client_secret: CSEC, refresh_token: rt, grant_type: 'refresh_token' })
      }).then(r => r.json());
      if (!tr.access_token) throw new Error('Anmeldung abgelaufen (' + (tr.error || 'unbekannt') + ')');
      const auth = { headers: { Authorization: 'Bearer ' + tr.access_token } };
      const me = await fetch('https://www.googleapis.com/youtube/v3/channels?part=id&mine=true', auth).then(r => r.json());
      const id = me.items?.[0]?.id;
      if (!id) throw new Error('Kein Kanal zu diesem Zugang');
      const q = new URLSearchParams({ ids: 'channel==MINE', startDate: day(start), endDate: day(end),
        metrics: 'estimatedMinutesWatched,views', dimensions: 'day', sort: 'day' });
      const rep = await fetch('https://youtubeanalytics.googleapis.com/v2/reports?' + q, auth).then(r => r.json());
      if (rep.error) throw new Error(rep.error.message);
      watch.ch[id] = (rep.rows || []).map(([d, min, v]) => [d, min, v]);
      console.log(name, '→', id, (rep.rows || []).length, 'Tage');
    } catch (e) {
      watch.errors[name] = String(e.message || e);
      console.warn(name, 'Fehler:', watch.errors[name]);
    }
  }
  hist.watch = watch;
}

fs.writeFileSync('history.json', JSON.stringify(hist));
console.log('Gespeichert:', Object.keys(point.c).length, 'Kanäle,', hist.points.length, 'Messpunkte');
