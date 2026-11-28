import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { app, sessionStore } from '../artifacts/interviewprep/server/app.mjs';
import { pool } from '../artifacts/interviewprep/server/db.mjs';
import { seedQuestionTypes } from '../artifacts/interviewprep/server/question-types.mjs';
import { seedCaseSections } from '../artifacts/interviewprep/server/case-sections.mjs';
import { migrateSectionSuccesses } from '../artifacts/interviewprep/server/migrate-section-successes.mjs';

type Point = { id?: number; text: string };
const users: number[] = [], tokens: string[] = [];
let section: number, otherSection: number, type: number;
async function actor() {
  const agent = request.agent(app), status = await agent.get('/api/auth/status').expect(200);
  tokens.push(status.body.csrfToken);
  const password = 'success-points-test-password!';
  const r = await agent.post('/api/auth/signup').set('X-CSRF-Token', status.body.csrfToken)
    .send({ email: `success-${randomUUID()}@example.test`, password, confirmPassword: password }).expect(201);
  users.push(r.body.user.id); tokens.push(r.body.csrfToken);
  return { agent, id: r.body.user.id, token: r.body.csrfToken };
}
type Actor = Awaited<ReturnType<typeof actor>>;
function input(successes: Point[], improvements: Point[] = [{ text: 'Keep practicing' }]) {
  return { session_date: '2026-01-05', question_type_id: type, prompt: 'Success point practice',
    format: 'solo', overall_score: 3, went_well: 'Overall positive', to_improve: 'Overall focus',
    section_scores: [{ section_id: section, score: 3, successes, improvements }] };
}
const save = (a: Actor, points: Point[]) => a.agent.post('/api/sessions')
  .set('X-CSRF-Token', a.token).send(input(points));
const edit = (a: Actor, id: number, body: unknown) => a.agent.put(`/api/sessions/${id}`)
  .set('X-CSRF-Token', a.token).send(body);
const read = async (a: Actor, id: number) => (await a.agent.get(`/api/sessions/${id}`).expect(200)).body;
const texts = (s: { section_scores: { successes: Point[] }[] }) => s.section_scores[0].successes.map(p => p.text);
beforeAll(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Development tests only.');
  await seedQuestionTypes(); await seedCaseSections();
  section = (await pool.query("SELECT id FROM case_sections WHERE name='Framework'")).rows[0].id;
  otherSection = (await pool.query("SELECT id FROM case_sections WHERE name='Math'")).rows[0].id;
  type = (await pool.query("SELECT id FROM question_types WHERE kind='case' AND user_id IS NULL ORDER BY id LIMIT 1")).rows[0].id;
});
afterAll(async () => {
  try {
    await pool.query(`DELETE FROM login_sessions WHERE sess->>'csrfToken'=ANY($1::text[])
      OR (sess->>'userId')::int=ANY($2::int[])`, [tokens, users]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::int[])', [users]);
  } finally { sessionStore.close(); await pool.end(); }
});

