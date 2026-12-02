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
const vidViews = {}, vidCh = {}; // Aufrufe jedes Videos (für das Top-Video im Tagesbericht)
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
      for (const x of v.items || []) { sum += +x.statistics.viewCount || 0; byId[x.id] = x; vidViews[x.id] = +x.statistics.viewCount || 0; vidCh[x.id] = c.id; }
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

// Stand jedes Videos zu Tagesbeginn merken (Wiener Zeit), damit der Tagesbericht das Top-Video des Tages kennt
const dayOf = t => new Date(t).toLocaleDateString("sv-SE", { timeZone: "Europe/Vienna" }); // JJJJ-MM-TT
const today = dayOf(point.t);
if (Object.keys(vidViews).length && (!hist.vidBase || hist.vidBase.day !== today)) hist.vidBase = { day: today, t: point.t, v: vidViews };

hist.points.push(point);
hist.points = hist.points.filter(p => point.t - p.t < KEEP_MS);

// ---- Wiedergabezeit (YouTube Analytics, braucht eine Anmeldung pro Kanal) ----
// Secrets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, YT_RT_1 … YT_RT_8 (ein Zugangscode pro Kanal).
// Google liefert die Wiedergabezeit nur pro Tag und 2–3 Tage verzögert, daher reicht ein Abruf alle 3 Stunden.
const CID = process.env.GOOGLE_CLIENT_ID, CSEC = process.env.GOOGLE_CLIENT_SECRET;
const tokens = Object.keys(process.env).filter(k => /^YT_RT_\d+$/.test(k)).sort().map(k => [k, process.env[k].trim()]).filter(([, v]) => v);
const due = !hist.watch || Date.now() - hist.watch.t > 3 * 3600e3 || Object.keys(hist.watch.errors || {}).length > 0; // nach einem Fehler gleich beim nächsten Lauf nochmal
if (CID && CSEC && tokens.length && due) {
  const old = hist.watch || {};
  const watch = { t: Date.now(), ch: {}, errors: {}, fails: {}, tokenCh: { ...(old.tokenCh || {}) } };
  const day = d => d.toISOString().slice(0, 10);
  const end = new Date(), start = new Date(Date.now() - 35 * 864e5);
  const fetchOne = async rt => {
    const tr = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: CID, client_secret: CSEC, refresh_token: rt, grant_type: 'refresh_token' })
    }).then(r => r.json());
    if (!tr.access_token) { const e = new Error('Anmeldung abgelaufen (' + (tr.error || 'unbekannt') + ')'); e.auth = true; throw e; }
    const auth = { headers: { Authorization: 'Bearer ' + tr.access_token } };
    const me = await fetch('https://www.googleapis.com/youtube/v3/channels?part=id&mine=true', auth).then(r => r.json());
    const id = me.items?.[0]?.id;
    if (!id) throw new Error('Kein Kanal zu diesem Zugang');
    const q = new URLSearchParams({ ids: 'channel==MINE', startDate: day(start), endDate: day(end),
      metrics: 'estimatedMinutesWatched,views', dimensions: 'day', sort: 'day' });
    const rep = await fetch('https://youtubeanalytics.googleapis.com/v2/reports?' + q, auth).then(r => r.json());
    if (rep.error) throw new Error(rep.error.message);
    return [id, (rep.rows || []).map(([d, min, v]) => [d, min, v])];
  };
  for (const [name, rt] of tokens) {
    let lastErr;
    // Google meldet ab und zu kurz "Internal error": bis zu 3 Versuche
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const [id, rows] = await fetchOne(rt);
        watch.ch[id] = rows; watch.tokenCh[name] = id; lastErr = null;
        console.log(name, '→', id, rows.length, 'Tage');
        break;
      } catch (e) {
        lastErr = e;
        if (e.auth) break;
        await new Promise(r => setTimeout(r, 5000));
      }
    }
    if (lastErr) {
      watch.errors[name] = String(lastErr.message || lastErr);
      watch.fails[name] = (old.fails?.[name] || 0) + 1;
      // Bis es wieder klappt, die letzten guten Zahlen dieses Kanals behalten
      const id = watch.tokenCh[name];
      if (id && old.ch?.[id]) watch.ch[id] = old.ch[id];
      console.warn(name, 'Fehler:', watch.errors[name]);
    }
  }
  hist.watch = watch;
}

