const { pool } = require('../config/db');

const TEACHER_ROLES = ['enseignant', 'professeur'];
const REVIEWER_ROLES = ['directeur', 'prefet'];
const PREPARATION_FIELDS = [
  'learningObjectives',
  'materials',
  'lessonSteps',
  'assessment',
  'homework'
];
const FIELD_COLUMNS = {
  learningObjectives: 'learning_objectives',
  materials: 'materials',
  lessonSteps: 'lesson_steps',
  assessment: 'assessment',
  homework: 'homework'
};
const VALID_ROLES = [...TEACHER_ROLES, ...REVIEWER_ROLES];
const WEEKDAYS = {
  sunday: 0, dimanche: 0, lundi: 1, monday: 1, mardi: 2, tuesday: 2,
  mercredi: 3, wednesday: 3, jeudi: 4, thursday: 4, vendredi: 5, friday: 5,
  samedi: 6, saturday: 6
};

const fail = (res, status, error) => res.status(status).json({ success: false, error });

const sessionFor = (req, res, allowedRoles) => {
  const session = req.schoolSession;
  if (!session || !session.schoolSession || session.principalType !== 'staff' ||
      !session.schoolId || !session.principalId || !VALID_ROLES.includes(session.role)) {
    fail(res, 403, 'Une session du personnel scolaire est requise.');
    return null;
  }
  if (allowedRoles && !allowedRoles.includes(session.role)) {
    fail(res, 403, 'Votre rôle ne permet pas cette action.');
    return null;
  }
  return session;
};

const nonEmpty = (value) => {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  return value !== null && value !== undefined;
};

const validateDate = (date) => {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
};

const dateIsFuture = (date) => date > new Date().toISOString().slice(0, 10);

const dateMatchesSchedule = (date, dayOfWeek) => {
  const expectedDay = WEEKDAYS[String(dayOfWeek || '').trim().toLocaleLowerCase('fr-FR')];
  if (expectedDay === undefined) return true;
  return new Date(`${date}T00:00:00.000Z`).getUTCDay() === expectedDay;
};

const validateFields = (body, requireAll) => {
  const result = {};
  for (const field of PREPARATION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) {
      if (requireAll) return `${field} est requis.`;
      continue;
    }
    if (['learningObjectives', 'lessonSteps', 'assessment'].includes(field) && !nonEmpty(body[field])) {
      return `${field} ne peut pas être vide.`;
    }
    if (body[field] === undefined) return `${field} est invalide.`;
    result[field] = body[field];
  }
  return result;
};

const getSchedule = async (client, schoolId, scheduleId, staffId, requireAssignment) => {
  const result = await client.query(
    `SELECT sch.id, sch.school_id, sch.class_id, sch.subject, sch.day_of_week,
            c.name AS class_name, c.staff_id,
            sch.teacher_id
     FROM public.school_schedules sch
     JOIN public.school_classes c
       ON c.id = sch.class_id AND c.school_id = sch.school_id
     WHERE sch.id = $1 AND sch.school_id = $2`,
    [scheduleId, schoolId]
  );
  const schedule = result.rows[0];
  if (!schedule) return null;
  if (requireAssignment && schedule.staff_id !== staffId && schedule.teacher_id !== staffId) return false;
  return schedule;
};

