const crypto = require('crypto');
const { query, pool } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');
const { ensureSchoolParentLinks } = require('../utils/schoolParentLinks');
const socketService = require('../services/socket.service');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STAFF_ROLES = ['directeur', 'prefet', 'enseignant', 'professeur'];
const TRANSFERABLE_STAFF_ROLES = ['directeur', 'prefet', 'enseignant', 'professeur'];
let schemaEnsured = false;

const isUuid = (value) => typeof value === 'string' && UUID_PATTERN.test(value);
const fail = (res, status, error) => res.status(status).json({ success: false, error });
const normalizePhone = (value) => {
  if (typeof value !== 'string') return null;
  const phone = value.replace(/\D/g, '');
  return phone.length >= 7 && phone.length <= 15 ? phone : null;
};

const ensureSchema = async () => {
  if (schemaEnsured) return;
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_transfer_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      source_school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      destination_school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE RESTRICT,
      entity_type TEXT NOT NULL CHECK (entity_type IN ('student', 'staff')),
      entity_id UUID NOT NULL,
      entity_name TEXT NOT NULL,
      entity_role TEXT,
      target_class_id UUID REFERENCES public.school_classes(id) ON DELETE SET NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      requested_by UUID NOT NULL,
      requester_role TEXT NOT NULL,
      requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reviewed_by UUID,
      reviewed_at TIMESTAMPTZ,
      review_message TEXT
    )
  `);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_school_transfer_pending_entity
    ON public.school_transfer_requests (source_school_id, entity_type, entity_id)
    WHERE status = 'pending'
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_transfer_source_status
    ON public.school_transfer_requests (source_school_id, status, requested_at DESC)
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_parent_accounts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      student_id UUID REFERENCES public.school_students(id) ON DELETE SET NULL,
      full_name TEXT NOT NULL,
      phone TEXT,
      phone_normalized TEXT,
      email TEXT,
      generated_code TEXT NOT NULL UNIQUE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    ALTER TABLE public.school_parent_accounts
      ADD COLUMN IF NOT EXISTS phone_normalized TEXT,
      ADD COLUMN IF NOT EXISTS email TEXT
  `);
  await query('ALTER TABLE public.school_parent_accounts ALTER COLUMN student_id DROP NOT NULL');
  await query('ALTER TABLE public.school_parent_accounts DROP CONSTRAINT IF EXISTS school_parent_accounts_student_id_fkey');
  await query(`
    ALTER TABLE public.school_parent_accounts
      ADD CONSTRAINT school_parent_accounts_student_id_fkey
      FOREIGN KEY (student_id) REFERENCES public.school_students(id) ON DELETE SET NULL
  `);
  await query(`
    UPDATE public.school_parent_accounts
    SET phone_normalized = regexp_replace(phone, '[^0-9]', '', 'g')
    WHERE phone_normalized IS NULL AND phone IS NOT NULL
  `);
  await ensureSchoolParentLinks();
  schemaEnsured = true;
};

