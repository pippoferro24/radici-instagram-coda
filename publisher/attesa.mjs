// Il cron di GitHub parte in realtà ogni 3-6 ore. Se un post programmato è vicino, questo script
// tiene sveglio il job fino all'orario, poi publish.mjs pubblica. Non pubblica nulla da solo.
// Ogni 5 minuti rilegge la coda da GitHub, così sospensioni e modifiche fatte nel frattempo valgono.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CODA = path.join(ROOT, 'coda');
const ATTESA_MAX = 340 * 60e3; // un job GitHub dura al massimo 6 ore
const fine = Date.now() + ATTESA_MAX;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function romeToUtc(date, time) {
  const naive = new Date(`${date}T${time}:00Z`);
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const p = Object.fromEntries(fmt.formatToParts(naive).map((x) => [x.type, x.value]));
  return naive.getTime() - (new Date(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`) - naive);
}

// prossimo orario tra i post programmati e non ancora usciti su Instagram
function prossimo() {
  const t = fs.readdirSync(CODA).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .filter((d) => !fs.existsSync(path.join(CODA, d, 'pubblicato.json')))
    .map((d) => JSON.parse(fs.readFileSync(path.join(CODA, d, 'post.json'), 'utf8')))
    .filter((p) => p.stato === 'programmato')
    .map((p) => romeToUtc(p.date, p.time));
  return t.length ? Math.min(...t) : null;
}

for (;;) {
  const t = prossimo();
  if (t === null) { log('Nessun post programmato.'); break; }
  if (t <= Date.now()) { log('Post dovuto: si pubblica.'); break; }
  if (t > fine) { log(`Prossimo post ${new Date(t).toISOString()}: troppo lontano, ci pensa un'esecuzione successiva.`); break; }
  log(`Attendo il post delle ${new Date(t).toISOString()}`);
  await new Promise((r) => setTimeout(r, Math.min(5 * 60e3, t - Date.now() + 1000)));
  try { execFileSync('git', ['pull', '-q', '--rebase'], { cwd: ROOT, stdio: 'ignore' }); } catch { log('git pull non riuscito, riprovo al prossimo giro'); }
}