const appendEvent = async (client, preparation, session, action, note = null) => {
  await client.query(
    `INSERT INTO public.school_lesson_preparation_events
       (preparation_id, school_id, actor_id, actor_role, action, note, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      preparation.id,
      session.schoolId,
      session.principalId,
      session.role,
      action,
      note,
      JSON.stringify(preparation)
    ]
  );
};

const inTransaction = async (operation) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

const classifyError = (res, error) => {
  if (error && error.lessonPreparationStatus) return fail(res, error.lessonPreparationStatus, error.message);
  return fail(res, 500, 'Impossible de traiter le cahier de préparation.');
};

const reject = (status, message) => Object.assign(new Error(message), { lessonPreparationStatus: status });

const listPreparations = async (req, res) => {
  const session = sessionFor(req, res, TEACHER_ROLES);
  if (!session) return;
  try {
    const result = await pool.query(
      `SELECT p.*, c.name AS class_name, sch.day_of_week, sch.start_time, sch.end_time
       FROM public.school_lesson_preparations p
       JOIN public.school_classes c ON c.id = p.class_id AND c.school_id = p.school_id
       JOIN public.school_schedules sch ON sch.id = p.schedule_id AND sch.school_id = p.school_id
       WHERE p.school_id = $1 AND p.author_id = $2
       ORDER BY p.scheduled_date DESC, p.updated_at DESC`,
      [session.schoolId, session.principalId]
    );
    return res.json({ success: true, preparations: result.rows });
  } catch (error) {
    return classifyError(res, error);
  }
};

const getPreparation = async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  try {
    const result = await pool.query(
      `SELECT p.*, c.name AS class_name, sch.day_of_week, sch.start_time, sch.end_time
       FROM public.school_lesson_preparations p
       JOIN public.school_classes c ON c.id = p.class_id AND c.school_id = p.school_id
       JOIN public.school_schedules sch ON sch.id = p.schedule_id AND sch.school_id = p.school_id
       WHERE p.id = $1 AND p.school_id = $2
         AND ($3::boolean OR p.author_id = $4)`,
      [req.params.preparationId, session.schoolId, REVIEWER_ROLES.includes(session.role), session.principalId]
    );
    if (!result.rows[0]) return fail(res, 404, 'Préparation introuvable.');
    return res.json({ success: true, preparation: result.rows[0] });
  } catch (error) {
    return classifyError(res, error);
  }
};

const createPreparation = async (req, res) => {
  const session = sessionFor(req, res, TEACHER_ROLES);
  if (!session) return;
  const fields = validateFields(req.body || {}, true);
  if (typeof fields === 'string') return fail(res, 400, fields);
  const date = req.body.scheduledDate || new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  if (!validateDate(date) || !dateIsFuture(date)) return fail(res, 400, 'La date de la classe doit être une date future valide.');
  if (!req.body.scheduleId) return fail(res, 400, 'scheduleId est requis.');

  try {
    const preparation = await inTransaction(async (client) => {
      const schedule = await getSchedule(client, session.schoolId, req.body.scheduleId, session.principalId, true);
      if (schedule === false) throw reject(403, 'Vous devez être affecté à cette classe ou à cet horaire.');
      if (!schedule) throw reject(404, 'Horaire ou classe introuvable dans cette école.');
      if (!dateMatchesSchedule(date, schedule.day_of_week)) {
        throw reject(400, 'La date choisie ne correspond pas au jour de cet horaire.');
      }
      const values = [
        session.schoolId, schedule.class_id, schedule.id, session.principalId, date, schedule.subject,
        JSON.stringify(fields.learningObjectives), JSON.stringify(fields.materials || []),
        JSON.stringify(fields.lessonSteps), JSON.stringify(fields.assessment),
        JSON.stringify(fields.homework || [])
      ];
      const result = await client.query(
        `INSERT INTO public.school_lesson_preparations
           (school_id, class_id, schedule_id, author_id, scheduled_date, subject,
            learning_objectives, materials, lesson_steps, assessment, homework)
         VALUES ($1, $2, $3, $4, $5::date, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb)
         RETURNING *`,
        values
      );
      await appendEvent(client, result.rows[0], session, 'created');
      return result.rows[0];
    });
    return res.status(201).json({ success: true, preparation });
  } catch (error) {
    return classifyError(res, error);
  }
};

const updateDraft = async (req, res) => {
  const session = sessionFor(req, res, TEACHER_ROLES);
  if (!session) return;
  const updates = validateFields(req.body || {}, false);
  if (typeof updates === 'string') return fail(res, 400, updates);
  if (!Object.keys(updates).length) return fail(res, 400, 'Au moins un champ de préparation doit être fourni.');
  if (req.body.scheduledDate !== undefined &&
      (!validateDate(req.body.scheduledDate) || !dateIsFuture(req.body.scheduledDate))) {
    return fail(res, 400, 'La date de la classe doit être une date future valide.');
  }

  try {
    const preparation = await inTransaction(async (client) => {
      const currentResult = await client.query(
        `SELECT * FROM public.school_lesson_preparations
         WHERE id = $1 AND school_id = $2 FOR UPDATE`,
        [req.params.preparationId, session.schoolId]
      );
      const current = currentResult.rows[0];
      if (!current || current.author_id !== session.principalId) throw reject(404, 'Préparation introuvable.');
      if (!['draft', 'corrections_requested'].includes(current.status)) {
        throw reject(409, 'Seuls un brouillon ou une préparation à corriger peuvent être modifiés.');
      }
      const schedule = await getSchedule(client, session.schoolId, current.schedule_id, session.principalId, true);
      if (!schedule) throw reject(403, 'Vous devez toujours être affecté à cette classe ou à cet horaire.');
      const currentDate = current.scheduled_date instanceof Date
        ? current.scheduled_date.toISOString().slice(0, 10)
        : String(current.scheduled_date).slice(0, 10);
      const nextDate = req.body.scheduledDate || currentDate;
      if (!validateDate(nextDate) || !dateIsFuture(nextDate) || !dateMatchesSchedule(nextDate, schedule.day_of_week)) {
        throw reject(400, 'La date doit être future et correspondre au jour de cet horaire.');
      }

      const columns = [];
      const values = [];
      for (const [field, column] of Object.entries(FIELD_COLUMNS)) {
        if (Object.prototype.hasOwnProperty.call(updates, field)) {
          values.push(JSON.stringify(updates[field]));
          columns.push(`${column} = $${values.length}::jsonb`);
        }
      }
      if (req.body.scheduledDate !== undefined) {
        values.push(nextDate);
        columns.push(`scheduled_date = $${values.length}::date`);
      }
      values.push(req.params.preparationId, session.schoolId);
      const result = await client.query(
        `UPDATE public.school_lesson_preparations
         SET ${columns.join(', ')}, updated_at = NOW()
         WHERE id = $${values.length - 1} AND school_id = $${values.length}
         RETURNING *`,
        values
      );
      await appendEvent(client, result.rows[0], session, 'draft_saved');
      return result.rows[0];
    });
    return res.json({ success: true, preparation });
  } catch (error) {
    return classifyError(res, error);
  }
};

const createRevision = async (req, res) => {
  const session = sessionFor(req, res, TEACHER_ROLES);
  if (!session) return;
  try {
    const preparation = await inTransaction(async (client) => {
      const previousResult = await client.query(
        `SELECT * FROM public.school_lesson_preparations
         WHERE id = $1 AND school_id = $2 FOR UPDATE`,
        [req.params.preparationId, session.schoolId]
      );
      const previous = previousResult.rows[0];
      if (!previous || previous.author_id !== session.principalId) throw reject(404, 'Préparation introuvable.');
      if (previous.status !== 'approved') throw reject(409, 'Une nouvelle révision ne peut être créée qu’après approbation.');
      const schedule = await getSchedule(client, session.schoolId, previous.schedule_id, session.principalId, true);
      if (!schedule) throw reject(403, 'Vous devez être affecté à cette classe ou à cet horaire.');
      const previousDate = previous.scheduled_date instanceof Date
        ? previous.scheduled_date.toISOString().slice(0, 10)
        : String(previous.scheduled_date).slice(0, 10);
      if (!dateIsFuture(previousDate)) throw reject(409, 'Cette classe n’est plus à venir.');
      const result = await client.query(
        `INSERT INTO public.school_lesson_preparations
           (school_id, class_id, schedule_id, author_id, revision_of_id, scheduled_date, subject,
            learning_objectives, materials, lesson_steps, assessment, homework)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          session.schoolId, previous.class_id, previous.schedule_id, session.principalId, previous.id,
          previousDate, previous.subject, previous.learning_objectives, previous.materials,
          previous.lesson_steps, previous.assessment, previous.homework
        ]
      );
      await appendEvent(client, result.rows[0], session, 'revision_created');
      return result.rows[0];
    });
    return res.status(201).json({ success: true, preparation });
  } catch (error) {
    return classifyError(res, error);
  }
};

