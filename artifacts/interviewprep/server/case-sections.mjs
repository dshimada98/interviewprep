import { pool } from './db.mjs';
import { sectionSubtitles } from './rubric-defaults.mjs';
import { improvementsSql, successesSql, replaceSectionPoints } from './section-improvements.mjs';

export const caseSectionSeeds = [
  'Introduction', 'Framework', 'Exhibits', 'Math', 'Brainstorm',
  'Recommendation', 'Driving the case forward', 'Delivery',
];

export async function seedCaseSections(database = pool) {
  await database.query(
    `INSERT INTO case_sections (name, display_order)
     SELECT name, position::integer FROM unnest($1::text[]) WITH ORDINALITY AS seeds(name, position)
     ON CONFLICT (name) DO NOTHING`,
    [caseSectionSeeds],
  );
}

export async function getCaseSections(database = pool) {
  return (await database.query('SELECT id, name, display_order FROM case_sections ORDER BY display_order, id'))
    .rows.map(s => ({ ...s, subtitle: sectionSubtitles[s.name] ?? '' }));
}

// Parent ownership must already be established by the session handler.
export async function readSectionScores(database, sessionId) {
  return (await database.query(
    `SELECT ss.id, ss.section_id, ss.score, ss.went_well, ss.to_improve,
       cs.name AS section_name, cs.display_order, ${improvementsSql} AS improvements,
       ${successesSql} AS successes
     FROM section_scores ss JOIN case_sections cs ON cs.id=ss.section_id
     WHERE ss.session_id=$1 ORDER BY cs.display_order, cs.id`,
    [sessionId],
  )).rows;
}

// Called inside the same transaction as the parent session write.
export async function replaceSectionScores(database, sessionId, scores) {
  await database.query('DELETE FROM section_scores WHERE session_id=$1 AND NOT(section_id=ANY($2::int[]))',
    [sessionId, scores.map(s => s.section_id)]);
  for (const section of scores) {
    const { rows } = await database.query(
      `INSERT INTO section_scores (session_id,section_id,score,improvements_migrated_at,successes_migrated_at)
       VALUES ($1,$2,$3,now(),now()) ON CONFLICT (session_id,section_id)
       DO UPDATE SET score=excluded.score,improvements_migrated_at=now(),successes_migrated_at=now()
       RETURNING id`, [sessionId, section.section_id, section.score]);
    await replaceSectionPoints(database, rows[0].id, section.improvements ?? [], 'improvements');
    await replaceSectionPoints(database, rows[0].id, section.successes ?? [], 'successes');
  }
}