// ---- Nachrichten aufs Handy (App "ntfy", Thema im Secret NTFY_TOPIC) ----
const NTFY = (process.env.NTFY_TOPIC || '').trim();
if (NTFY) {
  const sent = (hist.notified ||= {});
  const msgs = [];
  const MILESTONES = [10, 25, 50, 75, 100, 150, 200, 250, 300, 400, 500, 750, 1000, 1500, 2000, 2500, 3000, 4000, 5000, 7500, 10000, 15000, 20000, 25000, 50000, 100000];
  if (!sent.welcome) {
    msgs.push({ title: '✅ Benachrichtigungen sind eingerichtet', message: 'Du bekommst hier Bescheid bei Abo-Meilensteinen und wenn ein Kanal heute ungewöhnlich viele Aufrufe hat.' });
    sent.welcome = true;
  }
  for (const id of hist.order || []) {
    const ch = hist.channels?.[id], cur = point.c[id];
    if (!ch || !cur) continue;
    // Abo-Meilensteine: jeden nur einmal melden (auch wenn die Zahl kurz wieder fällt)
    const reached = MILESTONES.filter(m => cur[1] >= m).pop() || 0;
    const key = 'subs-' + id;
    if (sent[key] == null) sent[key] = reached; // beim ersten Mal nur merken, nichts schicken
    else if (reached > sent[key]) {
      msgs.push({ title: `🎉 ${ch.title}: ${nf(reached)} Abos`, message: `${ch.title} hat jetzt ${nf(cur[1])} Abonnenten.` });
      sent[key] = reached;
    }
    // Ungewöhnlich viele Aufrufe heute: mehr als doppelt so viele wie an einem normalen Tag (Schnitt 28 Tage)
    const base = [...hist.points].reverse().find(p => dayOf(p.t) !== today && p.c?.[id]?.length > 2);
    const rows = hist.watch?.ch?.[id] || [];
    const boomKey = 'boom-' + id + '-' + today;
    if (base && cur.length > 2 && rows.length >= 7 && !sent[boomKey]) {
      const avg = rows.slice(-28).reduce((s, r) => s + r[2], 0) / Math.min(28, rows.length);
      const todayViews = cur[2] - base.c[id][2];
      if (todayViews >= Math.max(50, 2 * avg)) {
        msgs.push({ title: `🚀 ${ch.title} läuft heute stark`, message: `Heute schon ${nf(todayViews)} Aufrufe – sonst etwa ${nf(Math.round(avg))} am Tag.` });
        sent[boomKey] = true;
      }
    }
  }
  // Tagesbericht: einmal am Abend ab 21 Uhr (Wiener Zeit)
  const hour = +new Date(point.t).toLocaleString("en-GB", { timeZone: "Europe/Vienna", hour: "2-digit", hour12: false });
  if ((hour >= 21 || process.env.DAILY_TEST === "1") && !sent["daily-" + today]) {
    sent["daily-" + today] = true;
    const rowsD = (hist.order || []).map(id => {
      const cur = point.c[id];
      const base = [...hist.points].reverse().find(p => dayOf(p.t) !== today && p.c?.[id]?.length > 2);
      if (!cur || cur.length < 3 || !base) return null;
      return { name: hist.channels[id].title, views: Math.max(0, cur[2] - base.c[id][2]), subs: cur[1] - base.c[id][1] };
    }).filter(Boolean);
    if (rowsD.length) {
      rowsD.sort((a, b) => b.views - a.views);
      const totV = rowsD.reduce((s, r) => s + r.views, 0), totS = rowsD.reduce((s, r) => s + r.subs, 0);
      const sg = n => (n > 0 ? "+" : "") + nf(n);
      const lines = rowsD.map(r => `${r.name}: ${nf(r.views)} Aufrufe, ${sg(r.subs)} Abos`);
      // Top-Video des Tages (nur wenn der Tagesstand von kurz nach Mitternacht stammt)
      const vb = hist.vidBase;
      if (vb && vb.day === today && +new Date(vb.t).toLocaleString("en-GB", { timeZone: "Europe/Vienna", hour: "2-digit", hour12: false }) < 3) {
        const top = Object.entries(vidViews).map(([v, n]) => [v, n - (vb.v[v] || 0)]).sort((a, b) => b[1] - a[1])[0];
        if (top && top[1] > 0) {
          let title = (hist.channels[vidCh[top[0]]]?.recent || []).find(r => r.id === top[0])?.title;
          if (!title) title = (await api("videos", { part: "snippet", id: top[0] }).catch(() => null))?.items?.[0]?.snippet?.title;
          if (title) lines.push(`🔥 Top-Video: ${title} (+${nf(top[1])})`);
        }
      }
      msgs.push({ title: `📊 Dein Tag: ${nf(totV)} Aufrufe · ${sg(totS)} Abos`, message: lines.join("\n") });
    }
  }
  // Probleme mit der Wiedergabezeit (z. B. Anmeldung abgelaufen): höchstens einmal am Tag melden
  const errs = Object.entries(hist.watch?.errors || {}).filter(([k, v]) => v.startsWith("Anmeldung abgelaufen") || (hist.watch.fails?.[k] || 0) >= 3)
    .map(([k, v]) => [hist.channels?.[hist.watch.tokenCh?.[k]]?.title || k, v]);
  if (errs.length && !sent['err-' + today]) {
    msgs.push({ title: '⚠️ YT-Dashboard: Wiedergabezeit fehlt', message: errs.map(([k, v]) => `${k}: ${v}`).join('\n') });
    sent['err-' + today] = true;
  }
  // Tagesbezogene Merker von früheren Tagen aufräumen
  for (const k of Object.keys(sent)) if (/\d{4}-\d{2}-\d{2}$/.test(k) && !k.endsWith(today)) delete sent[k];
  for (const m of msgs) {
    try {
      const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        // Das App-Icon als Bild anhängen: das iPhone zeigt es als Vorschau in der Nachricht
        body: JSON.stringify({ topic: NTFY, click: 'https://haplo243.github.io/yt-dashboard/',
          attach: 'https://haplo243.github.io/yt-dashboard/icon-192.png', filename: 'icon.png', ...m }) });
      console.log('Nachricht:', m.title, r.status);
    } catch (e) { console.warn('Nachricht fehlgeschlagen:', e.message); }
  }
}
function nf(n) { return new Intl.NumberFormat('de-DE').format(n); }

fs.writeFileSync('history.json', JSON.stringify(hist));
console.log('Gespeichert:', Object.keys(point.c).length, 'Kanäle,', hist.points.length, 'Messpunkte');
