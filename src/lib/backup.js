// Daily backup: full DB dump JSON to private R2 bucket, GFS retention.
// Contains password hashes (needed for restore) — bucket must stay private.
// Validation gate: a backup is only written/promoted if it parses and
// has users>=1, wallets>0, transactions>0, and its tx count has not
// dropped >10% vs the previous good backup. Annual copies are taken
// only from a validated backup and never overwritten.
export const BACKUP_TABLES = ['users','wallets','categories','labels','wallet_members',
  'transactions','transaction_labels','scheduled_transactions','scheduled_posting_log',
  'invites','api_tokens','recovery_codes'];
export async function dumpDatabase(db) {
  const tables = {};
  for (const t of BACKUP_TABLES) {
    try { tables[t] = (await db.prepare(`SELECT * FROM ${t}`).all()).results; }
    catch { tables[t] = []; }
  }
  return { version: 1, exported_at: new Date().toISOString(), tables };
}
export function backupStats(dump) {
  const tx = dump?.tables?.transactions || [];
  return {
    users: (dump?.tables?.users || []).length,
    wallets: (dump?.tables?.wallets || []).length,
    transactions: tx.length,
    total_cents: tx.reduce((a, t) => a + (t.type === 'income' ? t.amount_cents : t.type === 'expense' ? -t.amount_cents : 0), 0),
  };
}
export function validateBackup(dump, prevStats = null) {
  let parsed = dump;
  if (typeof dump === 'string') { try { parsed = JSON.parse(dump); } catch { return { ok: false, reason: 'does not parse as JSON' }; } }
  const s = backupStats(parsed);
  if (s.users < 1) return { ok: false, reason: 'no users (blank?)', stats: s };
  if (s.wallets < 1) return { ok: false, reason: 'no wallets (blank?)', stats: s };
  if (s.transactions < 1) return { ok: false, reason: 'no transactions (blank?)', stats: s };
  if (prevStats && prevStats.transactions > 0 && s.transactions < prevStats.transactions * 0.9)
    return { ok: false, reason: `transaction count dropped ${prevStats.transactions} -> ${s.transactions} (>10%)`, stats: s };
  return { ok: true, stats: s };
}
// GFS retention: daily keep 30, monthly keep 12, annual indefinite (never pruned).
export function backupKeysToPrune(keys) {
  const daily = keys.filter(k => /^daily\/\d{4}-\d{2}-\d{2}\.json$/.test(k)).sort();
  const monthly = keys.filter(k => /^monthly\/\d{4}-\d{2}\.json$/.test(k)).sort();
  return [...daily.slice(0, -30), ...monthly.slice(0, -12)];
}
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function readManifest(env) {
  try { const o = await env.BACKUPS.get('manifest.json'); return o ? JSON.parse(await o.text()) : null; }
  catch { return null; }
}
export async function runBackup(env, dateStr) {
  if (!env.BACKUPS) return { skipped: 'no R2 binding' };
  const prev = await readManifest(env);
  const dump = await dumpDatabase(env.DB);
  const body = JSON.stringify(dump);
  const v = validateBackup(body, prev?.stats || null);
  if (!v.ok) {
    // Keep previous good backup untouched; record rejection in manifest status.
    const manifest = { ...(prev || {}), last_attempt: dateStr, last_rejected: { date: dateStr, reason: v.reason, stats: v.stats } };
    await env.BACKUPS.put('manifest.json', JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
    return { rejected: v.reason, stats: v.stats, kept_previous: prev?.last_good || null };
  }
  // Same-date rerun only replaces if count >= existing.
  const key = `daily/${dateStr}.json`;
  const existing = await env.BACKUPS.head(key).catch(() => null);
  if (existing && prev?.last_good?.key === key && v.stats.transactions < prev.stats.transactions)
    return { rejected: 'same-date rerun has fewer transactions than existing good backup', kept_previous: key };
  // Write temp, re-read + verify, then promote to final.
  const tmpKey = `tmp/${dateStr}.json`;
  await env.BACKUPS.put(tmpKey, body, { httpMetadata: { contentType: 'application/json' } });
  const back = await env.BACKUPS.get(tmpKey);
  const check = validateBackup(back ? await back.text() : '', prev?.stats || null);
  if (!check.ok) { await env.BACKUPS.delete(tmpKey); return { rejected: 're-read verification failed: ' + check.reason }; }
  await env.BACKUPS.put(key, body, { httpMetadata: { contentType: 'application/json' } });
  await env.BACKUPS.delete(tmpKey);
  const promoted = [key];
  // Monthly: 1st-of-month validated copy, never overwrite existing.
  if (dateStr.endsWith('-01')) {
    const mk = `monthly/${dateStr.slice(0, 7)}.json`;
    if (!(await env.BACKUPS.head(mk).catch(() => null))) { await env.BACKUPS.put(mk, body); promoted.push(mk); }
  }
  // Annual: for the year just ended. Jan 1 validated backup becomes
  // annual/<previous year>.json; if Jan 1 was invalid, the first valid
  // backup after it is promoted instead. Never overwrite an annual.
  const year = Number(dateStr.slice(0, 4));
  const annualKey = `annual/${year - 1}.json`;
  if (dateStr >= `${year}-01-01` && !(await env.BACKUPS.head(annualKey).catch(() => null))) {
    // Only promote in January, from a validated backup.
    if (dateStr.slice(5, 7) === '01') { await env.BACKUPS.put(annualKey, body); promoted.push(annualKey); }
  }
  const manifest = {
    last_good: { key, date: dateStr, promoted },
    stats: v.stats, sha256: await sha256Hex(body), bytes: body.length,
    last_attempt: dateStr, last_rejected: prev?.last_rejected || null,
  };
  await env.BACKUPS.put('manifest.json', JSON.stringify(manifest), { httpMetadata: { contentType: 'application/json' } });
  try {
    await env.DB.prepare('INSERT OR REPLACE INTO backup_log (backup_date, object_key, bytes) VALUES (?, ?, ?)')
      .bind(dateStr, key, body.length).run();
  } catch {}
  try {
    let keys = [];
    for (const prefix of ['daily/', 'monthly/', 'annual/']) {
      const listed = await env.BACKUPS.list({ prefix });
      keys.push(...(listed.objects || []).map(o => o.key));
    }
    for (const k of backupKeysToPrune(keys)) await env.BACKUPS.delete(k);
  } catch {}
  return { key, bytes: body.length, stats: v.stats, promoted };
}
export async function backupStatus(env) {
  if (!env.BACKUPS) return { configured: false };
  const m = await readManifest(env);
  return { configured: true, last_good: m?.last_good || null, stats: m?.stats || null,
    last_attempt: m?.last_attempt || null, last_rejected: m?.last_rejected || null };
}
