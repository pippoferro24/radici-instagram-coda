// Pubblicatore della coda Instagram + Facebook di iRadici — gira su GitHub Actions ogni 10 minuti.
// Usa SOLO la Graph API ufficiale (graph.facebook.com), con i token nei GitHub Secrets.
//
// Per ogni coda/<AAAA-MM-GG>/post.json:
//   - stato "sospeso"            → salta
//   - pubblicato.json (Instagram) e pubblicato-facebook.json (Pagina FB) presenti → già fatto, salta
//     (le due piattaforme sono indipendenti: se una fallisce, riprova solo quella)
//   - ora >= orario - ANTICIPO e ora - orario <= RITARDO_MAX → pubblica
//   - oltre RITARDO_MAX senza pubblicazione → segna "saltato" e fa fallire il job (arriva una mail da GitHub)
//
// Modalità:  node publisher/publish.mjs            (pubblica ciò che è dovuto)
//            node publisher/publish.mjs --check    (verifica token, immagini raggiungibili e mostra la coda; non pubblica)
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CODA = path.join(ROOT, 'coda');
const V = process.env.META_GRAPH_VERSION || 'v27.0';
const G = `https://graph.facebook.com/${V}`;
const IG = process.env.IG_USER_ID;
const FB = process.env.FB_PAGE_ID; // se manca, si pubblica solo su Instagram
const TOKENS = [process.env.META_PAGE_TOKEN, process.env.META_LONG_USER_TOKEN].filter(Boolean);
const REPO = process.env.GITHUB_REPOSITORY; // owner/nome
const BRANCH = process.env.GITHUB_REF_NAME || 'main';
const ANTICIPO_MIN = 6;      // può uscire fino a 6 minuti prima (il cron di GitHub tende a ritardare)
const RITARDO_MAX_MIN = 180; // oltre 3 ore di ritardo non pubblica più e avvisa
const CHECK = process.argv.includes('--check');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function romeToUtc(date, time) {
  const naive = new Date(`${date}T${time}:00Z`);
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const p = Object.fromEntries(fmt.formatToParts(naive).map((x) => [x.type, x.value]));
  const asRome = new Date(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`);
  return new Date(naive.getTime() - (asRome - naive));
}

let tokenIdx = 0;
async function graph(method, p, params = {}) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const body = new URLSearchParams({ ...params, access_token: TOKENS[tokenIdx] });
    const url = method === 'GET' ? `${G}/${p}?${body}` : `${G}/${p}`;
    let j;
    try {
      const r = await fetch(url, method === 'GET' ? {} : { method, body });
      j = await r.json();
    } catch (e) {
      if (attempt === 4) throw e;
      await sleep(5000 * attempt); continue;
    }
    if (!j.error) return j;
    const code = j.error.code;
    // token non valido → prova il token di riserva
    if ((code === 190 || code === 10 || code === 200) && tokenIdx < TOKENS.length - 1) { tokenIdx++; continue; }
    if ((j.error.is_transient || code === 2 || code === 4 || code === 9007) && attempt < 4) { await sleep(10000 * attempt); continue; }
    // segreti mai nei log: il messaggio di errore di Meta non contiene il token
    throw new Error(`Graph ${p}: ${j.error.message} (code ${code}${j.error.error_subcode ? '/' + j.error.error_subcode : ''})`);
  }
}

async function waitReady(id) {
  for (let i = 0; i < 30; i++) {
    const s = await graph('GET', id, { fields: 'status_code' });
    if (s.status_code === 'FINISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error(`contenitore ${id}: ${s.status_code}`);
    await sleep(10000);
  }
  throw new Error(`contenitore ${id}: timeout`);
}

const imageUrl = (dir, f) => `https://raw.githubusercontent.com/${REPO}/${BRANCH}/coda/${dir}/${f}`;

async function container(params) {
  try { return (await graph('POST', `${IG}/media`, params)).id; } catch (e) {
    // se alt_text non fosse accettato, riprova senza (il post è più importante dell'alt)
    if (params.alt_text && /alt_text/i.test(e.message)) { const { alt_text, ...rest } = params; log('  alt_text rifiutato, riprovo senza'); return (await graph('POST', `${IG}/media`, rest)).id; }
    throw e;
  }
}

async function alreadyOnInstagram(caption) {
  const recent = await graph('GET', `${IG}/media`, { fields: 'id,caption,permalink,timestamp', limit: '10' });
  const head = caption.slice(0, 80);
  return (recent.data || []).find((m) => (m.caption || '').slice(0, 80) === head);
}

async function publish(dir, p) {
  const files = fs.readdirSync(path.join(CODA, dir)).filter((f) => /^slide-\d+\.jpg$/.test(f)).sort();
  if (!files.length || files.length > 20) throw new Error(`${dir}: ${files.length} immagini JPG`);
  const caption = `${p.caption.trim()}\n\n${(p.hashtags || []).join(' ')}`;
  const dup = await alreadyOnInstagram(caption);
  if (dup) { log(`  già presente su Instagram (${dup.permalink}), registro senza ripubblicare`); return { media_id: dup.id, permalink: dup.permalink, nota: 'trovato già pubblicato' }; }
  const alt = (p.alt || '').slice(0, 1000);
  let creation;
  if (files.length === 1) {
    creation = await container({ image_url: imageUrl(dir, files[0]), caption, ...(alt ? { alt_text: alt } : {}) });
  } else {
    const children = [];
    for (const f of files) { children.push(await container({ image_url: imageUrl(dir, f), is_carousel_item: 'true', ...(alt ? { alt_text: alt } : {}) })); await sleep(1500); }
    for (const c of children) await waitReady(c);
    creation = await container({ media_type: 'CAROUSEL', children: children.join(','), caption });
  }
  await waitReady(creation);
  const pub = await graph('POST', `${IG}/media_publish`, { creation_id: creation });
  const info = await graph('GET', pub.id, { fields: 'permalink,timestamp' });
  return { media_id: pub.id, permalink: info.permalink, timestamp: info.timestamp };
}

// ---------- Facebook (Pagina) ----------
// Serve il Page token con il permesso pages_manage_posts.
async function alreadyOnFacebook(message) {
  const recent = await graph('GET', `${FB}/posts`, { fields: 'id,message,permalink_url', limit: '10' });
  const head = message.slice(0, 80);
  return (recent.data || []).find((m) => (m.message || '').slice(0, 80) === head);
}

async function publishFacebook(dir, p) {
  const files = fs.readdirSync(path.join(CODA, dir)).filter((f) => /^slide-\d+\.jpg$/.test(f)).sort();
  if (!files.length) throw new Error(`${dir}: nessuna immagine JPG`);
  const message = `${p.caption.trim()}\n\n${(p.hashtags || []).join(' ')}`;
  const dup = await alreadyOnFacebook(message);
  if (dup) { log(`  già presente su Facebook (${dup.permalink_url}), registro senza ripubblicare`); return { post_id: dup.id, permalink: dup.permalink_url, nota: 'trovato già pubblicato' }; }
  const alt = (p.alt || '').slice(0, 1000);
  let postId;
  if (files.length === 1) {
    const r = await graph('POST', `${FB}/photos`, { url: imageUrl(dir, files[0]), caption: message, published: 'true', ...(alt ? { alt_text_custom: alt } : {}) });
    postId = r.post_id || r.id;
  } else {
    // più foto in un unico post: carico le foto non pubblicate, poi un post con attached_media
    const params = { message, published: 'true' };
    for (const [i, f] of files.entries()) {
      const r = await graph('POST', `${FB}/photos`, { url: imageUrl(dir, f), published: 'false', ...(alt ? { alt_text_custom: alt } : {}) });
      params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: r.id });
      await sleep(1000);
    }
    postId = (await graph('POST', `${FB}/feed`, params)).id;
  }
  const info = await graph('GET', postId, { fields: 'permalink_url,created_time' }).catch(() => ({}));
  return { post_id: postId, permalink: info.permalink_url, timestamp: info.created_time };
}