describe('ordered what-went-well section points', () => {
  it('creates, edits, reorders and retries without duplicates or changes to improvement points/overall notes', async () => {
    const a = await actor(), session = (await save(a, ['Opening', 'Structure', 'Summary'].map(text => ({ text }))).expect(201)).body;
    const sc = session.section_scores[0], [first, , third] = sc.successes;
    expect(texts(session)).toEqual(['Opening', 'Structure', 'Summary']);
    expect(sc.went_well).toBeNull();
    const body = input([third, { ...first, text: 'Clear opening' }, { text: 'Math' }], sc.improvements);
    const updated = (await edit(a, session.id, body).expect(200)).body;
    expect(texts(updated)).toEqual(['Summary', 'Clear opening', 'Math']);
    expect(updated.section_scores[0].successes.slice(0, 2).map((p: Point) => p.id)).toEqual([third.id, first.id]);
    expect(updated.section_scores[0].improvements).toEqual(sc.improvements);
    const retried = (await edit(a, session.id, input(texts(updated).map(text => ({ text })), sc.improvements)).expect(200)).body;
    expect(retried.section_scores[0].successes).toEqual(updated.section_scores[0].successes);
    expect(retried.went_well).toBe('Overall positive');
    expect(retried.to_improve).toBe('Overall focus');
    expect((await a.agent.get('/api/checklist').expect(200)).body.open).toEqual([]);
  });

  it('ignores empty boxes, applies limits per list, and rolls back invalid edits', async () => {
    const a = await actor(), session = (await save(a, [{ text: '' }, { text: ' Good ' }, { text: '\n ' }]).expect(201)).body;
    expect(texts(session)).toEqual(['Good']);
    for (const [points, message] of [
      [[{ text: 'x'.repeat(301) }], 'Please keep each point under 300 characters.'],
      [Array.from({ length: 16 }, () => ({ text: 'Good' })), "That's a lot of points for one section. Try combining a few."],
    ] as [Point[], string][]) {
      const r = await edit(a, session.id, input(points)).expect(400);
      expect(r.body.errors.section_scores).toBe(message);
      expect((await read(a, session.id)).section_scores).toEqual(session.section_scores);
    }
    const fifteen = Array.from({ length: 15 }, (_, n) => ({ text: `${n}` }));
    const r = (await edit(a, session.id, input([...fifteen, { text: ' ' }], fifteen)).expect(200)).body;
    expect(r.section_scores[0].successes).toHaveLength(15);
    expect(r.section_scores[0].improvements).toHaveLength(15);
    await edit(a, session.id, input([{ text: 'x'.repeat(300) }])).expect(200);
  });

  it('migrates marked/continued and plain notes once, keeping backups and existing checklist items unchanged', async () => {
    const a = await actor(), one = (await save(a, []).expect(201)).body, two = (await save(a, []).expect(201)).body;
    const ids = [one.section_scores[0].id, two.section_scores[0].id];
    const notes = ['1. Clear opening\ncontinued\n\n• Structured\n* Concise\n- Confident', 'A plain note\nkeeps its lines'];
    for (const [i, id] of ids.entries()) await pool.query(
      'UPDATE section_scores SET went_well=$1,successes_migrated_at=NULL WHERE id=$2', [notes[i], id]);
    await a.agent.post('/api/checklist').set('X-CSRF-Token', a.token).send({ text: 'Existing item' }).expect(200);
    const checklist = (await a.agent.get('/api/checklist').expect(200)).body.open;
    expect(await migrateSectionSuccesses({ sectionScoreIds: ids })).toMatchObject({ split_notes: 1, single_notes: 1, points_created: 5 });
    expect(texts(await read(a, one.id))).toEqual(['Clear opening\ncontinued', 'Structured', 'Concise', 'Confident']);
    expect(texts(await read(a, two.id))).toEqual([notes[1]]);
    expect(await migrateSectionSuccesses({ sectionScoreIds: ids })).toMatchObject({ points_created: 0 });
    const cleared = (await edit(a, one.id, { ...input([]), section_scores: [{ ...input([]).section_scores[0], went_well: 'Do not overwrite' }] }).expect(200)).body;
    expect(cleared.section_scores[0].went_well).toBe(notes[0]);
    await migrateSectionSuccesses({ sectionScoreIds: ids });
    expect(texts(await read(a, one.id))).toEqual([]);
    expect((await a.agent.get('/api/checklist').expect(200)).body.open).toEqual(checklist);
  });

  it('fails migration explicitly for oversized legacy text without partial conversion or truncation', async () => {
    const a = await actor(), one = (await save(a, []).expect(201)).body, two = (await save(a, []).expect(201)).body;
    const ids = [one.section_scores[0].id, two.section_scores[0].id];
    await pool.query('UPDATE section_scores SET went_well=$1,successes_migrated_at=NULL WHERE id=$2', ['Safe', ids[0]]);
    await pool.query('UPDATE section_scores SET went_well=$1,successes_migrated_at=NULL WHERE id=$2', ['x'.repeat(301), ids[1]]);
    await expect(migrateSectionSuccesses({ sectionScoreIds: ids })).rejects.toThrow('originals are unchanged');
    expect((await pool.query('SELECT id FROM section_successes WHERE section_score_id=ANY($1::int[])', [ids])).rowCount).toBe(0);
    expect((await read(a, two.id)).section_scores[0].went_well).toHaveLength(301);
  });

  it('rejects foreign, missing, duplicate and wrong-section point IDs; N/A cascades only owned points', async () => {
    const a = await actor(), b = await actor();
    const sa = (await save(a, [{ text: 'Private A' }]).expect(201)).body;
    const sb = (await save(b, [{ text: 'Private B' }]).expect(201)).body;
    const point = sa.section_scores[0].successes[0];
    await b.agent.get(`/api/sessions/${sa.id}`).expect(404);
    await edit(b, sb.id, input([point])).expect(404);
    await save(b, [point]).expect(404);
    await edit(a, sa.id, input([{ id: 2147483647, text: 'Missing' }])).expect(404);
    await edit(a, sa.id, input([point, point])).expect(404);
    const wrong = input([point]); wrong.section_scores[0].section_id = otherSection;
    await edit(a, sa.id, wrong).expect(404);
    expect(texts(await read(b, sb.id))).toEqual(['Private B']);
    await edit(a, sa.id, { ...input([]), section_scores: [] }).expect(200);
    expect((await pool.query('SELECT id FROM section_successes WHERE id=$1', [point.id])).rowCount).toBe(0);
  });

  it('searches current success points only and exports ordered points without multiplying rows', async () => {
    const a = await actor();
    const body = input([{ text: '=2+2' }, { text: 'DistinctPositiveNeedle' }, { text: 'Summary' }], [{ text: 'Practice' }]);
    const session = (await a.agent.post('/api/sessions').set('X-CSRF-Token', a.token).send(body).expect(201)).body;
    await pool.query('UPDATE section_scores SET went_well=$1 WHERE id=$2', ['StaleBackupNeedle', session.section_scores[0].id]);
    expect((await a.agent.get('/api/sessions?q=DistinctPositiveNeedle').expect(200)).body.sessions.map((s: { id: number }) => s.id)).toEqual([session.id]);
    expect((await a.agent.get('/api/sessions?q=StaleBackupNeedle').expect(200)).body.sessions).toEqual([]);
    const file = await a.agent.get('/api/export.xlsx').buffer(true).parse((res, callback) => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    }).expect(200);
    const workbook = new ExcelJS.Workbook(); await workbook.xlsx.load(file.body);
    const sheet = workbook.getWorksheet('Section notes')!;
    expect(sheet.rowCount).toBe(4);
    expect([2, 3, 4].map(n => sheet.getRow(n).getCell(5).text)).toEqual(['=2+2', 'DistinctPositiveNeedle', 'Summary']);
    expect([2, 3, 4].map(n => sheet.getRow(n).getCell(6).text)).toEqual(['Practice', '', '']);
    expect(sheet.getRow(2).getCell(5).type).toBe(ExcelJS.ValueType.String);
    expect(workbook.getWorksheet('Cases')!.rowCount).toBe(2);
    await edit(a, session.id, input([])).expect(200);
    expect((await a.agent.get('/api/sessions?q=DistinctPositiveNeedle').expect(200)).body.sessions).toEqual([]);
  });
});
