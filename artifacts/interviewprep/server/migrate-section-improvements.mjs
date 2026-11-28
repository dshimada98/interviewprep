import { pathToFileURL } from 'node:url';
import { pool } from './db.mjs';

/** Preserve plain notes; remove list markers and attach continuation lines. */
export function splitLegacyImprovement(note) {
  if (!note?.trim()) return [];
  const lines = note.split(/\r?\n/);
  const marker = /^\s*(?:\d+\.|[-*•])\s*/;
  if (!lines.some(line => marker.test(line))) return [note.trim()];
  const points = [];
  let current = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (marker.test(line)) {
      if (current.length) points.push(current.join('\n').trim());
      current = [line.replace(marker, '').trim()];
    } else current.push(line.trim());
  }
  if (current.length) points.push(current.join('\n').trim());
  return points.filter(Boolean);
}

// Optional IDs let automated tests migrate only their own fixtures.
// The CLI migrates all pending rows, atomically, before the new app is started.
export async function migrateSectionImprovements({ sectionScoreIds = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('interviewprep-section-improvements'))");
    const { rows } = await client.query(`SELECT id,to_improve FROM section_scores
      WHERE improvements_migrated_at IS NULL AND ($1::int[] IS NULL OR id=ANY($1))
      ORDER BY id FOR UPDATE`, [sectionScoreIds]);
    const result = { split_notes: 0, single_notes: 0, empty_notes: 0, points_created: 0 };
    const parsed = rows.map(row => ({ ...row, points: splitLegacyImprovement(row.to_improve) }));
    const blocked = parsed.filter(row => row.points.length > 15 || row.points.some(p => [...p].length > 300));
    if (blocked.length) throw new Error(
      `${blocked.length} legacy section notes exceed the new point limits. Migration rolled back; originals are unchanged. Review those notes before retrying.`);
    for (const row of parsed) {
      for (const [i, text] of row.points.entries()) {
        await client.query('INSERT INTO section_improvements(section_score_id,text,position) VALUES ($1,$2,$3)',
          [row.id, text, i + 1]);
      }
      await client.query('UPDATE section_scores SET improvements_migrated_at=now() WHERE id=$1', [row.id]);
      if (row.points.length > 1) result.split_notes++;
      else if (row.points.length === 1) result.single_notes++;
      else result.empty_notes++;
      result.points_created += row.points.length;
    }
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await migrateSectionImprovements())); }
  finally { await pool.end(); }
}
