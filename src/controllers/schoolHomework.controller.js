const { query } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');
const socketService = require('../services/socket.service');

const TEACHER_ROLES = new Set(['enseignant', 'professeur']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let schemaEnsured = false;

const fail = (res, status, error) => res.status(status).json({ success: false, error });
const isUuid = (value) => typeof value === 'string' && UUID_PATTERN.test(value);
const isValidDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const ensureHomeworkSchema = async () => {
  if (schemaEnsured) return;
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_homework (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      class_id UUID NOT NULL REFERENCES public.school_classes(id) ON DELETE CASCADE,
      author_id UUID NOT NULL REFERENCES public.school_account_requests(id) ON DELETE CASCADE,
      subject TEXT NOT NULL,
      title TEXT NOT NULL,
      instructions TEXT NOT NULL,
      due_date DATE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_homework_school_class_due
    ON public.school_homework (school_id, class_id, due_date, created_at DESC)
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_homework_author
    ON public.school_homework (school_id, author_id, created_at DESC)
  `);
  schemaEnsured = true;
};

const sessionFrom = (req) => req.schoolSession;

const listMyHomework = asyncHandler(async (req, res) => {
  await ensureHomeworkSchema();
  const session = sessionFrom(req);
  if (!session || !session.schoolSession || !['student', 'parent'].includes(session.principalType)) {
    return fail(res, 403, 'Une session élève ou parent est requise.');
  }
  if (session.principalType === 'student') {
    if (!isUuid(session.principalId)) return fail(res, 403, 'Session élève invalide.');
    const result = await query(
      `SELECT h.id, h.subject, h.title, h.instructions, h.due_date, h.created_at, h.updated_at,
              c.id AS class_id, c.name AS class_name, author.full_name AS teacher_name
       FROM public.school_homework h
       JOIN public.school_students student
         ON student.id = $2 AND student.school_id = h.school_id
        AND student.class_id = h.class_id AND COALESCE(student.is_active, TRUE) = TRUE
       JOIN public.school_classes c ON c.id = h.class_id AND c.school_id = h.school_id
       JOIN public.school_account_requests author ON author.id = h.author_id AND author.school_id = h.school_id
       WHERE h.school_id = $1
       ORDER BY h.due_date ASC, h.created_at DESC`,
      [session.schoolId, session.principalId]
    );
    return res.json({ success: true, data: result.rows });
  }

  if (!isUuid(session.principalId)) return fail(res, 403, 'Session parent invalide.');
  if (req.query.studentId !== undefined && !isUuid(req.query.studentId)) {
    return fail(res, 400, 'Identifiant d’élève invalide.');
  }
  const result = await query(
    `SELECT h.id, h.subject, h.title, h.instructions, h.due_date, h.created_at, h.updated_at,
            c.id AS class_id, c.name AS class_name, author.full_name AS teacher_name,
            student.id AS student_id, student.full_name AS student_name
     FROM public.school_homework h
     JOIN public.school_parent_students linked
       ON linked.school_id = h.school_id AND linked.parent_id = $2
     JOIN public.school_students student
       ON student.id = linked.student_id AND student.school_id = linked.school_id
      AND student.class_id = h.class_id AND COALESCE(student.is_active, TRUE) = TRUE
     JOIN public.school_classes c ON c.id = h.class_id AND c.school_id = h.school_id
     JOIN public.school_account_requests author ON author.id = h.author_id AND author.school_id = h.school_id
     WHERE h.school_id = $1 AND ($3::uuid IS NULL OR student.id = $3)
     ORDER BY h.due_date ASC, student.full_name ASC, h.created_at DESC`,
    [session.schoolId, session.principalId, req.query.studentId || null]
  );
  return res.json({ success: true, data: result.rows });
});

const listTeacherHomework = asyncHandler(async (req, res) => {
  await ensureHomeworkSchema();
  const session = sessionFrom(req);
  if (!session || session.principalType !== 'staff' || !TEACHER_ROLES.has(session.role)) {
    return fail(res, 403, 'Accès réservé au personnel enseignant.');
  }
  const result = await query(
    `SELECT h.id, h.subject, h.title, h.instructions, h.due_date, h.created_at, h.updated_at,
            c.id AS class_id, c.name AS class_name
     FROM public.school_homework h
     JOIN public.school_classes c ON c.id = h.class_id AND c.school_id = h.school_id
     WHERE h.school_id = $1 AND h.author_id = $2
     ORDER BY h.due_date ASC, h.created_at DESC`,
    [session.schoolId, session.principalId]
  );
  return res.json({ success: true, data: result.rows });
});

const listTeacherClasses = asyncHandler(async (req, res) => {
  const session = sessionFrom(req);
  if (!session || session.principalType !== 'staff' || !TEACHER_ROLES.has(session.role)) {
    return fail(res, 403, 'Accès réservé au personnel enseignant.');
  }
  const result = await query(
    `SELECT DISTINCT c.id, c.name,
            COALESCE(schedule.subject, c.name) AS subject
     FROM public.school_classes c
     LEFT JOIN LATERAL (
       SELECT subject
       FROM public.school_schedules
       WHERE school_id = c.school_id AND class_id = c.id
         AND (teacher_id = $2 OR c.staff_id = $2)
       ORDER BY start_time
       LIMIT 1
     ) schedule ON TRUE
     WHERE c.school_id = $1 AND (c.staff_id = $2 OR EXISTS (
       SELECT 1 FROM public.school_schedules assigned
       WHERE assigned.school_id = c.school_id AND assigned.class_id = c.id AND assigned.teacher_id = $2
     ))
     ORDER BY c.name`,
    [session.schoolId, session.principalId]
  );
  return res.json({ success: true, data: result.rows });
});

const createHomework = asyncHandler(async (req, res) => {
  await ensureHomeworkSchema();
  const session = sessionFrom(req);
  if (!session || session.principalType !== 'staff' || !TEACHER_ROLES.has(session.role)) {
    return fail(res, 403, 'Accès réservé au personnel enseignant.');
  }

  const { classId, title, instructions, dueDate } = req.body || {};
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const cleanInstructions = typeof instructions === 'string' ? instructions.trim() : '';
  if (!isUuid(classId)) return fail(res, 400, 'Choisissez une classe valide.');
  if (!cleanTitle || cleanTitle.length > 160) return fail(res, 400, 'Le titre est obligatoire et limité à 160 caractères.');
  if (!cleanInstructions || cleanInstructions.length > 5000) {
    return fail(res, 400, 'Les consignes sont obligatoires et limitées à 5 000 caractères.');
  }
  if (!isValidDate(dueDate) || dueDate < new Date().toISOString().slice(0, 10)) {
    return fail(res, 400, 'La date limite doit être une date valide, aujourd’hui ou ultérieure.');
  }

  const assignedClass = await query(
    `SELECT c.id, COALESCE(sch.subject, c.name) AS subject
     FROM public.school_classes c
     LEFT JOIN LATERAL (
       SELECT subject
       FROM public.school_schedules
       WHERE school_id = c.school_id AND class_id = c.id
         AND (teacher_id = $3 OR c.staff_id = $3)
       ORDER BY start_time
       LIMIT 1
     ) sch ON TRUE
     WHERE c.id = $1 AND c.school_id = $2
       AND (c.staff_id = $3 OR EXISTS (
         SELECT 1 FROM public.school_schedules assigned
         WHERE assigned.school_id = c.school_id AND assigned.class_id = c.id AND assigned.teacher_id = $3
       ))`,
    [classId, session.schoolId, session.principalId]
  );
  if (!assignedClass.rows.length) return fail(res, 403, 'Vous n’êtes pas affecté à cette classe.');

  const result = await query(
    `INSERT INTO public.school_homework
       (school_id, class_id, author_id, subject, title, instructions, due_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7::date)
     RETURNING id, school_id, class_id, author_id, subject, title, instructions, due_date, created_at, updated_at`,
    [session.schoolId, classId, session.principalId, assignedClass.rows[0].subject, cleanTitle, cleanInstructions, dueDate]
  );
  const homework = { ...result.rows[0], class_name: null };
  socketService.broadcastSchool(session.schoolId, 'school:homework_updated', {
    homeworkId: homework.id,
    classId: homework.class_id,
    action: 'created'
  });
  return res.status(201).json({ success: true, data: homework });
});

module.exports = {
  ensureHomeworkSchema,
  listMyHomework,
  listTeacherHomework,
  listTeacherClasses,
  createHomework
};
