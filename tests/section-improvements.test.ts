import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import { app, sessionStore } from '../artifacts/interviewprep/server/app.mjs';
import { pool } from '../artifacts/interviewprep/server/db.mjs';
import { seedQuestionTypes } from '../artifacts/interviewprep/server/question-types.mjs';
import { seedCaseSections } from '../artifacts/interviewprep/server/case-sections.mjs';
import { migrateSectionImprovements, splitLegacyImprovement } from '../artifacts/interviewprep/server/migrate-section-improvements.mjs';

type Actor = { agent: ReturnType<typeof request.agent>; id: number; token: string };
type Point = { id?: number; text: string };
const users: number[] = [], tokens: string[] = [];
let framework: number, math: number, caseType: number;
async function actor(): Promise<Actor> {
  const agent = request.agent(app), status = await agent.get('/api/auth/status').expect(200);
  tokens.push(status.body.csrfToken);
  const password = 'points-test-only-password!';
  const r = await agent.post('/api/auth/signup').set('X-CSRF-Token', status.body.csrfToken).send({
    email: `points-${randomUUID()}@example.test`, password, confirmPassword: password,
  }).expect(201);
  users.push(r.body.user.id); tokens.push(r.body.csrfToken);
  return { agent, id: r.body.user.id, token: r.body.csrfToken };
}
function input(points: Point[], section = framework) {
  return { session_date: '2026-01-05', question_type_id: caseType, prompt: 'Multi-point practice',
    format: 'solo', overall_score: 3, went_well: 'Overall unchanged', to_improve: 'Overall note unchanged',
    section_scores: [{ section_id: section, score: 2, successes: [{ text: 'Section success' }], improvements: points }] };
}
const create = (a: Actor, points: Point[], section = framework) => a.agent.post('/api/sessions')
  .set('X-CSRF-Token', a.token).send(input(points, section));
const update = (a: Actor, id: number, points: Point[]) => a.agent.put(`/api/sessions/${id}`)
  .set('X-CSRF-Token', a.token).send(input(points));
const detail = async (a: Actor, id: number) => (await a.agent.get(`/api/sessions/${id}`).expect(200)).body;
const add = (a: Actor, sessionId: number, pointId: number) => a.agent.post('/api/checklist')
  .set('X-CSRF-Token', a.token).send({ source_session_id: sessionId, section_id: framework, source_improvement_id: pointId });
const texts = (session: { section_scores: { improvements: Point[] }[] }) => session.section_scores[0].improvements.map(p => p.text);

beforeAll(async () => {
  if (process.env.NODE_ENV === 'production') throw new Error('Development tests only.');
  await seedQuestionTypes(); await seedCaseSections();
  framework = (await pool.query("SELECT id FROM case_sections WHERE name='Framework'")).rows[0].id;
  math = (await pool.query("SELECT id FROM case_sections WHERE name='Math'")).rows[0].id;
  caseType = (await pool.query("SELECT id FROM question_types WHERE kind='case' AND user_id IS NULL ORDER BY id LIMIT 1")).rows[0].id;
});
afterAll(async () => {
  try {
    await pool.query(`DELETE FROM login_sessions WHERE sess->>'csrfToken'=ANY($1::text[])
      OR (sess->>'userId')::int=ANY($2::int[])`, [tokens, users]);
    await pool.query('DELETE FROM users WHERE id=ANY($1::int[])', [users]);
  } finally { sessionStore.close(); await pool.end(); }
});

