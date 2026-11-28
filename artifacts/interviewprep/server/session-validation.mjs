import { z } from 'zod/v4';
import { visibleCaseBook, resolveCaseBookEdition, publicationYearError } from './case-books.mjs';
import { pointTooLong, tooManyPoints } from './section-improvements.mjs';

const messages = {
  date: 'Please pick the date of your session.',
  future: "The date can't be in the future.",
  type: 'Please choose a question type.',
  prompt: 'Please describe the case or question you practiced.',
  score: 'Please give this session an overall score from 1 to 5.',
  duration: 'Duration should be a whole number of minutes, like 30.',
  section: 'Section scores must be between 1 and 5.',
};
const integer = (min, max, message) => z.number({ error: message })
  .int({ error: message }).min(min, { error: message }).max(max, { error: message });
const notes = z.string({ error: 'Please enter text.' }).trim()
  .max(4000, 'Please use 4,000 characters or fewer.').nullable().optional();
const pointList = z.array(z.object({
  id: integer(1, 2147483647, 'Please choose a section point.').optional(),
  text: z.string({ error: 'Please enter text.' }).trim()
    .refine(text => [...text].length <= 300, pointTooLong),
})).optional().default([]).transform(points => points.filter(p => p.text))
  .refine(points => points.length <= 15, tooManyPoints);
function calendarDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
const input = z.object({
  session_date: z.string({ error: messages.date }).refine(calendarDate, messages.date)
    .refine(value => value <= new Date().toISOString().slice(0, 10), messages.future),
  question_type_id: integer(1, 2147483647, messages.type),
  prompt: z.string({ error: messages.prompt }).trim().min(1, messages.prompt)
    .max(4000, 'Please use 4,000 characters or fewer.'),
  format: z.enum(['solo', 'partner', 'mock'], { error: 'Please choose solo, partner, or mock.' }),
  overall_score: integer(1, 5, messages.score),
  duration_minutes: integer(1, 600, messages.duration).nullable().optional(),
  went_well: notes,
  to_improve: notes,
  story_id: integer(1, 2147483647, 'Please choose one of your stories.').nullable().optional(),
  case_book_id: integer(1, 2147483647, 'Please choose a case book.').nullable().optional(),
  case_book_publication_year: z.preprocess(value => value === '' ? null : value,
    z.number({ error: publicationYearError }).int({ error: publicationYearError }).min(1990, { error: publicationYearError })
      .refine(value => value <= new Date().getFullYear() + 1, { error: publicationYearError }).nullable().optional()),
  case_style: z.preprocess(value => value === '' ? null : value,
    z.enum(['interviewer_led', 'candidate_led', 'not_sure'], {
      error: 'Please choose an interview style from the list.',
    }).nullable().optional()),
  section_scores: z.array(z.object({
    section_id: integer(1, 2147483647, messages.section),
    score: integer(1, 5, messages.section),
    successes: pointList,
    improvements: pointList,
  }), { error: messages.section }).refine(
    scores => new Set(scores.map(row => row.section_id)).size === scores.length,
    messages.section,
  ).optional().default([]),
});

// Both create and update call this before writing anything, within their transaction.
export async function validateSession(body, database, userId, sessionId = null) {
  const result = input.safeParse(body);
  const errors = {};
  if (!result.success) {
    for (const issue of result.error.issues) {
      const field = issue.path[0] ?? 'form';
      if (!errors[field]) errors[field] = field === 'section_scores' && !issue.path.some(p => p === 'improvements' || p === 'successes')
        ? messages.section : issue.message;
    }
  }
  // Check references even when other fields failed, so users can fix them together.
  const typeId = input.shape.question_type_id.safeParse(body?.question_type_id);
  let kind;
  if (typeId.success) {
    const type = await database.query('SELECT kind FROM question_types WHERE id=$1 AND (user_id IS NULL OR user_id=$2)', [typeId.data, userId]);
    kind = type.rows[0]?.kind;
    if (!kind) errors.question_type_id = messages.type;
  }
  const scores = input.shape.section_scores.safeParse(body?.section_scores);
  if (scores.success && scores.data.length) {
    if (kind !== 'case') errors.section_scores = messages.section;
    else {
      const sections = await database.query('SELECT id FROM case_sections WHERE id=ANY($1::integer[])',
        [scores.data.map(row => row.section_id)]);
      if (sections.rowCount !== scores.data.length) errors.section_scores = messages.section;
    }
  }
  const story = input.shape.story_id.safeParse(body?.story_id);
  const book = input.shape.case_book_id.safeParse(body?.case_book_id);
  if (book.success && book.data != null && !await visibleCaseBook(database, book.data, userId)) {
    errors.case_book_id = 'Please choose a case book.';
  }
  if (story.success && story.data != null) {
    // Hold a key-share lock until this session transaction commits, preventing
    // a concurrent deletion from turning a validated link into a dangling FK.
    const owned = await database.query(
      'SELECT id FROM stories WHERE id=$1 AND user_id=$2 FOR KEY SHARE', [story.data, userId],
    );
    if (!owned.rowCount) errors.story_id = 'Please choose one of your stories.';
  }
  if (!result.success || Object.keys(errors).length) return { errors };
  const data = result.data;
  for (const [kind, table] of [['improvements', 'section_improvements'], ['successes', 'section_successes']]) {
    const pointsWithIds = data.section_scores.flatMap(s => s[kind]
      .filter(p => p.id != null).map(p => ({ id: p.id, section_id: s.section_id })));
    if (pointsWithIds.length) {
      if (sessionId == null || new Set(pointsWithIds.map(p => p.id)).size !== pointsWithIds.length) return { notFound: true };
      const owned = (await database.query(`SELECT i.id,ss.section_id FROM ${table} i
        JOIN section_scores ss ON ss.id=i.section_score_id JOIN practice_sessions p ON p.id=ss.session_id
        WHERE i.id=ANY($1::int[]) AND p.id=$2 AND p.user_id=$3`,
      [pointsWithIds.map(p => p.id), sessionId, userId])).rows;
      if (pointsWithIds.some(p => !owned.some(i => i.id === p.id && i.section_id === p.section_id))) return { notFound: true };
    }
  }
  const bookId = kind === 'case' && data.case_book_id != null
    ? await resolveCaseBookEdition(database, data.case_book_id, data.case_book_publication_year ?? null, userId)
    : null;
  return {
    values: [data.question_type_id, data.session_date, data.prompt, data.format,
      data.overall_score, data.duration_minutes ?? null, data.went_well || null, data.to_improve || null,
      kind === 'behavioral' ? data.story_id ?? null : null,
      bookId,
      kind === 'case' ? data.case_style ?? null : null],
    scores: data.section_scores,
  };
}