async function main() {
  const now = Date.now();
  const dirs = fs.existsSync(CODA) ? fs.readdirSync(CODA).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort() : [];
  let failures = 0;
  // nessun post dovuto → esce subito, senza chiamare Meta (e senza email di errore)
  const due = dirs.filter((d) => {
    const igDone = fs.existsSync(path.join(CODA, d, 'pubblicato.json'));
    const fbDone = !FB || fs.existsSync(path.join(CODA, d, 'pubblicato-facebook.json'));
    if (igDone && fbDone) return false;
    const p = JSON.parse(fs.readFileSync(path.join(CODA, d, 'post.json'), 'utf8'));
    return p.stato === 'programmato' && now >= romeToUtc(p.date, p.time).getTime() - ANTICIPO_MIN * 60e3;
  });
  if (!CHECK && !due.length) { log(`Niente da pubblicare ora (${dirs.length} post in coda).`); return; }
  if (!IG || !TOKENS.length) throw new Error('Mancano i secrets IG_USER_ID / META_PAGE_TOKEN (node scripts/coda/secrets.mjs)');

  if (CHECK) {
    const me = await graph('GET', IG, { fields: 'username,followers_count' });
    log(`Token OK → @${me.username} (${me.followers_count} follower)`);
    const lim = await graph('GET', `${IG}/content_publishing_limit`, { fields: 'quota_usage,config' }).catch((e) => ({ error: e.message }));
    log('Limite pubblicazioni:', JSON.stringify(lim.data?.[0] || lim));
  }
  if (CHECK) {
    if (!FB) log('Facebook: FB_PAGE_ID non impostato, si pubblica solo su Instagram');
    else {
      const pg = await graph('GET', FB, { fields: 'name,followers_count' }).catch((e) => ({ error: e.message }));
      log(pg.error ? `Facebook: ERRORE ${pg.error}` : `Facebook OK → Pagina «${pg.name}» (${pg.followers_count ?? '?'} follower)`);
    }
  }

  for (const dir of dirs) {
    const base = path.join(CODA, dir);
    const p = JSON.parse(fs.readFileSync(path.join(base, 'post.json'), 'utf8'));
    const when = romeToUtc(p.date, p.time).getTime();
    const doneFile = path.join(base, 'pubblicato.json');
    const fbFile = path.join(base, 'pubblicato-facebook.json');
    const needIG = !fs.existsSync(doneFile);
    const needFB = !!FB && !fs.existsSync(fbFile);
    if (!needIG && !needFB) continue;
    if (p.stato === 'sospeso') { if (CHECK) log(`${dir} ${p.time} SOSPESO`); continue; }
    if (p.stato === 'saltato') continue;

    if (CHECK) {
      const jpgs = fs.readdirSync(base).filter((f) => /^slide-\d+\.jpg$/.test(f));
      const heads = await Promise.all(jpgs.map(async (f) => (await fetch(imageUrl(dir, f), { method: 'HEAD' })).status));
      log(`${dir} ${p.time} ${p.format} ${jpgs.length} img — immagini raggiungibili: ${heads.every((s) => s === 200) ? 'sì' : 'NO ' + heads.join(',')} — ${p.theme}`);
      continue;
    }
    if (now < when - ANTICIPO_MIN * 60e3) continue;
    if (now - when > RITARDO_MAX_MIN * 60e3) {
      log(`✗ ${dir}: oltre ${RITARDO_MAX_MIN} minuti di ritardo, NON pubblico (${[needIG && 'Instagram', needFB && 'Facebook'].filter(Boolean).join(' + ')}).`);
      if (needIG) { p.stato = 'saltato'; fs.writeFileSync(path.join(base, 'post.json'), JSON.stringify(p, null, 2) + '\n'); }
      else fs.writeFileSync(fbFile, JSON.stringify({ saltato: true, motivo: `oltre ${RITARDO_MAX_MIN} minuti di ritardo`, alle: new Date().toISOString() }, null, 2) + '\n');
      failures++; continue;
    }
    if (needIG) {
      log(`→ Instagram ${dir} (${p.time} Europe/Rome): ${p.theme}`);
      try {
        const res = await publish(dir, p);
        fs.writeFileSync(doneFile, JSON.stringify({ ...res, pubblicato_alle: new Date().toISOString() }, null, 2) + '\n');
        log(`✓ ${dir} Instagram: ${res.permalink}`);
      } catch (e) { failures++; log(`✗ ${dir} Instagram: ${e.message}`); }
    }
    if (needFB) {
      log(`→ Facebook ${dir}: ${p.theme}`);
      try {
        const res = await publishFacebook(dir, p);
        fs.writeFileSync(fbFile, JSON.stringify({ ...res, pubblicato_alle: new Date().toISOString() }, null, 2) + '\n');
        log(`✓ ${dir} Facebook: ${res.permalink || res.post_id}`);
      } catch (e) { failures++; log(`✗ ${dir} Facebook: ${e.message}`); }
    }
  }
  if (failures) process.exit(1);
}

main().catch((e) => { console.error('Errore:', e.message); process.exit(1); });
