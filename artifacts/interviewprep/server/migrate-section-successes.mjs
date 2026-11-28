import { pathToFileURL } from 'node:url';
import { pool } from './db.mjs';
import { splitLegacyImprovement } from './migrate-section-improvements.mjs';

// Match improvement-point conversion, but leave the original went_well untouched.
export async function migrateSectionSuccesses({ sectionScoreIds = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('interviewprep-section-successes'))");
    const { rows } = await client.query(`SELECT id,went_well FROM section_scores
      WHERE successes_migrated_at IS NULL AND ($1::int[] IS NULL OR id=ANY($1))
      ORDER BY id FOR UPDATE`, [sectionScoreIds]);
    const parsed = rows.map(row => ({ ...row, points: splitLegacyImprovement(row.went_well) }));
    const blocked = parsed.filter(row => row.points.length > 15 || row.points.some(p => [...p].length > 300));
    if (blocked.length) throw new Error(
      `${blocked.length} legacy what-went-well notes exceed the new point limits. Migration rolled back; originals are unchanged. Review those notes before retrying.`);
    const result = { split_notes: 0, single_notes: 0, empty_notes: 0, points_created: 0 };
    for (const row of parsed) {
      for (const [i, text] of row.points.entries()) {
        await client.query('INSERT INTO section_successes(section_score_id,text,position) VALUES ($1,$2,$3)',
          [row.id, text, i + 1]);
      }
      await client.query('UPDATE section_scores SET successes_migrated_at=now() WHERE id=$1', [row.id]);
      if (row.points.length > 1) result.split_notes++;
      else if (row.points.length) result.single_notes++;
      else result.empty_notes++;
      result.points_created += row.points.length;
    }
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await migrateSectionSuccesses())); }
  finally { await pool.end(); }
}