const getActor = async (req) => {
  const session = req.schoolSession;
  if (session?.schoolSession && isUuid(session.schoolId) && isUuid(session.principalId)) {
    const result = await query(
      'SELECT user_id FROM public.school_requests WHERE id = $1 AND LOWER(status) IN (\'approuve\', \'approuvé\')',
      [session.schoolId]
    );
    if (!result.rows[0]) return null;
    return {
      schoolId: session.schoolId,
      schoolOwnerId: result.rows[0].user_id,
      type: session.principalType,
      id: session.principalId,
      role: session.role
    };
  }
  if (!isUuid(req.userId)) return null;
  const result = await query(
    `SELECT id, user_id FROM public.school_requests
     WHERE user_id = $1 AND LOWER(status) IN ('approuve', 'approuvé')
     ORDER BY created_at DESC LIMIT 1`,
    [req.userId]
  );
  if (!result.rows[0]) return null;
  return { schoolId: result.rows[0].id, schoolOwnerId: req.userId, type: 'promoter', id: req.userId, role: 'promoter' };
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

const getTransferOptions = asyncHandler(async (req, res) => {
  await ensureSchema();
  const actor = await getActor(req);
  if (!actor || (actor.type !== 'promoter' && !['directeur', 'prefet'].includes(actor.role))) {
    return fail(res, 403, 'Le module Transferts est réservé au promoteur, au directeur et au préfet.');
  }
  const [schools, students, staff] = await Promise.all([
    query(
      `SELECT id, school_name, school_type, school_address
       FROM public.school_requests
       WHERE LOWER(status) IN ('approuve', 'approuvé') AND id <> $1
       ORDER BY school_name`,
      [actor.schoolId]
    ),
    query(
      `SELECT s.id, s.full_name, s.class_id, c.name AS class_name
       FROM public.school_students s
       LEFT JOIN public.school_classes c ON c.id = s.class_id AND c.school_id = s.school_id
       WHERE s.school_id = $1 AND COALESCE(s.is_active, TRUE) = TRUE
       ORDER BY s.full_name`,
      [actor.schoolId]
    ),
    query(
      `SELECT id, full_name, role
       FROM public.school_account_requests
       WHERE school_id = $1 AND role = ANY($2::text[])
         AND LOWER(status) IN ('approuve', 'approuvé') AND COALESCE(is_active, TRUE) = TRUE
       ORDER BY full_name`,
      [actor.schoolId, TRANSFERABLE_STAFF_ROLES]
    )
  ]);
  return res.json({
    success: true,
    data: { schools: schools.rows, students: students.rows, staff: staff.rows }
  });
});

const getDestinationClasses = asyncHandler(async (req, res) => {
  await ensureSchema();
  const actor = await getActor(req);
  if (!actor || (actor.type !== 'promoter' && !['directeur', 'prefet'].includes(actor.role))) {
    return fail(res, 403, 'Accès réservé au personnel de direction.');
  }
  const destinationSchoolId = req.params.schoolId;
  if (!isUuid(destinationSchoolId) || destinationSchoolId === actor.schoolId) {
    return fail(res, 400, 'École de destination invalide.');
  }
  const school = await query(
    `SELECT id FROM public.school_requests
     WHERE id = $1 AND LOWER(status) IN ('approuve', 'approuvé')`,
    [destinationSchoolId]
  );
  if (!school.rows.length) return fail(res, 404, 'École approuvée introuvable.');
  const classes = await query(
    'SELECT id, name, level FROM public.school_classes WHERE school_id = $1 ORDER BY name',
    [destinationSchoolId]
  );
  return res.json({ success: true, data: classes.rows });
});

const createTransferRequest = asyncHandler(async (req, res) => {
  await ensureSchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'staff' || !['directeur', 'prefet'].includes(actor.role)) {
    return fail(res, 403, 'Seuls le directeur et le préfet peuvent demander un transfert.');
  }
  const { entityType, entityId, destinationSchoolId, targetClassId } = req.body;
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (!['student', 'staff'].includes(entityType) || !isUuid(entityId) || !isUuid(destinationSchoolId) ||
      reason.length < 5 || reason.length > 1200) {
    return fail(res, 400, 'Profil, école de destination et motif de transfert valides requis.');
  }
  if (destinationSchoolId === actor.schoolId) return fail(res, 400, 'Choisissez une autre école.');
  const destination = await query(
    `SELECT id FROM public.school_requests
     WHERE id = $1 AND LOWER(status) IN ('approuve', 'approuvé')`,
    [destinationSchoolId]
  );
  if (!destination.rows.length) return fail(res, 404, 'L’école de destination doit être approuvée.');

  let entity;
  if (entityType === 'student') {
    const student = await query(
      `SELECT id, full_name, class_id FROM public.school_students
       WHERE id = $1 AND school_id = $2 AND COALESCE(is_active, TRUE) = TRUE`,
      [entityId, actor.schoolId]
    );
    entity = student.rows[0];
    if (targetClassId && !isUuid(targetClassId)) return fail(res, 400, 'Classe de destination invalide.');
    if (targetClassId) {
      const targetClass = await query(
        'SELECT id FROM public.school_classes WHERE id = $1 AND school_id = $2',
        [targetClassId, destinationSchoolId]
      );
      if (!targetClass.rows.length) return fail(res, 404, 'La classe choisie n’appartient pas à l’école de destination.');
    }
  } else {
    if (targetClassId) return fail(res, 400, 'Une classe cible ne s’applique qu’au transfert d’un élève.');
    const staff = await query(
      `SELECT id, full_name, role FROM public.school_account_requests
       WHERE id = $1 AND school_id = $2 AND role = ANY($3::text[])
         AND LOWER(status) IN ('approuve', 'approuvé') AND COALESCE(is_active, TRUE) = TRUE`,
      [entityId, actor.schoolId, TRANSFERABLE_STAFF_ROLES]
    );
    entity = staff.rows[0];
  }
  if (!entity) return fail(res, 404, 'Le profil à transférer est introuvable dans cette école.');

  try {
    const result = await query(
      `INSERT INTO public.school_transfer_requests
         (source_school_id, destination_school_id, entity_type, entity_id, entity_name,
          entity_role, target_class_id, reason, requested_by, requester_role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, source_school_id, destination_school_id, entity_type, entity_id,
                 entity_name, entity_role, target_class_id, reason, status, requested_at`,
      [
        actor.schoolId, destinationSchoolId, entityType, entity.id, entity.full_name,
        entity.role || null, targetClassId || null, reason, actor.id, actor.role
      ]
    );
    socketService.broadcastSchool(actor.schoolId, 'school:transfer_updated', { id: result.rows[0].id, status: 'pending' });
    if (actor.schoolOwnerId) {
      socketService.sendToUser(actor.schoolOwnerId, 'school:transfer_updated', { id: result.rows[0].id, status: 'pending' });
    }
    return res.status(201).json({ success: true, data: result.rows[0] });
  } catch (error) {
    if (error.code === '23505') return fail(res, 409, 'Un transfert est déjà en attente pour ce profil.');
    throw error;
  }
});

