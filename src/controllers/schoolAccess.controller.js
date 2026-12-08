const { query, pool } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');
const socketService = require('../services/socket.service');

const SCHOOL_ROLES = ['directeur', 'prefet', 'enseignant', 'professeur'];
const ALLOWED_MODULES = [
  'students',
  'classes',
  'schedules',
  'library',
  'homework',
  'fees',
  'account-requests',
  'parents',
  'subjects',
  'evaluations',
  'attendance',
  'resources',
  'reports',
  'export',
  'admissions',
  'documents',
  'canteen',
  'transport',
  'payments',
  'preparations',
  'access-tasks',
  'announcements',
  'meetings',
  'school-groups',
  'transfers',
  'regulation'
];
const TASK_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GRACE_PERIOD_DAYS = 30;

const isUuid = (value) => typeof value === 'string' && UUID_PATTERN.test(value);
const respondError = (res, status, error) => res.status(status).json({ success: false, error });

const getPromoterSchool = async (req) => {
  if (req.schoolSession || !req.userId) return null;
  const result = await query(
    `SELECT id, school_name, status
     FROM public.school_requests
     WHERE user_id = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [req.userId]
  );
  const school = result.rows[0];
  if (!school || !['approuve', 'approuvé'].includes(String(school.status || '').trim().toLowerCase())) {
    return null;
  }
  return school;
};

const withTransaction = async (callback) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

const validateStaffId = (staffId, res) => {
  if (!isUuid(staffId)) {
    respondError(res, 400, 'Identifiant du membre du personnel invalide.');
    return false;
  }
  return true;
};

const getPromoterOverview = asyncHandler(async (req, res) => {
  const school = await getPromoterSchool(req);
  if (!school) return respondError(res, 403, 'École approuvée introuvable pour ce promoteur.');

  const [staffResult, studentsResult, tasksResult, auditResult] = await Promise.all([
    query(
      `SELECT sar.id, sar.full_name, sar.email, sar.phone, sar.role, sar.status,
              COALESCE(sar.is_active, TRUE) AS is_active, sar.created_at,
              sar.termination_requested_at, sar.termination_scheduled_at,
              sar.termination_cancelled_at, sar.termination_confirmed_at,
              ma.modules, ma.staff_id IS NOT NULL AS modules_customized,
              COALESCE(classes.assigned_classes, '[]'::json) AS assigned_classes,
              COALESCE(classes.student_count, 0)::int AS student_count
       FROM public.school_account_requests sar
       LEFT JOIN public.school_staff_module_assignments ma
         ON ma.staff_id = sar.id AND ma.school_id = sar.school_id
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object(
                  'id', c.id, 'name', c.name, 'level', c.level
                ) ORDER BY c.name) AS assigned_classes,
                COUNT(DISTINCT s.id)::int AS student_count
         FROM public.school_classes c
         LEFT JOIN public.school_students s
           ON s.class_id = c.id AND s.school_id = c.school_id AND COALESCE(s.is_active, TRUE)
         WHERE c.school_id = sar.school_id
           AND (sar.role IN ('directeur', 'prefet') OR c.staff_id = sar.id)
       ) classes ON TRUE
       WHERE sar.school_id = $1
       ORDER BY sar.role, sar.full_name`,
      [school.id]
    ),
    query(
      `SELECT s.id, s.full_name, s.first_name, s.last_name, s.gender, s.birth_date,
              s.class_id, c.name AS class_name, c.level AS class_level,
              COALESCE(s.is_active, TRUE) AS is_active, s.created_at,
              COALESCE(fee_totals.amount_due, 0) AS amount_due,
              COALESCE(fee_totals.amount_paid, 0) AS amount_paid,
              COALESCE(grade_totals.grade_count, 0)::int AS grade_count,
              COALESCE(attendance_totals.record_count, 0)::int AS attendance_count
       FROM public.school_students s
       LEFT JOIN public.school_classes c ON c.id = s.class_id AND c.school_id = s.school_id
       LEFT JOIN LATERAL (
         SELECT SUM(f.amount_due) AS amount_due, SUM(f.amount_paid) AS amount_paid
         FROM public.school_fees f
         WHERE f.student_id = s.id AND f.school_id = s.school_id
       ) fee_totals ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS grade_count
         FROM public.school_grades g
         JOIN public.school_evaluations e ON e.id = g.evaluation_id AND e.school_id = s.school_id
         WHERE g.student_id = s.id
       ) grade_totals ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS record_count
         FROM public.school_attendance a
         WHERE a.student_id = s.id AND a.school_id = s.school_id
       ) attendance_totals ON TRUE
       WHERE s.school_id = $1
       ORDER BY c.name NULLS LAST, s.full_name`,
      [school.id]
    ),
    query(
      `SELECT id, assigned_staff_id, title, description, status, due_at, created_at, updated_at
       FROM public.school_task_delegations
       WHERE school_id = $1
       ORDER BY created_at DESC`,
      [school.id]
    ),
    query(
      `SELECT id, staff_id, actor_id, action_type, details, created_at
       FROM public.school_access_audit
       WHERE school_id = $1
       ORDER BY created_at DESC`,
      [school.id]
    )
  ]);

  const staffByRole = SCHOOL_ROLES.reduce((groups, role) => {
    groups[role] = [];
    return groups;
  }, {});
  for (const staff of staffResult.rows) {
    if (!staffByRole[staff.role]) staffByRole[staff.role] = [];
    staffByRole[staff.role].push({
      ...staff,
      moduleAssignment: {
        customized: staff.modules_customized,
        modules: staff.modules_customized ? staff.modules || [] : null
      },
      availableData: {
        assignedClasses: staff.assigned_classes,
        studentCount: staff.student_count
      }
    });
  }

  const studentsByClass = studentsResult.rows.reduce((groups, student) => {
    const classKey = student.class_id || 'unassigned';
    if (!groups[classKey]) {
      groups[classKey] = {
        classId: student.class_id,
        className: student.class_name || 'Sans classe',
        classLevel: student.class_level || null,
        students: []
      };
    }
    groups[classKey].students.push(student);
    return groups;
  }, {});

  return res.json({
    success: true,
    data: {
      school: { id: school.id, name: school.school_name },
      staffByRole,
      studentsByClass: Object.values(studentsByClass),
      moduleAllowlist: ALLOWED_MODULES,
      taskDelegations: tasksResult.rows,
      terminationAudit: auditResult.rows
    }
  });
});

const replaceStaffModules = asyncHandler(async (req, res) => {
  const { staffId } = req.params;
  const { modules } = req.body;
  if (!validateStaffId(staffId, res)) return;
  if (!Array.isArray(modules) || modules.some((module) => typeof module !== 'string')) {
    return respondError(res, 400, '`modules` doit être une liste explicite de modules.');
  }
  const invalidModules = modules.filter((module) => !ALLOWED_MODULES.includes(module));
  if (invalidModules.length) {
    return res.status(400).json({
      success: false,
      error: 'La liste contient un module non autorisé.',
      invalidModules
    });
  }
  if (new Set(modules).size !== modules.length) {
    return respondError(res, 400, 'La liste des modules ne doit pas contenir de doublons.');
  }

  const school = await getPromoterSchool(req);
  if (!school) return respondError(res, 403, 'École approuvée introuvable pour ce promoteur.');
  const staff = await query(
    'SELECT id FROM public.school_account_requests WHERE id = $1 AND school_id = $2',
    [staffId, school.id]
  );
  if (!staff.rows.length) return respondError(res, 404, 'Membre du personnel introuvable dans cette école.');

  const saved = await query(
    `INSERT INTO public.school_staff_module_assignments (school_id, staff_id, modules, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (school_id, staff_id)
     DO UPDATE SET modules = EXCLUDED.modules, updated_at = NOW()
     RETURNING staff_id, school_id, modules, updated_at`,
    [school.id, staffId, modules]
  );
  socketService.broadcastSchool(school.id, 'school:modules_updated', {
    staffId: saved.rows[0].staff_id,
    modules: saved.rows[0].modules,
    updatedAt: saved.rows[0].updated_at
  });
  return res.json({ success: true, data: saved.rows[0] });
});

const createTaskDelegation = asyncHandler(async (req, res) => {
  const { staffId, title, description = null, dueAt = null } = req.body;
  if (!validateStaffId(staffId, res)) return;
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 160) {
    return respondError(res, 400, 'Un titre de 1 à 160 caractères est requis.');
  }
  if (description !== null && (typeof description !== 'string' || description.length > 5000)) {
    return respondError(res, 400, 'La description doit contenir au maximum 5000 caractères.');
  }
  if (dueAt !== null && (typeof dueAt !== 'string' || Number.isNaN(Date.parse(dueAt)))) {
    return respondError(res, 400, 'La date limite est invalide.');
  }

  const school = await getPromoterSchool(req);
  if (!school) return respondError(res, 403, 'École approuvée introuvable pour ce promoteur.');
  const staff = await query(
    `SELECT id FROM public.school_account_requests
     WHERE id = $1 AND school_id = $2 AND LOWER(status) IN ('approuve', 'approuvé')
       AND COALESCE(is_active, TRUE) = TRUE`,
    [staffId, school.id]
  );
  if (!staff.rows.length) return respondError(res, 404, 'Membre du personnel actif introuvable dans cette école.');

  const result = await query(
    `INSERT INTO public.school_task_delegations
       (school_id, assigned_staff_id, created_by, title, description, due_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, school_id, assigned_staff_id, created_by, title, description, status, due_at, created_at`,
    [school.id, staffId, req.userId, title.trim(), description, dueAt]
  );
  return res.status(201).json({ success: true, data: result.rows[0] });
});

const listTaskDelegations = asyncHandler(async (req, res) => {
  const school = await getPromoterSchool(req);
  if (!school) return respondError(res, 403, 'École approuvée introuvable pour ce promoteur.');
  const { staffId, status } = req.query;
  if (staffId && !isUuid(staffId)) return respondError(res, 400, 'Identifiant du membre du personnel invalide.');
  if (status && !TASK_STATUSES.includes(status)) return respondError(res, 400, 'Statut de tâche invalide.');

  const result = await query(
    `SELECT t.*, sar.full_name AS staff_name, sar.role AS staff_role
     FROM public.school_task_delegations t
     LEFT JOIN public.school_account_requests sar
       ON sar.id = t.assigned_staff_id AND sar.school_id = t.school_id
     WHERE t.school_id = $1
       AND ($2::uuid IS NULL OR t.assigned_staff_id = $2)
       AND ($3::text IS NULL OR t.status = $3)
     ORDER BY t.created_at DESC`,
    [school.id, staffId || null, status || null]
  );
  return res.json({ success: true, data: result.rows });
});

const updateTaskDelegation = asyncHandler(async (req, res) => {
  const { taskId } = req.params;
  if (!isUuid(taskId)) return respondError(res, 400, 'Identifiant de tâche invalide.');
  const { staffId, title, description, dueAt, status } = req.body;
  if (staffId !== undefined && !isUuid(staffId)) return respondError(res, 400, 'Identifiant du membre du personnel invalide.');
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.trim().length > 160)) {
    return respondError(res, 400, 'Le titre doit contenir de 1 à 160 caractères.');
  }
  if (description !== undefined && description !== null && (typeof description !== 'string' || description.length > 5000)) {
    return respondError(res, 400, 'La description doit contenir au maximum 5000 caractères.');
  }
  if (dueAt !== undefined && dueAt !== null && (typeof dueAt !== 'string' || Number.isNaN(Date.parse(dueAt)))) {
    return respondError(res, 400, 'La date limite est invalide.');
  }
  if (status !== undefined && !TASK_STATUSES.includes(status)) return respondError(res, 400, 'Statut de tâche invalide.');
  const changes = { assigned_staff_id: staffId, title: title === undefined ? undefined : title.trim(), description, due_at: dueAt, status };
  const keys = Object.keys(changes).filter((key) => changes[key] !== undefined);
  if (!keys.length) return respondError(res, 400, 'Aucune modification fournie.');

  const school = await getPromoterSchool(req);
  if (!school) return respondError(res, 403, 'École approuvée introuvable pour ce promoteur.');
  if (staffId) {
    const staff = await query(
      `SELECT id FROM public.school_account_requests
       WHERE id = $1 AND school_id = $2 AND LOWER(status) IN ('approuve', 'approuvé')
         AND COALESCE(is_active, TRUE) = TRUE`,
      [staffId, school.id]
    );
    if (!staff.rows.length) return respondError(res, 404, 'Membre du personnel actif introuvable dans cette école.');
  }

  const values = [school.id, taskId];
  const assignments = keys.map((key) => {
    values.push(changes[key]);
    return `${key} = $${values.length}`;
  });
  const result = await query(
    `UPDATE public.school_task_delegations
     SET ${assignments.join(', ')}, updated_at = NOW()
     WHERE school_id = $1 AND id = $2
     RETURNING *`,
    values
  );
  if (!result.rows.length) return respondError(res, 404, 'Délégation introuvable dans cette école.');
  return res.json({ success: true, data: result.rows[0] });
});

const scheduleStaffTermination = asyncHandler(async (req, res) => {
  const { staffId } = req.params;
  if (!validateStaffId(staffId, res)) return;
  const school = await getPromoterSchool(req);
  if (!school) return respondError(res, 403, 'École approuvée introuvable pour ce promoteur.');

  const state = await withTransaction(async (client) => {
    const staffResult = await client.query(
      `SELECT id, full_name, role, status, is_active, termination_requested_at,
              termination_scheduled_at, termination_confirmed_at
       FROM public.school_account_requests
       WHERE id = $1 AND school_id = $2
       FOR UPDATE`,
      [staffId, school.id]
    );
    const staff = staffResult.rows[0];
    if (!staff) return { error: 'Membre du personnel introuvable dans cette école.', status: 404 };
    if (staff.termination_confirmed_at) return { error: 'La suppression a déjà été confirmée par un administrateur.', status: 409 };
    if (staff.termination_scheduled_at) return { staff, alreadyScheduled: true };
    if (!['approuve', 'approuvé'].includes(String(staff.status || '').trim().toLowerCase()) ||
        staff.is_active === false) {
      return { error: 'Seul un compte du personnel actif et approuvé peut être programmé.', status: 409 };
    }

    const updated = await client.query(
      `UPDATE public.school_account_requests
       SET is_active = FALSE,
           termination_requested_at = NOW(),
           termination_scheduled_at = NOW() + ($3 * INTERVAL '1 day'),
           termination_cancelled_at = NULL
       WHERE id = $1 AND school_id = $2
       RETURNING id, full_name, role, is_active, termination_requested_at, termination_scheduled_at`,
      [staffId, school.id, GRACE_PERIOD_DAYS]
    );
    await client.query(
      `INSERT INTO public.school_access_audit
         (school_id, staff_id, actor_id, action_type, details)
       VALUES ($1, $2, $3, 'termination_scheduled', $4::jsonb)`,
      [school.id, staffId, req.userId, JSON.stringify({ gracePeriodDays: GRACE_PERIOD_DAYS })]
    );
    return { staff: updated.rows[0], alreadyScheduled: false };
  });
  if (state.error) return respondError(res, state.status, state.error);
  return res.json({
    success: true,
    data: state.staff,
    alreadyScheduled: state.alreadyScheduled,
    message: 'Accès révoqué immédiatement. La suppression ne pourra être confirmée qu’après 30 jours.'
  });
});

const cancelStaffTermination = asyncHandler(async (req, res) => {
  const { staffId } = req.params;
  if (!validateStaffId(staffId, res)) return;
  const school = await getPromoterSchool(req);
  if (!school) return respondError(res, 403, 'École approuvée introuvable pour ce promoteur.');

  const state = await withTransaction(async (client) => {
    const staffResult = await client.query(
      `SELECT id, full_name, role, status, is_active, termination_scheduled_at,
              termination_confirmed_at, termination_cancelled_at
       FROM public.school_account_requests
       WHERE id = $1 AND school_id = $2
       FOR UPDATE`,
      [staffId, school.id]
    );
    const staff = staffResult.rows[0];
    if (!staff) return { error: 'Membre du personnel introuvable dans cette école.', status: 404 };
    if (staff.termination_confirmed_at) return { error: 'Une suppression confirmée ne peut pas être annulée.', status: 409 };
    if (!staff.termination_scheduled_at) return { error: 'Aucune suppression différée à annuler.', status: 409 };
    if (staff.termination_cancelled_at) return { staff, alreadyCancelled: true };
    if (!['approuve', 'approuvé'].includes(String(staff.status || '').trim().toLowerCase()) ||
        staff.is_active !== false) {
      return { error: 'Le compte ne peut pas être réactivé dans son état actuel.', status: 409 };
    }

    const updated = await client.query(
      `UPDATE public.school_account_requests
       SET is_active = TRUE, termination_cancelled_at = NOW(),
           termination_requested_at = NULL, termination_scheduled_at = NULL
       WHERE id = $1 AND school_id = $2
       RETURNING id, full_name, role, is_active, termination_cancelled_at`,
      [staffId, school.id]
    );
    await client.query(
      `INSERT INTO public.school_access_audit
         (school_id, staff_id, actor_id, action_type, details)
       VALUES ($1, $2, $3, 'termination_cancelled', '{}'::jsonb)`,
      [school.id, staffId, req.userId]
    );
    return { staff: updated.rows[0], alreadyCancelled: false };
  });
  if (state.error) return respondError(res, state.status, state.error);
  return res.json({ success: true, data: state.staff, alreadyCancelled: state.alreadyCancelled });
});

const confirmStaffDeletion = asyncHandler(async (req, res) => {
  if (!req.user || req.user.is_global_admin !== true) {
    return respondError(res, 403, 'Seul un administrateur de plateforme peut confirmer la suppression.');
  }
  const { staffId } = req.params;
  if (!isUuid(staffId)) return respondError(res, 400, 'Identifiant du membre du personnel invalide.');

  const result = await withTransaction(async (client) => {
    const staffResult = await client.query(
      `SELECT id, school_id, full_name, email, role, termination_scheduled_at,
              termination_confirmed_at, is_active
       FROM public.school_account_requests
       WHERE id = $1
       FOR UPDATE`,
      [staffId]
    );
    const staff = staffResult.rows[0];
    if (!staff) {
      const audit = await client.query(
        `SELECT school_id, staff_id, details, created_at
         FROM public.school_access_audit
         WHERE staff_id = $1 AND action_type = 'termination_confirmed'
         LIMIT 1`,
        [staffId]
      );
      if (audit.rows.length) return { alreadyConfirmed: true, audit: audit.rows[0] };
      return { error: 'Membre du personnel introuvable.', status: 404 };
    }
    if (staff.termination_confirmed_at) {
      const audit = await client.query(
        `SELECT school_id, staff_id, details, created_at
         FROM public.school_access_audit
         WHERE staff_id = $1 AND action_type = 'termination_confirmed'
         LIMIT 1`,
        [staffId]
      );
      return { alreadyConfirmed: true, audit: audit.rows[0] || null };
    }
    if (!staff.termination_scheduled_at) {
      return { error: 'Aucune suppression différée n’a été programmée.', status: 409 };
    }
    if (staff.is_active) return { error: 'Le compte doit être révoqué avant la suppression.', status: 409 };

    const due = await client.query(
      `SELECT termination_scheduled_at <= NOW() AS is_due
       FROM public.school_account_requests
       WHERE id = $1 AND school_id = $2`,
      [staffId, staff.school_id]
    );
    if (!due.rows[0]?.is_due) {
      return { error: 'La période de grâce de 30 jours n’est pas encore écoulée.', status: 409 };
    }

    await client.query(
      'UPDATE public.school_classes SET staff_id = NULL WHERE staff_id = $1 AND school_id = $2',
      [staffId, staff.school_id]
    );
    await client.query(
      'UPDATE public.school_schedules SET teacher_id = NULL WHERE teacher_id = $1 AND school_id = $2',
      [staffId, staff.school_id]
    );
    await client.query(
      'UPDATE public.school_task_delegations SET assigned_staff_id = NULL, updated_at = NOW() WHERE assigned_staff_id = $1 AND school_id = $2',
      [staffId, staff.school_id]
    );
    const details = {
      role: staff.role,
      scheduledAt: staff.termination_scheduled_at,
      identityAnonymized: true,
      preservedRecords: ['classes', 'grades', 'attendance', 'fees', 'payments', 'resources', 'lesson_preparations']
    };
    await client.query(
      `INSERT INTO public.school_access_audit
         (school_id, staff_id, actor_id, action_type, details)
       VALUES ($1, $2, $3, 'termination_confirmed', $4::jsonb)
       ON CONFLICT (staff_id) WHERE action_type = 'termination_confirmed'
       DO NOTHING`,
      [staff.school_id, staffId, req.userId, JSON.stringify(details)]
    );
    await client.query(
      `UPDATE public.school_account_requests
       SET status = 'supprime', is_active = FALSE,
           full_name = 'Compte supprimé',
           email = 'deleted+' || id::text || '@invalid.local',
           phone = NULL, generated_code = NULL,
           termination_confirmed_at = NOW()
       WHERE id = $1 AND school_id = $2`,
      [staffId, staff.school_id]
    );
    return { deleted: true, staffId, schoolId: staff.school_id };
  });

  if (result.error) return respondError(res, result.status, result.error);
  return res.json({
    success: true,
    alreadyConfirmed: result.alreadyConfirmed || false,
    data: result.audit || { staffId: result.staffId, schoolId: result.schoolId },
    message: result.alreadyConfirmed
      ? 'Cette suppression avait déjà été confirmée.'
      : 'Compte désactivé et identité anonymisée après le délai de 30 jours; les dossiers scolaires sont conservés.'
  });
});

const listPendingStaffTerminations = asyncHandler(async (req, res) => {
  if (!req.user || req.user.is_global_admin !== true) {
    return respondError(res, 403, 'Seul un administrateur de plateforme peut consulter ces suppressions.');
  }
  const result = await query(
    `SELECT sar.id, sar.school_id, sr.school_name, sar.full_name, sar.role,
            sar.termination_requested_at, sar.termination_scheduled_at,
            sar.termination_scheduled_at <= NOW() AS can_confirm
     FROM public.school_account_requests sar
     JOIN public.school_requests sr ON sr.id = sar.school_id
     WHERE sar.termination_scheduled_at IS NOT NULL
       AND sar.termination_confirmed_at IS NULL
       AND sar.is_active = FALSE
     ORDER BY sar.termination_scheduled_at ASC`
  );
  return res.json({ success: true, data: result.rows });
});

const listMyTaskDelegations = asyncHandler(async (req, res) => {
  const session = req.schoolSession;
  if (!session || session.principalType !== 'staff' || !SCHOOL_ROLES.includes(session.role)) {
    return respondError(res, 403, 'Accès réservé au personnel scolaire.');
  }
  const result = await query(
    `SELECT id, title, description, status, due_at, created_at, updated_at
     FROM public.school_task_delegations
     WHERE school_id = $1 AND assigned_staff_id = $2
     ORDER BY status, due_at NULLS LAST, created_at DESC`,
    [session.schoolId, session.principalId]
  );
  return res.json({ success: true, data: result.rows });
});

const updateMyTaskStatus = asyncHandler(async (req, res) => {
  const task = req.delegatedSchoolTask;
  const status = req.body?.status;
  if (!task) return respondError(res, 403, 'Tâche déléguée non autorisée.');
  if (!['in_progress', 'completed'].includes(status)) {
    return respondError(res, 400, 'Le statut doit être in_progress ou completed.');
  }
  if (task.status === 'completed') {
    return respondError(res, 409, 'Une tâche terminée ne peut pas être modifiée.');
  }
  const result = await query(
    `UPDATE public.school_task_delegations
     SET status = $4, updated_at = NOW()
     WHERE id = $1 AND school_id = $2 AND assigned_staff_id = $3
       AND status IN ('pending', 'in_progress')
     RETURNING id, title, description, status, due_at, updated_at`,
    [task.id, req.schoolSession.schoolId, req.schoolSession.principalId, status]
  );
  if (!result.rows.length) return respondError(res, 409, 'La tâche n’est plus disponible.');
  return res.json({ success: true, data: result.rows[0] });
});

module.exports = {
  ALLOWED_MODULES,
  GRACE_PERIOD_DAYS,
  getPromoterOverview,
  replaceStaffModules,
  createTaskDelegation,
  listTaskDelegations,
  updateTaskDelegation,
  scheduleStaffTermination,
  cancelStaffTermination,
  confirmStaffDeletion,
  listPendingStaffTerminations,
  listMyTaskDelegations,
  updateMyTaskStatus
};
