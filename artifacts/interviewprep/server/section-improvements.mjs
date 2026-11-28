export const pointTooLong = 'Please keep each point under 300 characters.';
export const tooManyPoints = "That's a lot of points for one section. Try combining a few.";

const tables = { improvements: 'section_improvements', successes: 'section_successes' };
function pointTable(kind) {
  if (!Object.hasOwn(tables, kind)) throw new Error('Unknown section point kind.');
  return tables[kind];
}

// ss is always an ownership-scoped section_scores alias in the calling query.
function pointListSql(kind) {
  return `coalesce((SELECT json_agg(json_build_object(
  'id',i.id,'text',i.text,'position',i.position,'created_at',i.created_at) ORDER BY i.position,i.id)
  FROM ${pointTable(kind)} i WHERE i.section_score_id=ss.id),'[]'::json)`;
}
export const improvementsSql = pointListSql('improvements');
export const successesSql = pointListSql('successes');

// Parent-session ownership and row lock have already been established.
// Preserve identities for unchanged points, including callers that omit IDs.
export async function replaceSectionPoints(database, sectionScoreId, points, kind) {
  const table = pointTable(kind);
  const existing = (await database.query(
    `SELECT id,text FROM ${table} WHERE section_score_id=$1 ORDER BY position,id FOR UPDATE`,
    [sectionScoreId],
  )).rows;
  const used = new Set();
  const next = points.map(p => {
    const match = p.id ? existing.find(i => i.id === p.id)
      : existing.find(i => !used.has(i.id) && i.text === p.text);
    if (p.id && !match) throw new Error('The section point changed before it could be saved.');
    if (match) used.add(match.id);
    return { ...p, id: match?.id };
  });
  await database.query(`DELETE FROM ${table} WHERE section_score_id=$1 AND NOT(id=ANY($2::int[]))`,
    [sectionScoreId, [...used]]);
  for (const [i, p] of next.entries()) {
    if (p.id) await database.query(
      `UPDATE ${table} SET text=$1,position=$2 WHERE id=$3 AND section_score_id=$4`,
      [p.text, i + 1, p.id, sectionScoreId]);
    else await database.query(`INSERT INTO ${table}(section_score_id,text,position) VALUES ($1,$2,$3)`,
      [sectionScoreId, p.text, i + 1]);
  }
}
