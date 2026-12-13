// TicketBookie checker. GitHub runs it every 5 minutes, for free. Each run asks your site what to watch, then:
//   Movies  checks District once a minute and tells your site when a show you want is on sale
//   RCB     checks the RCB shop's match list every 20 seconds and tells your site when your match goes on sale
//   Trains  calls your site at the minute a booking reminder is due
//   Lists   when your site's movie list is old (District turns your site's server away), reads District's movie and
//           theatre lists and sends them to your site
// Your site sends the alerts: to every phone and computer where alerts are on (no app needed), and ntfy for those who use it.
// Settings (GitHub secrets): SITE_URL (your TicketBookie address) and CHECKER_KEY (TicketBookie → Settings → Checks).
// This repository is public, so the log shows only counts: never names, films, matches or journeys.

const SITE = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
const KEY = String(process.env.CHECKER_KEY || process.env.SITE_PASSPHRASE || '').trim(); // SITE_PASSPHRASE: the old family code
const RUN_MINUTES = Math.min(Math.max(+process.env.RUN_MINUTES || 5, 1), 30);
const STAY_MINUTES = Math.max(RUN_MINUTES, 7.5); // a run waits this long at most for a train reminder (the job stops at 10)
const RCB_EVERY = 20e3, MOVIES_EVERY = 60e3, EARLY = 2e3; // reminders go 2 seconds early, so they arrive on the minute
const CITY = { key: 'bengaluru', lat: '12.9716', lng: '77.5946' };
const DISTRICT = 'https://www.district.in';
const RCB_EVENTS = 'https://rcbscaleapi.ticketgenie.in/ticket/eventlist/O';
const PHONE_UA = 'Mozilla/5.0 (Linux; Android 13; SM-A225F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
// Tests swap these
const fetchFn = globalThis.__fetch || fetch;
const now = () => (globalThis.__now ? globalThis.__now() : Date.now());
const sleep = ms => (globalThis.__sleep || (t => new Promise(ok => setTimeout(ok, t))))(Math.max(0, ms));
const log = (...a) => console.log(new Date(now()).toISOString().slice(11, 19), ...a);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : word.endsWith('h') ? 'es' : 's'}`;
const said = {}; // the same problem again and again is logged once
const logProblem = (kind, text) => { if (said[kind] !== text) log(text); said[kind] = text; };

// ---------- your site ----------
async function site(path, body) {
    const r = await fetchFn(SITE + '/api/' + path, {
        method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/json', 'x-checker-key': KEY },
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `your site answered ${r.status}`);
    return data;
}
async function ring(topic, title, message, link) {
    const r = await fetchFn('https://ntfy.sh/' + encodeURIComponent(topic), {
        method: 'POST', body: message, signal: AbortSignal.timeout(10000),
        headers: { Title: title.replace(/[^\x20-\x7e]/g, ''), Priority: 'urgent', Tags: 'rotating_light,movie_camera', ...(link ? { Click: link } : {}) },
    });
    return r.ok;
}

// ---------- District ----------
const guest = () => { let d = ''; for (let i = 0; i < 18; i++) d += Math.floor(Math.random() * 10); return `${now()}_${d}_${Math.random().toString(36).slice(2, 13)}`; };
const contentId = url => ((url || '').match(/-MV(\d+)/) || [])[1] || '';
async function showsOn(movieUrl, date) {
    const id = contentId(movieUrl);
    const q = new URLSearchParams({ version: '3', site_id: '1', channel: 'mweb', child_site_id: '1', platform: 'district', movieCode: id, city_key: CITY.key, content_id: id, date, latitude: CITY.lat, longitude: CITY.lng, cinemaOrderLogic: '3' });
    const r = await fetchFn(`${DISTRICT}/gw/consumer/movies/v5/movie?${q}`, { signal: AbortSignal.timeout(10000),
        headers: { accept: 'application/json, text/plain, */*', 'accept-language': 'en-IN,en;q=0.9', api_source: 'district', 'x-app-type': 'ed_mweb', 'x-guest-token': guest(), 'user-agent': PHONE_UA, referer: movieUrl } });
    if (r.status === 204) return [];
    const data = await r.json().catch(() => null);
    if (r.status === 400 && data && data.code === 32) return [];
    if (r.status !== 200 || !data) throw new Error(`District answered ${r.status}`);
    const page = data.pageData || data.data || data;
    return [...(page.nearbyCinemas || []), ...(page.farCinemas || [])].map(c => ({
        id: 'CD' + String(c.id ?? c.cinemaInfo?.id ?? ''),
        keys: [c.cinemaId, c.cinemaInfo?.id, c.sessions?.[0]?.cid].filter(v => v != null).map(String),
        name: String(c.cinemaInfo?.name || c.name || ''),
        sessions: (c.sessions || []).filter(s => onDay(s.showTime, date)).map(s => ({
            time: istTime(s.showTime), audi: String(s.audi || ''), format: String(s.scrnFmt || ''), language: String(s.lang || s.language || s.languageName || s.langName || s.lng || '').trim(),
            avail: Number.isFinite(+s.avail) ? +s.avail : null, prices: (s.areas || []).map(a => Math.round(+a.price || 0)).filter(p => p > 0),
        })).filter(s => s.time),
    }));
}
// Asked for a day with no shows yet, District sends the first day that has some: keep only shows on the day asked
// (its times are UTC; a show before 6 AM the next morning counts as that night's)
function onDay(raw, date) {
    if (!raw) return true;
    const d = new Date(/Z$|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw + 'Z');
    if (isNaN(d)) return true;
    const ist = new Date(d.getTime() + 5.5 * 3600e3), day = ist.toISOString().slice(0, 10);
    const next = new Date(Date.parse(date + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10);
    return day === date || (day === next && ist.getUTCHours() < 6);
}
function istTime(raw) {
    if (!raw) return '';
    const d = new Date(/Z$|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw + 'Z');
    return isNaN(d) ? '' : d.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase();
}
async function datesOnSale(movieUrl) {
    const r = await fetchFn(movieUrl.split('?')[0], { headers: { 'user-agent': PHONE_UA, accept: 'text/html' }, signal: AbortSignal.timeout(10000) });
    const html = await r.text();
    if (/just a moment|verify you are human|captcha/i.test(html.slice(0, 4000))) throw new Error('District showed a bot check');
    return [...new Set([...html.matchAll(/fromdate=(\d{4}-\d{2}-\d{2})/g)].map(m => m[1]))].sort().slice(0, 4);
}

// District's movie and theatre lists, for your site (District blocks its server). Only the two public list pages, read
// once when your site asks (its list is over 3 hours old), and only their text, links and poster addresses are sent.
const BOT_CHECK = /verify you are human|captcha|access denied|just a moment\.\.\./i;
// Scripts, styles, pictures and most attributes out: what's left is the text and links your site reads
const stripPage = html => html.replace(/<(style|svg|script|noscript|template)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(link|meta|img|source|path|br|hr|input)\b[^>]*>/gi, '')
    .replace(/\s(class|style|aria-[\w-]+|data-[\w-]+|role|id|tabindex|alt|loading|decoding|srcset|sizes|width|height|fetchpriority|title)="[^"]*"/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '').replace(/\s{2,}/g, ' ');
// Posters are in the data District gives its own scripts ({"movie_id":"176735",…,"image":"https://cdn…"})
function postersOf(html) {
    const out = {};
    const ID = String.raw`\\?"movie_id\\?"\s*:\s*\\?"?(\d+)`, IMG = String.raw`\\?"image(?:_url)?\\?"\s*:\s*\\?"(https:\/\/[^"\\]+)`;
    const add = (id, src) => { src = src.replace(/\\u0026/g, '&'); if (!out['MV' + id] && /^https:\/\/[a-z0-9.-]*district\.in\//i.test(src)) out['MV' + id] = src.split('?')[0]; };
    for (const m of html.matchAll(new RegExp(ID + '[^{}]{0,1200}?' + IMG, 'g'))) add(m[1], m[2]);
    for (const m of html.matchAll(new RegExp(IMG + '[^{}]{0,600}?' + ID, 'g'))) add(m[2], m[1]);
    return out;
}
async function listPage(kind, path) {
    const r = await fetchFn(DISTRICT + path, { signal: AbortSignal.timeout(20000),
        headers: { 'user-agent': DESKTOP_UA, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'en-IN,en;q=0.9' } });
    const html = await r.text();
    if (BOT_CHECK.test(html.slice(0, 30000))) throw new Error('District showed a bot check');
    if (!r.ok) throw new Error(`District answered ${r.status}`);
    return { kind, html: stripPage(html).slice(0, 1100000), posters: postersOf(html) };
}
async function sendLists() {
    const pages = [];
    let problem = '';
    for (const [kind, path] of [['upcoming', `/movies/upcoming-movies-in-${CITY.key}`], ['cinemas', `/movies/cinemas-in-${CITY.key}`]]) {
        try { pages.push(await listPage(kind, path)); } catch (e) { problem = problem || e.message; }
    }
    if (!pages.length) {
        log(`Movie list: couldn’t read it: ${problem}`);
        await site('movies/import', { error: problem }).catch(() => {}); // your site says so on its District test
        return;
    }
    try {
        const r = await site('movies/import', { pages });
        log(`Movie list: sent ${plural(r.movies, 'movie')} and ${plural(r.cinemas, 'theatre')} to your site`);
    } catch (e) { log('Movie list: your site didn’t take it:', e.message); }
}

// ---------- the same matching rules as the site ----------
function formatMatches(key, labels) {
    const t = ' ' + labels.join(' | ').toUpperCase() + ' ', has3d = /\b3D\b|-3D\b/.test(t), special = /4DX|IMAX|\bICE\b|SCREEN\s?X/.test(t); // premium screens only when picked
    const rules = { any: true, '2d': !has3d && !special, '3d': has3d && !special, imax: /IMAX/.test(t), imax3d: /IMAX/.test(t) && has3d, '4dx3d': /4DX/.test(t) && has3d, ice3d: /\bICE\b/.test(t) && has3d,
        screenx: /SCREEN\s?X/.test(t), infinity: /INFINITY VISION/.test(t) && !special, infinity3d: /INFINITY VISION/.test(t) && has3d && !special };
    return key in rules ? rules[key] : t.includes(String(key).toUpperCase());
}
const FILLER = new Set(['bengaluru', 'bangalore', 'the', 'cinema', 'cinemas', 'multiplex', 'and', 'in', 'at', 'of', 'main', 'road', 'rd', 'mall', 'city', 'centre', 'center']);
const words = n => [...new Set(String(n || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(w => w && !FILLER.has(w)))];
const key = id => String(id ?? '').replace(/^CD/i, '');
function sameCinema(a, b) {
    const ka = [a.id, ...(a.keys || [])].map(key).filter(Boolean), kb = [b.id, ...(b.keys || [])].map(key).filter(Boolean);
    if (ka.some(k => kb.includes(k))) return true;
    const wa = words(a.name), wb = words(b.name); if (!wa.length || !wb.length) return false;
    const [short, long] = wa.length <= wb.length ? [wa, wb] : [wb, wa], shared = short.filter(w => long.includes(w)).length;
    return shared >= Math.min(2, short.length) && shared / short.length >= 0.75;
}
function minutesOf(t) {
    const m = String(t || '').toUpperCase().replace(/\s+/g, '').match(/^(\d{1,2})(?::(\d{2}))?(AM|PM)?$/);
    if (!m) return null;
    let h = +m[1]; const min = +(m[2] || 0);
    if (m[3] === 'PM' && h < 12) h += 12;
    if (m[3] === 'AM' && h === 12) h = 0;
    return h * 60 + min;
}
// Shows after midnight count as late that night
const dayMinutes = t => { const m = minutesOf(t); return m === null ? null : m < 300 ? m + 1440 : m; };
const timeOk = (w, t) => {
    if (w.timeFrom || w.timeTo) { const b = dayMinutes(t); return b === null || ((!w.timeFrom || b >= dayMinutes(w.timeFrom)) && (!w.timeTo || b <= dayMinutes(w.timeTo))); }
    if (!w.time) return true; const a = minutesOf(w.time), b = minutesOf(t); return a === null || b === null || Math.abs(a - b) <= (w.timeWindow ?? 45);
};
const rupees = n => '₹' + n.toLocaleString('en-IN');
const priceText = p => !p.length ? '' : Math.min(...p) === Math.max(...p) ? rupees(Math.min(...p)) : `${rupees(Math.min(...p))}–${rupees(Math.max(...p))}`;
const prettyDate = iso => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

// RCB: the shop's match list, read as the site reads it (public/shared/rcb.mjs in the site)
const TEAMS = [['CSK', 'CHENNAI|\\bCSK\\b|SUPER KINGS'], ['MI', 'MUMBAI|\\bMI\\b'], ['KKR', 'KOLKATA|\\bKKR\\b|KNIGHT RIDERS'], ['DC', 'DELHI|\\bDC\\b|CAPITALS'],
    ['PBKS', 'PUNJAB|\\bPBKS\\b'], ['RR', 'RAJASTHAN|\\bRR\\b'], ['SRH', 'HYDERABAD|\\bSRH\\b|SUNRISERS'], ['GT', 'GUJARAT|\\bGT\\b|TITANS'], ['LSG', 'LUCKNOW|\\bLSG\\b|SUPER GIANTS']];
const normName = s => String(s || '').toUpperCase().replace(/\(R\)/g, ' ').replace(/[^A-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
const teamOf = name => (TEAMS.find(([, m]) => new RegExp(m).test(' ' + normName(name) + ' ')) || [''])[0];
const clean = (s, n = 120) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
function readEvent(e) {
    const name = clean(e.event_Name || e.eventName), button = clean(e.event_Button_Text || e.eventButtonText, 40);
    return { code: clean(e.event_Code ?? e.eventCode, 40), name, when: clean(e.event_Display_Date || e.eventDisplayDate, 60), button,
        price: clean(e.event_Price_Range || e.eventPriceRange, 60), opponent: teamOf(name), onSale: /\bBUY\b|\bBOOK\b/i.test(button) };
}
// One match (its code), any home match against a team, or any home match
const eventFits = (w, e) => e.onSale && (w.match && w.match.code ? String(w.match.code) === e.code : w.opponent ? e.opponent === w.opponent : !!e.opponent);
async function rcbEvents() {
    const r = await fetchFn(RCB_EVENTS, { signal: AbortSignal.timeout(8000),
        headers: { accept: 'application/json, text/plain, */*', 'user-agent': DESKTOP_UA, origin: 'https://shop.royalchallengers.com', referer: 'https://shop.royalchallengers.com/' } });
    if (!r.ok) throw new Error(`the RCB shop answered ${r.status}`);
    const data = await r.json().catch(() => null);
    if (!data) throw new Error('the RCB shop sent something unreadable');
    return (Array.isArray(data.result) ? data.result : []).map(readEvent).filter(e => e.code && e.name);
}

// ---------- the checks ----------
// Movies: every waiting watch, every date it wants (or that District has on sale)
async function checkMovies(watches, topic, done) {
    let error = '';
    for (const w of watches) {
        if (done.has(w.id)) continue;
        try {
            const dates = w.dates?.length ? w.dates : await datesOnSale(w.movieUrl);
            const found = [];
            for (const date of dates) {
                for (const c of await showsOn(w.movieUrl, date)) {
                    if (w.theatres.length && !w.theatres.some(t => sameCinema(t, c))) continue;
                    const shows = c.sessions.filter(s => s.avail !== 0 && w.formats.some(f => formatMatches(f, [s.format, s.audi].filter(Boolean))) && timeOk(w, s.time)
                        && (!w.language || !s.language || s.language.toLowerCase().startsWith(w.language.toLowerCase().slice(0, 4)))); // your language, when District says
                    if (shows.length) found.push({ date, cinema: c.name, cinemaId: c.id, shows: shows.slice(0, 6).map(s => ({ time: s.time, format: s.format, audi: s.audi, prices: priceText(s.prices) })) });
                }
            }
            if (!found.length) continue;
            // Tapping the alert opens TicketBookie, which takes you to the show (and with Auto-Book, to payment with your seats)
            const link = /^https:\/\/[^/]+\/\?book=/.test(w.bookUrl || '') ? w.bookUrl : `${w.movieUrl}?fromdate=${found[0].date}`;
            const lines = found.slice(0, 4).map(m => `${m.cinema}, ${prettyDate(m.date)}: ${m.shows.slice(0, 4).map(s => s.time + (s.format ? ` (${s.format})` : '')).join(', ')}`);
            const message = [`Booking is open for ${w.movieTitle}.`, ...lines, found[0].shows[0].prices ? `Tickets ${found[0].shows[0].prices}` : '', w.seatsNote ? `Seats you wanted: ${w.seatsNote}` : '', `Book: ${link}`].filter(Boolean).join('\n');
            const to = w.topic || topic; // ntfy rings at once; your site sends the phone and computer alerts
            const rang = to ? await ring(to, `BOOKING OPEN: ${w.movieTitle}`.slice(0, 120), message, link).catch(() => false) : false;
            done.add(w.id);
            log(`Movies: booking is open for a watch${to ? (rang ? ' (ntfy rung)' : ' (ntfy didn’t answer)') : ''}`);
            await site(`watches/found?id=${encodeURIComponent(w.id)}`, { found: found.slice(0, 12), rang }).catch(e => log('Couldn’t tell your site:', e.message));
        } catch (e) { error = `${w.movieTitle}: ${e.message}`; logProblem('movies', `Movies: a check failed: ${e.message}`); }
    }
    return error;
}
// RCB: one read of the shop's list covers every watch
async function checkRcb(watches, done) {
    const waiting = watches.filter(w => !done.has(w.id));
    if (!waiting.length) return '';
    let events;
    try { events = await rcbEvents(); } catch (e) { logProblem('rcb', `RCB: the check failed: ${e.message}`); return `RCB shop: ${e.message}`; }
    for (const w of waiting) {
        const fit = events.filter(e => eventFits(w, e));
        if (!fit.length) continue;
        done.add(w.id);
        log('RCB: a match you watch is on sale');
        await site(`watches/found?id=${encodeURIComponent(w.id)}`, { found: fit.slice(0, 4).map(({ code, name, when, button, price }) => ({ code, name, when, button, price })) })
            .catch(e => { done.delete(w.id); log('Couldn’t tell your site (trying again):', e.message); });
    }
    return '';
}
// Trains: your site sends the reminder; this only calls at the right minute
async function remind(r) {
    try {
        const res = await site(`watches/remind?id=${encodeURIComponent(r.id)}`, {});
        log(`Trains: ${res.sent ? plural(res.sent, 'reminder') + ' sent' : 'nothing was due'}`);
        return '';
    } catch (e) { log('Trains: a reminder failed:', e.message); return `Train reminder: ${e.message}`; }
}

// ---------- one run ----------
async function main() {
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(SITE) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(SITE)) {
        console.error('Add your site address as the SITE_URL secret (like https://your-site.vercel.app), with nothing after the name.'); process.exit(1);
    }
    if (!KEY) { console.error('Add the CHECKER_KEY secret: copy it from TicketBookie → Settings → Automatic Checks.'); process.exit(1); }
    let list;
    try { list = await site('checker?from=github&last=0&n=0&v=3&lists=1'); } // v=3: everyone's watches, RCB matches and train reminders
    catch (e) { console.error('Couldn’t reach your site:', e.message); process.exit(1); }
    if (list.lists) await sendLists(); // lists=1: your site asks for District's movie list when its own is old
    const movies = list.items || [], rcb = list.rcb || [], trains = list.trains || [];
    const started = now(), pollUntil = started + RUN_MINUTES * 60e3, stayUntil = started + STAY_MINUTES * 60e3;
    // Reminders this run can send at the minute; later ones are for the next run (your site sends any that are late)
    const reminders = trains.flatMap(t => (t.reminders || []).map(r => ({ id: t.id, at: +r.at }))).filter(r => r.at && r.at - EARLY <= stayUntil).sort((a, b) => a.at - b.at);
    log(`Waiting: ${plural(movies.length, 'movie watch')}, ${plural(rcb.length, 'RCB watch')}, ${plural(reminders.length, 'train reminder')} due in this run`);
    if (!movies.length && !rcb.length && !reminders.length) {
        if (list.problem) await site(`checker?from=github&last=${now()}&n=1&error=&v=3`).catch(() => {}); // nothing to check: the last problem is over
        return;
    }
    const errors = { movies: '', rcb: '', trains: '' };
    // Each reminder on its own timer, so a slow District check never makes one late
    const timers = reminders.map(r => sleep(r.at - EARLY - now()).then(() => remind(r)).then(e => { if (e) errors.trains = e; }));
    const moviesDone = new Set(), rcbDone = new Set();
    let checks = 0, movieAt = movies.length ? started : Infinity, rcbAt = rcb.length ? started : Infinity;
    // Polls District and the RCB shop until the run's time is up (or longer while it waits for a reminder: free extra checks)
    const until = Math.max(pollUntil, ...reminders.map(r => r.at - EARLY));
    for (;;) {
        if (moviesDone.size === movies.length) movieAt = Infinity;
        if (rcbDone.size === rcb.length) rcbAt = Infinity;
        const next = Math.min(movieAt, rcbAt);
        if (next >= until) break;
        if (next > now()) await sleep(next - now());
        if (rcbAt <= now()) { errors.rcb = await checkRcb(rcb, rcbDone); checks++; rcbAt = Math.max(rcbAt + RCB_EVERY, now() + 1e3); }
        if (movieAt <= now()) { errors.movies = await checkMovies(movies, list.topic || '', moviesDone); checks++; movieAt = Math.max(movieAt + MOVIES_EVERY, now() + 1e3); }
    }
    await Promise.all(timers);
    // Your site only hears back when something went wrong, or a problem from before is over (the free plans count every call)
    const problem = [errors.movies, errors.rcb, errors.trains].filter(Boolean).join(' · ').slice(0, 160);
    if (problem || list.problem) await site(`checker?from=github&last=${now()}&n=${Math.max(1, checks)}&error=${encodeURIComponent(problem)}&v=3`).catch(() => {});
    log(`Done: ${plural(checks, 'check')}${reminders.length ? `, ${plural(reminders.length, 'reminder call')}` : ''}${problem ? ' (with a problem: see your site)' : ''}`);
}
await main();