const submitPreparation = async (req, res) => {
  const session = sessionFor(req, res, TEACHER_ROLES);
  if (!session) return;
  try {
    const preparation = await inTransaction(async (client) => {
      const result = await client.query(
        `SELECT * FROM public.school_lesson_preparations
         WHERE id = $1 AND school_id = $2 AND author_id = $3 FOR UPDATE`,
        [req.params.preparationId, session.schoolId, session.principalId]
      );
      const current = result.rows[0];
      if (!current) throw reject(404, 'Préparation introuvable.');
      if (!['draft', 'corrections_requested'].includes(current.status)) {
        throw reject(409, 'Cette préparation ne peut pas être soumise dans son état actuel.');
      }
      const schedule = await getSchedule(client, session.schoolId, current.schedule_id, session.principalId, true);
      if (!schedule) throw reject(403, 'Vous devez toujours être affecté à cette classe ou à cet horaire.');
      for (const field of ['learning_objectives', 'lesson_steps', 'assessment']) {
        if (!nonEmpty(current[field])) throw reject(400, `${field} est requis avant la soumission.`);
      }
      const updated = await client.query(
        `UPDATE public.school_lesson_preparations
         SET status = 'submitted', submitted_at = NOW(), reviewed_at = NULL, updated_at = NOW()
         WHERE id = $1 AND school_id = $2 RETURNING *`,
        [current.id, session.schoolId]
      );
      await appendEvent(client, updated.rows[0], session, 'submitted');
      return updated.rows[0];
    });
    return res.json({ success: true, preparation });
  } catch (error) {
    return classifyError(res, error);
  }
};