describe('ordered section improvement points', () => {
  it('stores three Framework points, edits/reorders to exactly three, and retains unchanged point identities', async () => {
    const a = await actor();
    const session = (await create(a, ['First', 'Second', 'Third'].map(text => ({ text }))).expect(201)).body;
    expect(texts(session)).toEqual(['First', 'Second', 'Third']);
    const [first, , third] = session.section_scores[0].improvements;
    expect(session.section_scores[0].improvements.map((p: { position: number }) => p.position)).toEqual([1, 2, 3]);
    const next = [{ id: third.id, text: 'Third' }, { id: first.id, text: 'First revised' }, { text: 'Fourth' }];
    const changed = (await update(a, session.id, next).expect(200)).body;
    expect(texts(changed)).toEqual(['Third', 'First revised', 'Fourth']);
    expect(changed.section_scores[0].improvements.slice(0, 2).map((p: Point) => p.id)).toEqual([third.id, first.id]);
    const retried = (await update(a, session.id, texts(changed).map(text => ({ text }))).expect(200)).body;
    expect(retried.section_scores[0].improvements).toEqual(changed.section_scores[0].improvements);
    expect((await detail(a, session.id)).section_scores).toEqual(changed.section_scores);
    expect((await pool.query('SELECT count(*)::int AS n FROM section_improvements WHERE section_score_id=$1',
      [session.section_scores[0].id])).rows[0].n).toBe(3);
  });

  it('ignores empty boxes and validates 300 characters and 15 nonblank points without partial saves', async () => {
    const a = await actor();
    const session = (await create(a, [{ text: '' }, { text: '  Kept  ' }, { text: ' \n ' }]).expect(201)).body;
    expect(texts(session)).toEqual(['Kept']);
    for (const [points, message] of [
      [[{ text: 'x'.repeat(301) }], 'Please keep each point under 300 characters.'],
      [Array.from({ length: 16 }, (_, i) => ({ text: `Point ${i}` })), "That's a lot of points for one section. Try combining a few."],
    ] as [Point[], string][]) {
      const failed = await update(a, session.id, points).expect(400);
      expect(failed.body.errors.section_scores).toBe(message);
      expect(await detail(a, session.id)).toEqual(session);
    }
    await update(a, session.id, [...Array.from({ length: 15 }, (_, i) => ({ text: `Point ${i}` })),
      { text: '' }, { text: ' ' }]).expect(200);
    await update(a, session.id, [{ text: 'x'.repeat(300) }]).expect(200);
  });

  it('migrates numbered/plain/bulleted notes once, preserves originals and existing checklist items, and never resurrects cleared points', async () => {
    expect(splitLegacyImprovement('1. First\ncontinuation\n\n- Second\n* Third\n• Fourth'))
      .toEqual(['First\ncontinuation', 'Second', 'Third', 'Fourth']);
    expect(splitLegacyImprovement('First paragraph\n\nsecond line')).toEqual(['First paragraph\n\nsecond line']);
    const a = await actor();
    const s = (await create(a, []).expect(201)).body;
    const id = s.section_scores[0].id;
    await pool.query('UPDATE section_scores SET to_improve=$1,improvements_migrated_at=NULL WHERE id=$2',
      ['1. Could be quicker\n2. Remember more structures', id]);
    const legacy = (await pool.query(`INSERT INTO checklist_items(user_id,text,section_id,source_session_id,from_note)
      VALUES ($1,'Existing whole-section action',$2,$3,true) RETURNING *`, [a.id, framework, s.id])).rows[0];
    const other = (await create(a, [], math).expect(201)).body.section_scores[0].id;
    await pool.query('UPDATE section_scores SET to_improve=$1,improvements_migrated_at=NULL WHERE id=$2',
      ['State the hypothesis first', other]);
    expect(await migrateSectionImprovements({ sectionScoreIds: [id, other] }))
      .toMatchObject({ split_notes: 1, single_notes: 1, points_created: 3 });
    expect(texts(await detail(a, s.id))).toEqual(['Could be quicker', 'Remember more structures']);
    expect((await detail(a, s.id)).section_scores[0].to_improve).toBe('1. Could be quicker\n2. Remember more structures');
    expect(await migrateSectionImprovements({ sectionScoreIds: [id, other] }))
      .toMatchObject({ split_notes: 0, single_notes: 0, points_created: 0 });
    expect((await pool.query('SELECT * FROM checklist_items WHERE id=$1', [legacy.id])).rows[0]).toEqual(legacy);
    const kept = (await update(a, s.id, [{ text: 'Replacement' }]).expect(200)).body;
    expect(kept.section_scores[0].to_improve).toBe('1. Could be quicker\n2. Remember more structures');
    await update(a, s.id, []).expect(200);
    await migrateSectionImprovements({ sectionScoreIds: [id] });
    expect(texts(await detail(a, s.id))).toEqual([]);
    expect((await pool.query('SELECT * FROM checklist_items WHERE id=$1', [legacy.id])).rows[0]).toEqual(legacy);
  });

  it('refuses to truncate an oversized legacy note and rolls the entire migration back', async () => {
    const a = await actor();
    const s = (await create(a, []).expect(201)).body;
    const id = s.section_scores[0].id;
    await pool.query('UPDATE section_scores SET to_improve=$1,improvements_migrated_at=NULL WHERE id=$2', ['x'.repeat(301), id]);
    await expect(migrateSectionImprovements({ sectionScoreIds: [id] })).rejects.toThrow('originals are unchanged');
    expect((await detail(a, s.id)).section_scores[0]).toMatchObject({ to_improve: 'x'.repeat(301), improvements: [] });
  });

  it('deduplicates checklist adds per point, preserves copies after source removal, and allows the full 300 characters', async () => {
    const a = await actor();
    const session = (await create(a, [{ text: 'x'.repeat(300) }, { text: 'Another point' }]).expect(201)).body;
    const [p, second] = session.section_scores[0].improvements;
    const [first, retry] = await Promise.all([add(a, session.id, p.id).expect(200), add(a, session.id, p.id).expect(200)]);
    expect(first.body.id).toBe(retry.body.id);
    expect(first.body).toMatchObject({ text: 'x'.repeat(300), source_improvement_id: p.id, from_point: true,
      source_session_id: session.id, section_id: framework });
    const nextItem = (await add(a, session.id, second.id).expect(200)).body;
    expect(nextItem.id).not.toBe(first.body.id);
    await a.agent.patch(`/api/checklist/${first.body.id}`).set('X-CSRF-Token', a.token)
      .send({ text: 'y'.repeat(300), done: true }).expect(200);
    expect((await add(a, session.id, p.id).expect(200)).body).toMatchObject({ text: 'y'.repeat(300), done: true });
    await update(a, session.id, []).expect(200);
    const list = (await a.agent.get('/api/checklist').expect(200)).body;
    expect(list.open[0]).toMatchObject({ id: nextItem.id, text: 'Another point', source_improvement_id: null, from_point: true });
    expect(list.completed[0]).toMatchObject({ id: first.body.id, text: 'y'.repeat(300), source_improvement_id: null, from_point: true });
    await add(a, session.id, p.id).expect(404);
  });

  it('searches point text, not a stale legacy backup, and removes points when the section becomes N/A', async () => {
    const a = await actor();
    const session = (await create(a, [{ text: 'Onlyinsidepoint_Cobalt' }]).expect(201)).body;
    const found = (await a.agent.get('/api/sessions').query({ q: 'Onlyinsidepoint_Cobalt' }).expect(200)).body;
    expect(found.sessions.map((s: { id: number }) => s.id)).toEqual([session.id]);
    const point = session.section_scores[0].improvements[0].id;
    await pool.query('UPDATE section_scores SET to_improve=$1 WHERE id=$2', ['Onlyinsidepoint_Cobalt', session.section_scores[0].id]);
    await update(a, session.id, []).expect(200);
    expect((await a.agent.get('/api/sessions').query({ q: 'Onlyinsidepoint_Cobalt' }).expect(200)).body.sessions).toEqual([]);
    await a.agent.put(`/api/sessions/${session.id}`).set('X-CSRF-Token', a.token).send({ ...input([]), section_scores: [] }).expect(200);
    expect((await detail(a, session.id)).section_scores).toEqual([]);
    expect((await pool.query('SELECT id FROM section_improvements WHERE id=$1', [point])).rows).toEqual([]);
  });

  it('hides foreign sessions and point IDs for reads, edits and checklist adds with the same 404 response', async () => {
    const a = await actor(), b = await actor();
    const session = (await create(a, [{ text: 'A private point' }]).expect(201)).body;
    const p = session.section_scores[0].improvements[0];
    await b.agent.get(`/api/sessions/${session.id}`).expect(404);
    await add(b, session.id, p.id).expect(404);
    const own = (await create(b, []).expect(201)).body;
    await add(b, own.id, p.id).expect(404);
    await update(b, own.id, [{ id: p.id, text: 'Forged edit' }]).expect(404);
    await create(b, [{ id: p.id, text: 'Forged create' }]).expect(404);
    expect(texts(await detail(a, session.id))).toEqual(['A private point']);
    expect(texts(await detail(b, own.id))).toEqual([]);
  });

  it('uses the latest section with points for focus, limits the preview to three, and exports one row per point or an empty row', async () => {
    const a = await actor();
    const source = (await create(a, ['One', 'Two', 'Three', 'Four', 'Five'].map(text => ({ text }))).expect(201)).body;
    await create(a, []).expect(201);
    const dashboard = (await a.agent.get('/api/dashboard').expect(200)).body;
    const note = dashboard.next_case_focus.find((s: { section_id: number }) => s.section_id === framework).note;
    expect(note.session_id).toBe(source.id);
    expect(note.point_count).toBe(5);
    expect(note.points.map((p: Point) => p.text)).toEqual(['One', 'Two', 'Three']);
    const result = await a.agent.get('/api/export.xlsx').buffer(true).parse((res, callback) => {
      const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    }).expect(200);
    const book = new ExcelJS.Workbook(); await book.xlsx.load(result.body);
    const sheet = book.getWorksheet('Section notes')!;
    expect(sheet.getRow(1).getCell(6).value).toBe('Improvement point');
    const values: ExcelJS.CellValue[] = [];
    sheet.eachRow((row, i) => { if (i > 1) values.push(row.getCell(6).value); });
    expect(values).toEqual([null, 'One', 'Two', 'Three', 'Four', 'Five']);
    expect(sheet.rowCount).toBe(7);
    expect(book.getWorksheet('Cases')!.rowCount).toBe(3);
  });
});