const getTransferRequests = asyncHandler(async (req, res) => {
  await ensureSchema();
  const actor = await getActor(req);
  if (!actor || (actor.type !== 'promoter' && !['directeur', 'prefet'].includes(actor.role))) {
    return fail(res, 403, 'Accès réservé au promoteur, au directeur et au préfet.');
  }
  const result = await query(
    `SELECT t.id, t.entity_type, t.entity_id, t.entity_name, t.entity_role, t.target_class_id,
            t.reason, t.status, t.requested_by, t.requester_role, t.requested_at,
            t.reviewed_by, t.reviewed_at, t.review_message,
            source.school_name AS source_school_name,
            destination.school_name AS destination_school_name
     FROM public.school_transfer_requests t
     JOIN public.school_requests source ON source.id = t.source_school_id
     JOIN public.school_requests destination ON destination.id = t.destination_school_id
     WHERE t.source_school_id = $1
     ORDER BY CASE WHEN t.status = 'pending' THEN 0 ELSE 1 END, t.requested_at DESC`,
    [actor.schoolId]
  );
  return res.json({ success: true, data: result.rows });
});

const applyStudentTransfer = async (client, transfer) => {
  const studentResult = await client.query(
    `SELECT s.id, s.school_id, s.full_name, s.class_id, s.access_code,
            pa.id AS parent_id, pa.full_name AS parent_name, pa.phone, pa.phone_normalized, pa.email
     FROM public.school_students s
     LEFT JOIN public.school_parent_students ps ON ps.student_id = s.id AND ps.school_id = s.school_id
     LEFT JOIN public.school_parent_accounts pa ON pa.id = ps.parent_id AND pa.school_id = ps.school_id
     WHERE s.id = $1 AND s.school_id = $2 AND COALESCE(s.is_active, TRUE) = TRUE
     FOR UPDATE OF s`,
    [transfer.entity_id, transfer.source_school_id]
  );
  if (!studentResult.rows.length) throw Object.assign(new Error('L’élève a changé d’école ou n’est plus actif.'), { statusCode: 409 });
  const student = studentResult.rows[0];
  if (transfer.target_class_id) {
    const targetClass = await client.query(
      'SELECT id FROM public.school_classes WHERE id = $1 AND school_id = $2',
      [transfer.target_class_id, transfer.destination_school_id]
    );
    if (!targetClass.rows.length) throw Object.assign(new Error('La classe de destination n’existe plus.'), { statusCode: 409 });
  }
  const parentMap = new Map();
  studentResult.rows.forEach((row) => {
    if (row.parent_id) parentMap.set(row.parent_id, row);
  });
  await client.query(
    `UPDATE public.school_students SET school_id = $2, class_id = $3, updated_at = NOW()
     WHERE id = $1`,
    [student.id, transfer.destination_school_id, transfer.target_class_id]
  );
  await client.query(
    'DELETE FROM public.school_parent_students WHERE student_id = $1 AND school_id = $2',
    [student.id, transfer.source_school_id]
  );

  const parentAccessCodes = [];
  for (const parent of parentMap.values()) {
    const normalizedPhone = parent.phone_normalized || normalizePhone(parent.phone);
    if (!normalizedPhone) {
      throw Object.assign(new Error(`Le parent ${parent.parent_name} doit avoir un téléphone valide avant le transfert.`), { statusCode: 409 });
    }
    const existing = await client.query(
      `SELECT id, generated_code, is_active FROM public.school_parent_accounts
       WHERE school_id = $1 AND phone_normalized = $2
       ORDER BY created_at LIMIT 1 FOR UPDATE`,
      [transfer.destination_school_id, normalizedPhone]
    );
    let destinationParent = existing.rows[0];
    let created = false;
    if (destinationParent && !destinationParent.is_active) {
      throw Object.assign(new Error(`Le compte Parent de ${parent.parent_name} est désactivé dans l’école d’arrivée.`), { statusCode: 409 });
    }
    if (!destinationParent) {
      let generatedCode = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = `PAR-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
        const code = await client.query(
          'SELECT 1 FROM public.school_parent_accounts WHERE generated_code = $1 LIMIT 1',
          [candidate]
        );
        if (!code.rows.length) { generatedCode = candidate; break; }
      }
      if (!generatedCode) throw new Error('Impossible de générer un code Parent unique pour l’école d’arrivée.');
      const inserted = await client.query(
        `INSERT INTO public.school_parent_accounts
           (school_id, student_id, full_name, phone, phone_normalized, email, generated_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, generated_code`,
        [
          transfer.destination_school_id, student.id, parent.parent_name,
          parent.phone, normalizedPhone, parent.email, generatedCode
        ]
      );
      destinationParent = inserted.rows[0];
      created = true;
    }
    await client.query(
      `INSERT INTO public.school_parent_students (school_id, parent_id, student_id)
       VALUES ($1, $2, $3) ON CONFLICT (parent_id, student_id) DO NOTHING`,
      [transfer.destination_school_id, destinationParent.id, student.id]
    );
    parentAccessCodes.push({
      parentName: parent.parent_name,
      generatedCode: destinationParent.generated_code,
      created
    });
    await client.query(
      `UPDATE public.school_parent_accounts pa
       SET student_id = (
         SELECT ps.student_id FROM public.school_parent_students ps
         JOIN public.school_students child ON child.id = ps.student_id AND child.school_id = ps.school_id
         WHERE ps.parent_id = pa.id AND ps.school_id = pa.school_id
           AND COALESCE(child.is_active, TRUE) = TRUE
         ORDER BY child.full_name LIMIT 1
       ), updated_at = NOW()
       WHERE pa.id = $1 AND pa.school_id = $2 AND pa.student_id = $3`,
      [parent.parent_id, transfer.source_school_id, student.id]
    );
  }
  return { parentAccessCodes };
};

const applyStaffTransfer = async (client, transfer) => {
  const staff = await client.query(
    `SELECT id, school_id, full_name, role
     FROM public.school_account_requests
     WHERE id = $1 AND school_id = $2 AND role = ANY($3::text[])
       AND LOWER(status) IN ('approuve', 'approuvé') AND COALESCE(is_active, TRUE) = TRUE
     FOR UPDATE`,
    [transfer.entity_id, transfer.source_school_id, TRANSFERABLE_STAFF_ROLES]
  );
  if (!staff.rows.length) throw Object.assign(new Error('Le membre du personnel n’est plus actif dans l’école source.'), { statusCode: 409 });
  await client.query(
    'UPDATE public.school_classes SET staff_id = NULL WHERE school_id = $1 AND staff_id = $2',
    [transfer.source_school_id, transfer.entity_id]
  );
  await client.query(
    `UPDATE public.school_account_requests
     SET school_id = $2, updated_at = NOW()
     WHERE id = $1 AND school_id = $3`,
    [transfer.entity_id, transfer.destination_school_id, transfer.source_school_id]
  );
  return { parentAccessCodes: [] };
};

const reviewTransferRequest = asyncHandler(async (req, res) => {
  await ensureSchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'promoter') return fail(res, 403, 'Seul le promoteur de l’école source peut traiter cette demande.');
  const { decision, message } = req.body;
  if (!isUuid(req.params.transferId) || !['approved', 'rejected'].includes(decision)) {
    return fail(res, 400, 'Demande ou décision de transfert invalide.');
  }
  const reviewMessage = typeof message === 'string' ? message.trim().slice(0, 1200) : null;
  try {
    const result = await withTransaction(async (client) => {
      const request = await client.query(
        `SELECT t.*, destination.user_id AS destination_owner_id
         FROM public.school_transfer_requests t
         JOIN public.school_requests destination ON destination.id = t.destination_school_id
         WHERE t.id = $1 AND t.source_school_id = $2 AND t.status = 'pending'
         FOR UPDATE OF t`,
        [req.params.transferId, actor.schoolId]
      );
      const transfer = request.rows[0];
      if (!transfer) throw Object.assign(new Error('Demande introuvable ou déjà traitée.'), { statusCode: 404 });
      const moved = decision === 'approved'
        ? transfer.entity_type === 'student'
          ? await applyStudentTransfer(client, transfer)
          : await applyStaffTransfer(client, transfer)
        : { parentAccessCodes: [] };
      const updated = await client.query(
        `UPDATE public.school_transfer_requests
         SET status = $3, reviewed_by = $4, reviewed_at = NOW(), review_message = $5
         WHERE id = $1 AND source_school_id = $2 AND status = 'pending'
         RETURNING id, source_school_id, destination_school_id, entity_type, entity_id,
                   entity_name, status, reviewed_at, review_message`,
        [transfer.id, actor.schoolId, decision, actor.id, reviewMessage]
      );
      if (!updated.rows.length) throw Object.assign(new Error('Cette demande a déjà été traitée.'), { statusCode: 409 });
      return {
        transfer: updated.rows[0],
        parentAccessCodes: moved.parentAccessCodes,
        destinationOwnerId: transfer.destination_owner_id
      };
    });
    const event = { id: result.transfer.id, status: decision, entityType: result.transfer.entity_type };
    socketService.broadcastSchool(actor.schoolId, 'school:transfer_updated', event);
    socketService.broadcastSchool(result.transfer.destination_school_id, 'school:transfer_updated', event);
    socketService.sendToUser(actor.schoolOwnerId, 'school:transfer_updated', event);
    if (result.destinationOwnerId) socketService.sendToUser(result.destinationOwnerId, 'school:transfer_updated', event);
    return res.json({
      success: true,
      data: { ...result.transfer, parentAccessCodes: result.parentAccessCodes }
    });
  } catch (error) {
    if (error.statusCode) return fail(res, error.statusCode, error.message);
    throw error;
  }
});

module.exports = {
  getTransferOptions,
  getDestinationClasses,
  createTransferRequest,
  getTransferRequests,
  reviewTransferRequest
};