const reviewInbox = async (req, res) => {
  const session = sessionFor(req, res, REVIEWER_ROLES);
  if (!session) return;
  try {
    const result = await pool.query(
      `SELECT p.*, c.name AS class_name, sch.day_of_week, sch.start_time, sch.end_time,
              author.full_name AS author_name
       FROM public.school_lesson_preparations p
       JOIN public.school_classes c ON c.id = p.class_id AND c.school_id = p.school_id
       JOIN public.school_schedules sch ON sch.id = p.schedule_id AND sch.school_id = p.school_id
       JOIN public.school_account_requests author ON author.id = p.author_id AND author.school_id = p.school_id
       WHERE p.school_id = $1 AND p.status = 'submitted'
       ORDER BY p.submitted_at ASC`,
      [session.schoolId]
    );
    return res.json({ success: true, preparations: result.rows });
  } catch (error) {
    return classifyError(res, error);
  }
};

const reviewPreparation = async (req, res) => {
  const session = sessionFor(req, res, REVIEWER_ROLES);
  if (!session) return;
  const action = req.body && req.body.action;
  const note = typeof (req.body && req.body.note) === 'string' ? req.body.note.trim() : '';
  if (!['approve', 'request_corrections'].includes(action)) {
    return fail(res, 400, 'action doit être approve ou request_corrections.');
  }
  if (!note) return fail(res, 400, 'Une note écrite est requise pour enregistrer la décision.');
  try {
    const preparation = await inTransaction(async (client) => {
      const currentResult = await client.query(
        `SELECT * FROM public.school_lesson_preparations
         WHERE id = $1 AND school_id = $2 FOR UPDATE`,
        [req.params.preparationId, session.schoolId]
      );
      const current = currentResult.rows[0];
      if (!current) throw reject(404, 'Préparation introuvable.');
      if (current.status !== 'submitted') throw reject(409, 'Seules les préparations soumises peuvent être examinées.');
      const status = action === 'approve' ? 'approved' : 'corrections_requested';
      const updated = await client.query(
        `UPDATE public.school_lesson_preparations
         SET status = $1, reviewed_at = NOW(), updated_at = NOW()
         WHERE id = $2 AND school_id = $3 RETURNING *`,
        [status, current.id, session.schoolId]
      );
      await appendEvent(
        client,
        updated.rows[0],
        session,
        action === 'approve' ? 'approved' : 'corrections_requested',
        note || null
      );
      return updated.rows[0];
    });
    return res.json({ success: true, preparation });
  } catch (error) {
    return classifyError(res, error);
  }
};

const getPreparationHistory = async (req, res) => {
  const session = sessionFor(req, res);
  if (!session) return;
  try {
    const preparationResult = await pool.query(
      `SELECT id, author_id FROM public.school_lesson_preparations
       WHERE id = $1 AND school_id = $2`,
      [req.params.preparationId, session.schoolId]
    );
    const preparation = preparationResult.rows[0];
    if (!preparation || (TEACHER_ROLES.includes(session.role) && preparation.author_id !== session.principalId)) {
      return fail(res, 404, 'Préparation introuvable.');
    }
    const events = await pool.query(
      `SELECT e.id, e.preparation_id, e.actor_id, e.actor_role, e.action, e.note, e.snapshot, e.created_at,
              staff.full_name AS actor_name
       FROM public.school_lesson_preparation_events e
       JOIN public.school_account_requests staff
         ON staff.id = e.actor_id AND staff.school_id = e.school_id
       WHERE e.preparation_id = $1 AND e.school_id = $2
       ORDER BY e.created_at ASC, e.id ASC`,
      [req.params.preparationId, session.schoolId]
    );
    return res.json({ success: true, history: events.rows });
  } catch (error) {
    return classifyError(res, error);
  }
};

module.exports = {
  listPreparations,
  getPreparation,
  createPreparation,
  updateDraft,
  createRevision,
  submitPreparation,
  reviewInbox,
  reviewPreparation,
  getPreparationHistory
};
