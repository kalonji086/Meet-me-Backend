const { query, pool } = require('../config/db');
const logger = require('../utils/logger');
const { asyncHandler } = require('../middleware/error.middleware');
const { ensureSchoolParentLinks } = require('../utils/schoolParentLinks');
const { ensureSchoolParentAccountStudentForeignKey } = require('../utils/schoolParentAccountsSchema');
const socketService = require('../services/socket.service');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const config = require('../../config/config');

/**
 * @desc    Submit a new school request
 * @route   POST /api/school/request
 * @access  Private
 */
const normalizeSchoolStatus = (status) => {
  if (status === null || status === undefined) return null;
  const normalized = String(status).trim().toLowerCase();

  if (normalized === 'approuve' || normalized === 'approuvé') return 'approuve';
  if (normalized === 'rejete' || normalized === 'rejeté') return 'rejete';
  if (normalized === 'en attente' || normalized === 'en_attente') return 'en_attente';
  if (normalized === 'bloque' || normalized === 'bloqué' || normalized === 'bloquee' || normalized === 'bloquée') return 'bloque';

  return normalized;
};

const submitSchoolRequest = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const {
    schoolName,
    schoolEmail,
    schoolPhone,
    schoolAddress,
    schoolType,
    description
  } = req.body;

  if (!schoolName || !schoolEmail) {
    return res.status(400).json({
      success: false,
      error: 'Veuillez remplir les informations obligatoires (Nom de l\'école, Email)'
    });
  }

  // Check if a request already exists for this promoter
  const existing = await query('SELECT id, status FROM public.school_requests WHERE user_id = $1', [userId]);
  if (existing.rows.length > 0) {
    const existingStatus = normalizeSchoolStatus(existing.rows[0].status);
    return res.status(400).json({
      success: false,
      error: `Une demande pour votre école est déjà ${existingStatus === 'en_attente' ? 'en cours d\'examen' : 'enregistrée'}.`
    });
  }

  const result = await query(
    `INSERT INTO public.school_requests (
      user_id, school_name, school_email, school_phone, school_address, school_type, description
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    RETURNING *`,
    [userId, schoolName, schoolEmail, schoolPhone, schoolAddress, schoolType, description]
  );

  const request = result.rows[0];

  // Notify admin in real-time if needed via web socket
  socketService.broadcast('admin:new_school_request', {
    id: request.id,
    school_name: request.school_name,
    user_id: userId
  });

  res.status(201).json({
    success: true,
    data: request,
    message: 'Votre demande de création d\'école a été soumise avec succès.'
  });
});

/**
 * @desc    Get current user's school request status
 * @route   GET /api/school/status
 * @access  Private
 */
const getSchoolStatus = asyncHandler(async (req, res) => {
  const userId = req.userId;

  const result = await query(
    'SELECT * FROM public.school_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
    [userId]
  );

  if (result.rows.length === 0) {
    return res.json({
      success: true,
      hasRequest: false,
      status: null
    });
  }

  const request = { ...result.rows[0] };
  request.status = normalizeSchoolStatus(request.status);

  res.json({
    success: true,
    hasRequest: true,
    data: request
  });
});

/**
 * @desc    Approve a school request
 * @route   PUT /api/school/approve/:requestId
 * @access  Private/Admin
 */
const approveSchoolRequest = asyncHandler(async (req, res) => {
  const { requestId } = req.params;

  const check = await query('SELECT id, user_id FROM public.school_requests WHERE id = $1', [requestId]);
  if (check.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'Demande introuvable.' });
  }

  await query(
    "UPDATE public.school_requests SET status = 'approuve', updated_at = NOW() WHERE id = $1",
    [requestId]
  );

  res.json({
    success: true,
    message: 'La demande d\'école a été approuvée avec succès.'
  });
});

/**
 * Helper to check if string is a valid UUID (plus robuste)
 */
const isValidUUID = (str) => {
  if (!str || typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (trimmed.length === 0) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
};

/**
 * Helper to check if string is a valid ID (UUID ou autre format)
 */
const isValidId = (str) => {
  if (!str || typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (trimmed.length === 0) return false;
  // Accepte UUID ou ID numérique
  return /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i.test(trimmed);
};

/**
 * Helper to fetch school by promoter user_id
 */
const getPromoterSchool = async (userId, schoolSession) => {
  if (schoolSession) {
    if (!isValidUUID(schoolSession.schoolId)) return null;
    const result = await query(
      'SELECT * FROM public.school_requests WHERE id = $1 AND LOWER(status) IN (\'approuve\', \'approuvé\')',
      [schoolSession.schoolId]
    );
    return result.rows[0] || null;
  }

  if (!isValidUUID(userId)) return null;

  let result = await query(
    "SELECT * FROM public.school_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
    [userId]
  );
  if (result.rows.length > 0) return result.rows[0];

  // Auto-create approved default school profile for promoter if missing
  try {
    const userProfile = await query("SELECT full_name, email, phone FROM public.profiles WHERE id = $1", [userId]);
    const userName = (userProfile.rows[0] && userProfile.rows[0].full_name) ? userProfile.rows[0].full_name : 'Promoteur';
    const userEmail = (userProfile.rows[0] && userProfile.rows[0].email) ? userProfile.rows[0].email : 'ecole@meetme.com';
    const userPhone = (userProfile.rows[0] && userProfile.rows[0].phone) ? userProfile.rows[0].phone : '';

    const newSchool = await query(`
      INSERT INTO public.school_requests (user_id, school_name, school_email, school_phone, school_type, status)
      VALUES ($1, $2, $3, $4, 'Complexe Scolaire', 'approuve')
      RETURNING *
    `, [userId, `École de ${userName}`, userEmail, userPhone]);

    return newSchool.rows[0];
  } catch (e) {
    logger.error('Error auto-creating school profile:', e.message);
    return null;
  }
};

/**
 * Auto-heal database columns for school module if table was created in an older schema version
 */
let columnsEnsured = false;
const ensureSchoolColumns = async () => {
  if (columnsEnsured) return;
  try {
    await query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'school_classes') THEN
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_classes' AND column_name = 'school_id') THEN
            ALTER TABLE public.school_classes ADD COLUMN school_id UUID;
          END IF;
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_classes_school_id_fkey'
              AND conrelid = 'public.school_classes'::regclass
              AND confrelid <> 'public.school_requests'::regclass
          ) THEN
            ALTER TABLE public.school_classes DROP CONSTRAINT school_classes_school_id_fkey;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_classes_school_id_fkey'
              AND conrelid = 'public.school_classes'::regclass
          ) THEN
            ALTER TABLE public.school_classes
              ADD CONSTRAINT school_classes_school_id_fkey
              FOREIGN KEY (school_id) REFERENCES public.school_requests(id) ON DELETE CASCADE NOT VALID;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_classes' AND column_name = 'staff_id') THEN
            ALTER TABLE public.school_classes ADD COLUMN staff_id UUID REFERENCES public.school_account_requests(id) ON DELETE SET NULL;
          END IF;
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_classes_staff_id_fkey'
              AND conrelid = 'public.school_classes'::regclass
              AND confrelid <> 'public.school_account_requests'::regclass
          ) THEN
            ALTER TABLE public.school_classes DROP CONSTRAINT school_classes_staff_id_fkey;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_classes_staff_id_fkey'
              AND conrelid = 'public.school_classes'::regclass
          ) THEN
            ALTER TABLE public.school_classes
              ADD CONSTRAINT school_classes_staff_id_fkey
              FOREIGN KEY (staff_id) REFERENCES public.school_account_requests(id) ON DELETE SET NULL NOT VALID;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_classes' AND column_name = 'is_active') THEN
            ALTER TABLE public.school_classes ADD COLUMN is_active BOOLEAN DEFAULT TRUE;
          END IF;
        END IF;

        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'school_students') THEN
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'school_id') THEN
            ALTER TABLE public.school_students ADD COLUMN school_id UUID;
          END IF;
          IF EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = 'school_students_school_id_fkey'
              AND conrelid = 'public.school_students'::regclass
              AND confrelid <> 'public.school_requests'::regclass
          ) THEN
            ALTER TABLE public.school_students DROP CONSTRAINT school_students_school_id_fkey;
          END IF;
          IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = 'school_students_school_id_fkey'
              AND conrelid = 'public.school_students'::regclass
          ) THEN
            ALTER TABLE public.school_students
              ADD CONSTRAINT school_students_school_id_fkey
              FOREIGN KEY (school_id) REFERENCES public.school_requests(id) ON DELETE CASCADE NOT VALID;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'full_name') THEN
            ALTER TABLE public.school_students ADD COLUMN full_name TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'first_name') THEN
            ALTER TABLE public.school_students ADD COLUMN first_name TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'last_name') THEN
            ALTER TABLE public.school_students ADD COLUMN last_name TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'gender') THEN
            ALTER TABLE public.school_students ADD COLUMN gender TEXT DEFAULT 'M';
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'birth_date') THEN
            ALTER TABLE public.school_students ADD COLUMN birth_date TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'access_code') THEN
            ALTER TABLE public.school_students ADD COLUMN access_code TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'class_id') THEN
            ALTER TABLE public.school_students ADD COLUMN class_id UUID REFERENCES public.school_classes(id) ON DELETE SET NULL;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'is_active') THEN
            ALTER TABLE public.school_students ADD COLUMN is_active BOOLEAN DEFAULT TRUE;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'updated_at') THEN
            ALTER TABLE public.school_students ADD COLUMN updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW();
          END IF;

          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_students' AND column_name = 'name') THEN
            UPDATE public.school_students SET full_name = name WHERE full_name IS NULL AND name IS NOT NULL;
          END IF;
        END IF;

        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'school_account_requests') THEN
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_account_requests' AND column_name = 'full_name') THEN
            ALTER TABLE public.school_account_requests ADD COLUMN full_name TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_account_requests' AND column_name = 'first_name') THEN
            ALTER TABLE public.school_account_requests ADD COLUMN first_name TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_account_requests' AND column_name = 'last_name') THEN
            ALTER TABLE public.school_account_requests ADD COLUMN last_name TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_account_requests' AND column_name = 'generated_code') THEN
            ALTER TABLE public.school_account_requests ADD COLUMN generated_code TEXT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_account_requests' AND column_name = 'status') THEN
            ALTER TABLE public.school_account_requests ADD COLUMN status TEXT DEFAULT 'en_attente';
          END IF;
        END IF;

        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'school_schedules') THEN
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_schedules' AND column_name = 'school_id') THEN
            ALTER TABLE public.school_schedules ADD COLUMN school_id UUID;
          END IF;
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_schedules_school_id_fkey'
              AND conrelid = 'public.school_schedules'::regclass
              AND confrelid <> 'public.school_requests'::regclass
          ) THEN
            ALTER TABLE public.school_schedules DROP CONSTRAINT school_schedules_school_id_fkey;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_schedules_school_id_fkey'
              AND conrelid = 'public.school_schedules'::regclass
          ) THEN
            ALTER TABLE public.school_schedules
              ADD CONSTRAINT school_schedules_school_id_fkey
              FOREIGN KEY (school_id) REFERENCES public.school_requests(id) ON DELETE CASCADE NOT VALID;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_schedules' AND column_name = 'class_id') THEN
            ALTER TABLE public.school_schedules ADD COLUMN class_id UUID;
          END IF;
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_schedules_class_id_fkey'
              AND conrelid = 'public.school_schedules'::regclass
              AND confrelid <> 'public.school_classes'::regclass
          ) THEN
            ALTER TABLE public.school_schedules DROP CONSTRAINT school_schedules_class_id_fkey;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_schedules_class_id_fkey'
              AND conrelid = 'public.school_schedules'::regclass
          ) THEN
            ALTER TABLE public.school_schedules
              ADD CONSTRAINT school_schedules_class_id_fkey
              FOREIGN KEY (class_id) REFERENCES public.school_classes(id) ON DELETE CASCADE NOT VALID;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_schedules' AND column_name = 'teacher_name') THEN
            ALTER TABLE public.school_schedules ADD COLUMN teacher_name TEXT;
          END IF;
          IF EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'school_schedules'
              AND column_name = 'teacher_name'
              AND data_type = 'uuid'
          ) THEN
            ALTER TABLE public.school_schedules
              ALTER COLUMN teacher_name TYPE TEXT USING teacher_name::TEXT;
          END IF;
        END IF;

        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'school_fees') THEN
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_fees' AND column_name = 'school_id') THEN
            ALTER TABLE public.school_fees ADD COLUMN school_id UUID;
          END IF;
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_fees_school_id_fkey'
              AND conrelid = 'public.school_fees'::regclass
              AND confrelid <> 'public.school_requests'::regclass
          ) THEN
            ALTER TABLE public.school_fees DROP CONSTRAINT school_fees_school_id_fkey;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_fees_school_id_fkey'
              AND conrelid = 'public.school_fees'::regclass
          ) THEN
            ALTER TABLE public.school_fees
              ADD CONSTRAINT school_fees_school_id_fkey
              FOREIGN KEY (school_id) REFERENCES public.school_requests(id) ON DELETE CASCADE NOT VALID;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_fees' AND column_name = 'student_id') THEN
            ALTER TABLE public.school_fees ADD COLUMN student_id UUID;
          END IF;
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_fees_student_id_fkey'
              AND conrelid = 'public.school_fees'::regclass
              AND confrelid <> 'public.school_students'::regclass
          ) THEN
            ALTER TABLE public.school_fees DROP CONSTRAINT school_fees_student_id_fkey;
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'school_fees_student_id_fkey'
              AND conrelid = 'public.school_fees'::regclass
          ) THEN
            ALTER TABLE public.school_fees
              ADD CONSTRAINT school_fees_student_id_fkey
              FOREIGN KEY (student_id) REFERENCES public.school_students(id) ON DELETE CASCADE NOT VALID;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_fees' AND column_name = 'amount_due') THEN
            ALTER TABLE public.school_fees ADD COLUMN amount_due NUMERIC DEFAULT 0;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_fees' AND column_name = 'amount_paid') THEN
            ALTER TABLE public.school_fees ADD COLUMN amount_paid NUMERIC DEFAULT 0;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_fees' AND column_name = 'status') THEN
            ALTER TABLE public.school_fees ADD COLUMN status TEXT DEFAULT 'non_paye';
          END IF;
          IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'school_fees' AND column_name = 'due_date') THEN
            ALTER TABLE public.school_fees ADD COLUMN due_date TEXT;
          END IF;
        END IF;
      END $$;
    `);
    columnsEnsured = true;
  } catch (err) {
    logger.error('Error auto-healing school database columns:', err.message);
  }
};

let parentAccountsEnsured = false;
const ensureSchoolParentAccounts = async () => {
  if (parentAccountsEnsured) return;
  await ensureSchoolColumns();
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
  await ensureSchoolParentAccountStudentForeignKey();
  await query(`
    UPDATE public.school_parent_accounts
    SET phone_normalized = regexp_replace(phone, '[^0-9]', '', 'g')
    WHERE phone_normalized IS NULL AND phone IS NOT NULL
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_parent_accounts_school_student
    ON public.school_parent_accounts (school_id, student_id)
  `);
  await ensureSchoolParentLinks();
  parentAccountsEnsured = true;
};

const normalizeParentPhone = (value) => {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\D/g, '');
  return normalized.length >= 7 && normalized.length <= 15 ? normalized : null;
};

const linkParentToStudent = async (client, { schoolId, studentId, fullName, phone, email }) => {
  const normalizedPhone = normalizeParentPhone(phone);
  if (!normalizedPhone) {
    const error = new Error('Un numéro de téléphone valide est requis pour créer ou retrouver le compte Parent.');
    error.statusCode = 400;
    throw error;
  }

  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${schoolId}:${normalizedPhone}`]);
  const existing = await client.query(
    `SELECT id, full_name, phone, email, generated_code, is_active
     FROM public.school_parent_accounts
     WHERE school_id = $1 AND phone_normalized = $2
     ORDER BY created_at ASC
     LIMIT 1
     FOR UPDATE`,
    [schoolId, normalizedPhone]
  );
  let parent = existing.rows[0];
  const created = !parent;
  if (parent && !parent.is_active) {
    const error = new Error('Un compte Parent désactivé existe déjà pour ce téléphone. Réactivez-le dans Comptes Parents avant de rattacher un enfant.');
    error.statusCode = 409;
    throw error;
  }

  if (parent) {
    const updated = await client.query(
      `UPDATE public.school_parent_accounts
       SET full_name = $2, phone = $3, email = COALESCE($4, email), updated_at = NOW()
       WHERE id = $1
       RETURNING id, full_name, phone, email, generated_code, is_active`,
      [parent.id, fullName, phone.trim(), email || null]
    );
    parent = updated.rows[0];
  } else {
    const generatedCode = `PAR-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
    const inserted = await client.query(
      `INSERT INTO public.school_parent_accounts
         (school_id, student_id, full_name, phone, phone_normalized, email, generated_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, full_name, phone, email, generated_code, is_active`,
      [schoolId, studentId, fullName, phone.trim(), normalizedPhone, email || null, generatedCode]
    );
    parent = inserted.rows[0];
  }

  await client.query(
    `INSERT INTO public.school_parent_students (school_id, parent_id, student_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (parent_id, student_id) DO NOTHING`,
    [schoolId, parent.id, studentId]
  );
  return { ...parent, created };
};

/**
 * @desc    Get metrics / dashboard details for an approved school
 * @route   GET /api/school/dashboard
 * @access  Private
 */
const getSchoolDashboardData = asyncHandler(async (req, res) => {
  const userId = req.userId;

  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) {
    return res.status(403).json({
      success: false,
      error: 'Accès refusé. Votre école n\'est pas encore enregistrée.'
    });
  }

  // Requêtes réelles pour mettre à jour les métriques à la volée
  const studentsCount = await query('SELECT COUNT(*) FROM public.school_students WHERE school_id = $1', [school.id]);
  const classesCount = await query('SELECT COUNT(*) FROM public.school_classes WHERE school_id = $1', [school.id]);
  const activeTeachersCount = await query(
    `SELECT COUNT(*)::int AS count
     FROM public.school_account_requests
     WHERE school_id = $1
       AND LOWER(status) IN ('approuve', 'approuvé')
       AND COALESCE(is_active, TRUE) = TRUE
       AND LOWER(role) IN ('enseignant', 'professeur')`,
    [school.id]
  );
  const revenueSum = await query("SELECT SUM(amount_paid) FROM public.school_fees WHERE school_id = $1", [school.id]);
  const attendanceTrend = await query(
    `WITH days AS (
       SELECT generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, INTERVAL '1 day')::date AS day
     )
     SELECT TO_CHAR(days.day, 'YYYY-MM-DD') AS day,
            COUNT(a.date)::int AS total,
            COUNT(a.date) FILTER (WHERE LOWER(a.status) = 'absent')::int AS absent
     FROM days
     LEFT JOIN public.school_attendance a
       ON a.school_id = $1 AND a.date::date = days.day
     GROUP BY days.day
     ORDER BY days.day`,
    [school.id]
  );

  res.json({
    success: true,
    school: school,
    stats: {
      totalStudents: parseInt(studentsCount.rows[0].count) || 0,
      totalTeachers: Number(activeTeachersCount.rows[0].count) || 0,
      totalClasses: parseInt(classesCount.rows[0].count) || 0,
      monthlyRevenue: (revenueSum.rows[0].sum || 0) + ' $',
      attendanceTrend: attendanceTrend.rows
    }
  });
});

/**
 * @desc    Get school settings for the current promoter
 * @route   GET /api/school/settings
 * @access  Private
 */
const getSchoolSettings = asyncHandler(async (req, res) => {
  const school = await getPromoterSchool(req.userId, req.schoolSession);
  if (!school) {
    return res.status(403).json({ success: false, error: 'École introuvable.' });
  }

  res.json({ success: true, data: school });
});

/**
 * @desc    Update school settings for the current promoter
 * @route   PUT /api/school/settings
 * @access  Private
 */
const updateSchoolSettings = asyncHandler(async (req, res) => {
  const school = await getPromoterSchool(req.userId, req.schoolSession);
  if (!school) {
    return res.status(403).json({ success: false, error: 'École introuvable.' });
  }

  const {
    schoolName,
    schoolEmail,
    schoolPhone,
    schoolAddress,
    schoolType,
    description
  } = req.body;

  if (!schoolName?.trim() || !schoolEmail?.trim() || !schoolType?.trim()) {
    return res.status(400).json({
      success: false,
      error: 'Le nom, l’e-mail et le type de l’école sont requis.'
    });
  }

  const result = await query(
    `UPDATE public.school_requests
     SET school_name = $1,
         school_email = $2,
         school_phone = $3,
         school_address = $4,
         school_type = $5,
         description = $6,
         updated_at = NOW()
     WHERE id = $7 AND user_id = $8
     RETURNING *`,
    [
      schoolName.trim(),
      schoolEmail.trim(),
      schoolPhone?.trim() || null,
      schoolAddress?.trim() || null,
      schoolType.trim(),
      description?.trim() || null,
      school.id,
      req.userId
    ]
  );

  res.json({ success: true, data: result.rows[0], message: 'Paramètres de l’école mis à jour.' });
});

/**
 * @desc    Get all students of a school (with class info)
 */
const getStudents = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  await ensureSchoolColumns();

  try {
    if (req.schoolSession && ['enseignant', 'professeur'].includes(req.schoolSession.role)) {
      const result = await query(`
        SELECT s.id, s.full_name, s.class_id, s.is_active, c.name as class_name
        FROM public.school_students s
        LEFT JOIN public.school_classes c ON s.class_id = c.id
        WHERE s.school_id = $1 AND s.is_active = TRUE
          AND c.staff_id = $2
        ORDER BY s.full_name ASC
      `, [school.id, req.schoolSession.principalId]);
      return res.json({ success: true, data: result.rows });
    }

    if (req.schoolSession && req.schoolSession.role === 'prefet') {
      const result = await query(`
        SELECT s.id, s.full_name, s.class_id, s.is_active, c.name as class_name
        FROM public.school_students s
        LEFT JOIN public.school_classes c ON s.class_id = c.id
        WHERE s.school_id = $1 AND s.is_active = TRUE
        ORDER BY s.full_name ASC
      `, [school.id]);
      return res.json({ success: true, data: result.rows });
    }

    const result = await query(`
      SELECT s.*,
             COALESCE(s.full_name, CONCAT(s.first_name, ' ', s.last_name), s.first_name, 'Élève') as full_name,
             c.name as class_name
      FROM public.school_students s
      LEFT JOIN public.school_classes c ON s.class_id = c.id
      WHERE s.school_id = $1 ORDER BY COALESCE(s.full_name, s.first_name) ASC
    `, [school.id]);

    res.json({ success: true, data: result.rows });
  } catch (e) {
    const result = await query(`
      SELECT s.*,
             COALESCE(s.full_name, CONCAT(s.first_name, ' ', s.last_name), s.first_name, 'Élève') as full_name
      FROM public.school_students s
      WHERE s.school_id = $1 ORDER BY s.id ASC
    `, [school.id]);
    res.json({ success: true, data: result.rows });
  }
});

/**
 * @desc    Enroll or Update student
 */
const addStudent = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  await ensureSchoolColumns();

  const {
    id, fullName, firstName, lastName, gender, birthDate, classId, isActive,
    parentFullName, parentPhone, parentEmail
  } = req.body;

  const rawName = (fullName || (firstName ? `${firstName} ${lastName || ''}`.trim() : '')).trim();
  if (!rawName) {
    return res.status(400).json({ success: false, error: 'Le nom de l\'élève est requis.' });
  }

  const nameParts = rawName.split(' ');
  const computedFirstName = firstName || nameParts[0] || '';
  const computedLastName = lastName || nameParts.slice(1).join(' ') || '';

  let cleanClassId = isValidUUID(classId) ? classId.trim() : null;
  if (cleanClassId) {
    const classCheck = await query('SELECT id FROM public.school_classes WHERE id = $1 AND school_id = $2', [cleanClassId, school.id]);
    if (classCheck.rows.length === 0) {
      cleanClassId = null;
    }
  }

  const cleanGender = gender || 'M';
  const cleanBirthDate = (birthDate && birthDate.toString().trim() !== '') ? birthDate : null;
  const cleanParentName = typeof parentFullName === 'string' ? parentFullName.trim() : '';
  const cleanParentPhone = typeof parentPhone === 'string' ? parentPhone.trim() : '';
  const cleanParentEmail = typeof parentEmail === 'string' ? parentEmail.trim().toLowerCase() : '';

  if ((!id || !isValidUUID(id)) && (!cleanParentName || !normalizeParentPhone(cleanParentPhone))) {
    return res.status(400).json({ success: false, error: 'Le nom complet et un téléphone valide du parent sont requis.' });
  }
  if (cleanParentEmail && (cleanParentEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanParentEmail))) {
    return res.status(400).json({ success: false, error: 'L’adresse e-mail du parent est invalide.' });
  }

  try {
    await ensureSchoolColumns(); // S'assurer que les colonnes existent

    if (id && isValidUUID(id)) {
      const result = await query(`
        UPDATE public.school_students
        SET full_name = $1, first_name = $2, last_name = $3, gender = $4, birth_date = $5, class_id = $6, is_active = $7, updated_at = NOW()
        WHERE id = $8 AND school_id = $9 RETURNING *
      `, [rawName, computedFirstName, computedLastName, cleanGender, cleanBirthDate, cleanClassId, isActive !== undefined ? isActive : true, id, school.id]);

      if (result.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Élève introuvable.' });
      }
      return res.json({ success: true, data: result.rows[0] });
    }

    await ensureSchoolParentAccounts();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let accessCode = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = `STU-${crypto.randomBytes(12).toString('hex').toUpperCase()}`;
        const existingCode = await client.query(
          'SELECT 1 FROM public.school_students WHERE access_code = $1 LIMIT 1',
          [candidate]
        );
        if (existingCode.rows.length === 0) {
          accessCode = candidate;
          break;
        }
      }
      if (!accessCode) throw new Error('Impossible de générer un code Élève unique.');

      const studentResult = await client.query(`
        INSERT INTO public.school_students (school_id, class_id, full_name, first_name, last_name, gender, birth_date, access_code, is_active)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *
      `, [school.id, cleanClassId, rawName, computedFirstName, computedLastName, cleanGender, cleanBirthDate, accessCode, true]);
      const parent = await linkParentToStudent(client, {
        schoolId: school.id,
        studentId: studentResult.rows[0].id,
        fullName: cleanParentName,
        phone: cleanParentPhone,
        email: cleanParentEmail
      });
      await client.query('COMMIT');
      return res.status(201).json({
        success: true,
        data: studentResult.rows[0],
        parent: {
          id: parent.id,
          full_name: parent.full_name,
          generated_code: parent.generated_code,
          created: parent.created
        }
      });
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) {
        logger.error('Unable to roll back student enrollment:', rollbackError.message);
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (err) {
    logger.error('Error adding/updating student:', err.message);
    res.status(err.statusCode || 400).json({
      success: false,
      error: err.message || 'Erreur lors de l\'enregistrement de l\'élève.'
    });
  }
});

/**
 * @desc    Return data scoped to a staff or student school-code session
 * @route   GET /api/school/portal/dashboard
 * @access  School session
 */
const getSchoolPortalDashboard = asyncHandler(async (req, res) => {
  const session = req.schoolSession;

  if (session.principalType === 'student' || session.principalType === 'parent') {
    let studentId = session.principalId;
    let parentAccount = null;
    let linkedChildren = [];
    if (session.principalType === 'parent') {
      await ensureSchoolParentAccounts();
      const parentResult = await query(
        `SELECT id, full_name, phone, email, student_id
         FROM public.school_parent_accounts
         WHERE id = $1 AND school_id = $2 AND is_active = TRUE`,
        [session.principalId, session.schoolId]
      );
      if (parentResult.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Compte Parent introuvable.' });
      }
      parentAccount = parentResult.rows[0];
      const childrenResult = await query(
        `SELECT s.id, s.full_name, s.class_id, c.name AS class_name
         FROM public.school_parent_students ps
         JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
         LEFT JOIN public.school_classes c ON c.id = s.class_id
         WHERE ps.parent_id = $1 AND ps.school_id = $2 AND COALESCE(s.is_active, TRUE) = TRUE
         ORDER BY s.full_name`,
        [session.principalId, session.schoolId]
      );
      linkedChildren = childrenResult.rows;
      if (!linkedChildren.length) {
        return res.status(403).json({ success: false, error: 'Aucun enfant actif n’est rattaché à ce compte Parent.' });
      }
      if (req.query.studentId !== undefined && !isValidUUID(req.query.studentId)) {
        return res.status(400).json({ success: false, error: 'Identifiant d’élève invalide.' });
      }
      if (req.query.studentId && !linkedChildren.some((child) => child.id === req.query.studentId)) {
        return res.status(403).json({ success: false, error: 'Cet élève n’est pas rattaché à votre compte Parent.' });
      }
      studentId = req.query.studentId || (
        linkedChildren.some((child) => child.id === parentAccount.student_id)
          ? parentAccount.student_id
          : linkedChildren[0].id
      );
    }

    const studentResult = await query(
      `SELECT s.id, s.full_name, s.class_id, c.name AS class_name, sr.school_name
       FROM public.school_students s
       JOIN public.school_requests sr ON sr.id = s.school_id
       LEFT JOIN public.school_classes c ON c.id = s.class_id
       WHERE s.id = $1 AND s.school_id = $2`,
      [studentId, session.schoolId]
    );
    if (studentResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Élève introuvable.' });
    }

    const student = studentResult.rows[0];
    const [schedules, grades, attendance, fees, resources] = await Promise.all([
      query(`SELECT day_of_week, start_time, end_time, subject, teacher_name
             FROM public.school_schedules WHERE school_id = $1 AND class_id = $2
             ORDER BY day_of_week, start_time`, [session.schoolId, student.class_id]),
      query(`SELECT g.score, g.comment, e.title, e.type, e.max_score, e.evaluation_date, sub.name AS subject_name
             FROM public.school_grades g
             JOIN public.school_evaluations e ON e.id = g.evaluation_id
             LEFT JOIN public.school_subjects sub ON sub.id = e.subject_id
             WHERE g.student_id = $1 AND e.school_id = $2 AND e.is_published = TRUE
               AND COALESCE(g.is_approved, TRUE) = TRUE
             ORDER BY e.evaluation_date DESC`, [student.id, session.schoolId]),
      query(`SELECT date, status, reason FROM public.school_attendance
             WHERE student_id = $1 AND school_id = $2 ORDER BY date DESC LIMIT 20`, [student.id, session.schoolId]),
      query(`SELECT amount_due, amount_paid, status, due_date FROM public.school_fees
             WHERE student_id = $1 AND school_id = $2 ORDER BY created_at DESC`, [student.id, session.schoolId]),
      query(`SELECT title, description, file_url, file_type, created_at FROM public.school_resources
             WHERE school_id = $1 AND (is_public = TRUE OR class_id = $2)
             ORDER BY created_at DESC LIMIT 20`, [session.schoolId, student.class_id])
    ]);

    return res.json({
      success: true,
      data: {
        type: session.principalType, parent: parentAccount, student, child: parentAccount ? student : undefined,
        children: parentAccount ? linkedChildren : undefined,
        schedules: schedules.rows, grades: grades.rows,
        attendance: attendance.rows, fees: fees.rows, resources: resources.rows
      }
    });
  }

  await ensureSchoolColumns();

  const staffResult = await query(
    `SELECT sar.id, sar.full_name, sar.role, sr.school_name
     FROM public.school_account_requests sar
     JOIN public.school_requests sr ON sr.id = sar.school_id
     WHERE sar.id = $1 AND sar.school_id = $2 AND LOWER(sar.status) IN ('approuve', 'approuvé')`,
    [session.principalId, session.schoolId]
  );
  if (staffResult.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'Personnel introuvable.' });
  }

  const [classes, schedules, studentsCount, attendanceStats, attendanceTrend, moduleAssignment] = await Promise.all([
    query(`SELECT id, name, level FROM public.school_classes
           WHERE school_id = $1 AND (staff_id = $2 OR $3 IN ('directeur', 'prefet')) ORDER BY name`,
    [session.schoolId, session.principalId, session.role]),
    query(`SELECT sch.day_of_week, sch.start_time, sch.end_time, sch.subject, sch.teacher_name
           FROM public.school_schedules sch
           WHERE sch.school_id = $1
             AND ($2 IN ('directeur', 'prefet') OR sch.class_id IN (
               SELECT id FROM public.school_classes WHERE school_id = $1 AND staff_id = $3
             ))
           ORDER BY sch.day_of_week, sch.start_time LIMIT 30`,
    [session.schoolId, session.role, session.principalId]),
    query(`SELECT COUNT(*)::int AS count FROM public.school_students s
           WHERE s.school_id = $1 AND s.is_active = TRUE
             AND ($2 IN ('directeur', 'prefet') OR s.class_id IN (
               SELECT id FROM public.school_classes WHERE school_id = $1 AND staff_id = $3
             ))`,
    [session.schoolId, session.role, session.principalId]),
    query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE a.status = 'absent')::int AS absent
           FROM public.school_attendance a
           WHERE a.school_id = $1 AND a.date >= CURRENT_DATE - INTERVAL '30 days'
             AND ($2 IN ('directeur', 'prefet') OR a.class_id IN (
               SELECT id FROM public.school_classes WHERE school_id = $1 AND staff_id = $3
             ))`,
    [session.schoolId, session.role, session.principalId]),
    query(`WITH days AS (
             SELECT generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, INTERVAL '1 day')::date AS day
           )
           SELECT TO_CHAR(days.day, 'YYYY-MM-DD') AS day,
                  COUNT(a.date)::int AS total,
                  COUNT(a.date) FILTER (WHERE LOWER(a.status) = 'absent')::int AS absent
           FROM days
           LEFT JOIN public.school_attendance a
             ON a.school_id = $1 AND a.date::date = days.day
             AND ($2 IN ('directeur', 'prefet') OR a.class_id IN (
               SELECT id FROM public.school_classes WHERE school_id = $1 AND staff_id = $3
             ))
           GROUP BY days.day
           ORDER BY days.day`,
    [session.schoolId, session.role, session.principalId]),
    query(
      'SELECT modules FROM public.school_staff_module_assignments WHERE school_id = $1 AND staff_id = $2',
      [session.schoolId, session.principalId]
    )
  ]);

  res.json({
    success: true,
    data: {
      type: 'staff', staff: staffResult.rows[0], classes: classes.rows, schedules: schedules.rows,
      moduleAssignment: {
        customized: moduleAssignment.rows.length > 0,
        modules: moduleAssignment.rows[0]?.modules || null
      },
      stats: {
        totalStudents: studentsCount.rows[0].count || 0,
        attendanceRecords: attendanceStats.rows[0].total || 0,
        absences: attendanceStats.rows[0].absent || 0,
        attendanceTrend: attendanceTrend.rows
      }
    }
  });
});

/**
 * @desc    Universal school login by unique code
 */
const loginByCode = asyncHandler(async (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ success: false, error: 'Code requis' });
  await ensureSchoolParentAccounts();

  // 1. Check if it's a staff member
  const staffCheck = await query(`
    SELECT sar.*, sr.school_name, sr.status as school_status
    FROM public.school_account_requests sar
    JOIN public.school_requests sr ON sar.school_id = sr.id
    WHERE sar.generated_code = $1 AND sar.status = 'approuve'
      AND COALESCE(sar.is_active, TRUE) = TRUE
  `, [code]);

  if (staffCheck.rows.length > 0) {
    const staff = staffCheck.rows[0];
    const schoolStatus = normalizeSchoolStatus(staff.school_status);
    if (schoolStatus !== 'approuve') {
      return res.status(403).json({ success: false, error: 'L\'école est actuellement suspendue.' });
    }

    const schoolSessionToken = jwt.sign({
      schoolSession: true,
      principalType: 'staff',
      principalId: staff.id,
      schoolId: staff.school_id,
      role: staff.role
    }, config.jwt.secret, { expiresIn: '8h' });

    return res.json({
      success: true,
      type: 'staff',
      role: staff.role,
      schoolSessionToken,
      user: {
        id: staff.id,
        fullName: staff.full_name,
        schoolName: staff.school_name,
        schoolId: staff.school_id
      }
    });
  }

  const parentCheck = await query(`
    SELECT pa.id, pa.full_name, pa.student_id, sr.id AS school_id,
           sr.school_name, sr.status AS school_status, s.full_name AS student_name
    FROM public.school_parent_accounts pa
    JOIN public.school_requests sr ON sr.id = pa.school_id
    JOIN LATERAL (
      SELECT child.full_name, child.id
      FROM public.school_parent_students ps
      JOIN public.school_students child ON child.id = ps.student_id AND child.school_id = ps.school_id
      WHERE ps.parent_id = pa.id AND ps.school_id = pa.school_id
        AND COALESCE(child.is_active, TRUE) = TRUE
      ORDER BY CASE WHEN child.id = pa.student_id THEN 0 ELSE 1 END, child.full_name
      LIMIT 1
    ) s ON TRUE
    WHERE UPPER(pa.generated_code) = UPPER($1)
      AND pa.is_active = TRUE
  `, [code.trim()]);

  if (parentCheck.rows.length > 0) {
    const parent = parentCheck.rows[0];
    if (normalizeSchoolStatus(parent.school_status) !== 'approuve') {
      return res.status(403).json({ success: false, error: 'L’école est actuellement suspendue.' });
    }

    const schoolSessionToken = jwt.sign({
      schoolSession: true,
      principalType: 'parent',
      principalId: parent.id,
      schoolId: parent.school_id,
      role: 'parent'
    }, config.jwt.secret, { expiresIn: '8h' });

    return res.json({
      success: true,
      type: 'parent',
      role: 'parent',
      schoolSessionToken,
      user: {
        id: parent.id,
        fullName: parent.full_name,
        studentName: parent.student_name,
        schoolName: parent.school_name,
        schoolId: parent.school_id
      }
    });
  }

  // 2. Check if it's a student
  const studentCheck = await query(`
    SELECT s.*, sr.school_name, sr.status as school_status, c.name as class_name
    FROM public.school_students s
    JOIN public.school_requests sr ON s.school_id = sr.id
    LEFT JOIN public.school_classes c ON s.class_id = c.id
    WHERE s.access_code = $1
  `, [code]);

  if (studentCheck.rows.length > 0) {
    const student = studentCheck.rows[0];
    const schoolStatus = normalizeSchoolStatus(student.school_status);
    if (schoolStatus !== 'approuve') {
      return res.status(403).json({ success: false, error: 'L\'école est actuellement suspendue.' });
    }

    const schoolSessionToken = jwt.sign({
      schoolSession: true,
      principalType: 'student',
      principalId: student.id,
      schoolId: student.school_id,
      role: 'eleve'
    }, config.jwt.secret, { expiresIn: '8h' });

    return res.json({
      success: true,
      type: 'student',
      role: 'eleve',
      schoolSessionToken,
      user: {
        id: student.id,
        fullName: student.full_name,
        schoolName: student.school_name,
        className: student.class_name,
        schoolId: student.school_id
      }
    });

    /**
     * @desc    Return data scoped to a staff or student school-code session
     * @route   GET /api/school/portal/dashboard
     * @access  School session
     */
    const getSchoolPortalDashboard = asyncHandler(async (req, res) => {
      const session = req.schoolSession;

      if (session.principalType === 'student') {
        const studentResult = await query(
          `SELECT s.id, s.full_name, s.class_id, c.name AS class_name, sr.school_name
           FROM public.school_students s
           JOIN public.school_requests sr ON sr.id = s.school_id
           LEFT JOIN public.school_classes c ON c.id = s.class_id
           WHERE s.id = $1 AND s.school_id = $2`,
          [session.principalId, session.schoolId]
        );
        if (studentResult.rows.length === 0) {
          return res.status(404).json({ success: false, error: 'Élève introuvable.' });
        }

        const student = studentResult.rows[0];
        const [schedules, grades, attendance, fees, resources] = await Promise.all([
          query(
            `SELECT day_of_week, start_time, end_time, subject, teacher_name
             FROM public.school_schedules WHERE school_id = $1 AND class_id = $2
             ORDER BY day_of_week, start_time`,
            [session.schoolId, student.class_id]
          ),
          query(
            `SELECT g.score, g.comment, e.title, e.type, e.max_score, e.evaluation_date, sub.name AS subject_name
             FROM public.school_grades g
             JOIN public.school_evaluations e ON e.id = g.evaluation_id
             LEFT JOIN public.school_subjects sub ON sub.id = e.subject_id
             WHERE g.student_id = $1 AND e.school_id = $2 AND e.is_published = TRUE
             ORDER BY e.evaluation_date DESC`,
            [student.id, session.schoolId]
          ),
          query(
            `SELECT date, status, reason FROM public.school_attendance
             WHERE student_id = $1 AND school_id = $2 ORDER BY date DESC LIMIT 20`,
            [student.id, session.schoolId]
          ),
          query(
            `SELECT amount_due, amount_paid, status, due_date FROM public.school_fees
             WHERE student_id = $1 AND school_id = $2 ORDER BY created_at DESC`,
            [student.id, session.schoolId]
          ),
          query(
            `SELECT title, description, file_url, file_type, created_at FROM public.school_resources
             WHERE school_id = $1 AND (is_public = TRUE OR class_id = $2)
             ORDER BY created_at DESC LIMIT 20`,
            [session.schoolId, student.class_id]
          )
        ]);

        return res.json({
          success: true,
          data: {
            type: 'student',
            student,
            schedules: schedules.rows,
            grades: grades.rows,
            attendance: attendance.rows,
            fees: fees.rows,
            resources: resources.rows
          }
        });
      }

      const staffResult = await query(
        `SELECT sar.id, sar.full_name, sar.role, sr.school_name
         FROM public.school_account_requests sar
         JOIN public.school_requests sr ON sr.id = sar.school_id
         WHERE sar.id = $1 AND sar.school_id = $2 AND sar.status = 'approuve'`,
        [session.principalId, session.schoolId]
      );
      if (staffResult.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Personnel introuvable.' });
      }

      const [classes, schedules, studentsCount, attendanceStats] = await Promise.all([
        query('SELECT id, name, level FROM public.school_classes WHERE school_id = $1 AND (staff_id = $2 OR $3 IN (\'directeur\', \'prefet\')) ORDER BY name', [session.schoolId, session.principalId, session.role]),
        query('SELECT day_of_week, start_time, end_time, subject, teacher_name FROM public.school_schedules WHERE school_id = $1 ORDER BY day_of_week, start_time LIMIT 30', [session.schoolId]),
        query('SELECT COUNT(*)::int AS count FROM public.school_students WHERE school_id = $1 AND is_active = TRUE', [session.schoolId]),
        query(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'absent')::int AS absent
               FROM public.school_attendance WHERE school_id = $1 AND date >= CURRENT_DATE - INTERVAL '30 days'`, [session.schoolId])
      ]);

      res.json({
        success: true,
        data: {
          type: 'staff',
          staff: staffResult.rows[0],
          classes: classes.rows,
          schedules: schedules.rows,
          stats: {
            totalStudents: studentsCount.rows[0].count || 0,
            attendanceRecords: attendanceStats.rows[0].total || 0,
            absences: attendanceStats.rows[0].absent || 0
          }
        }
      });
    });
  }

  res.status(404).json({ success: false, error: 'Code invalide ou compte non encore approuvé.' });
});

/**
 * @desc    Get all classes of a school (with staff info)
 */
const getClasses = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  await ensureSchoolColumns();

  try {
    if (req.schoolSession && ['enseignant', 'professeur'].includes(req.schoolSession.role)) {
      const result = await query(`
        SELECT c.*, sar.full_name as staff_name, sar.role as staff_role,
               (SELECT COUNT(*) FROM public.school_students s WHERE s.class_id = c.id) as student_count
        FROM public.school_classes c
        LEFT JOIN public.school_account_requests sar ON c.staff_id = sar.id
        WHERE c.school_id = $1 AND c.staff_id = $2
        ORDER BY c.name ASC
      `, [school.id, req.schoolSession.principalId]);
      return res.json({ success: true, data: result.rows });
    }

    const result = await query(`
      SELECT c.*, sar.full_name as staff_name, sar.role as staff_role,
             (SELECT COUNT(*) FROM public.school_students s WHERE s.class_id = c.id) as student_count
      FROM public.school_classes c
      LEFT JOIN public.school_account_requests sar ON c.staff_id = sar.id
      WHERE c.school_id = $1 ORDER BY c.name ASC
    `, [school.id]);

    res.json({ success: true, data: result.rows });
  } catch (e) {
    const result = await query(`
      SELECT c.*,
             (SELECT COUNT(*) FROM public.school_students s WHERE s.class_id = c.id) as student_count
      FROM public.school_classes c
      WHERE c.school_id = $1 ORDER BY c.name ASC
    `, [school.id]);
    res.json({ success: true, data: result.rows });
  }
});

/**
 * @desc    Add or Update a class
 */
const addClass = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  await ensureSchoolColumns();

  const { id, name, level, staffId, isActive } = req.body;

  if (!name || name.trim() === '' || !level || level.trim() === '') {
    return res.status(400).json({ success: false, error: 'Le nom et le niveau de la classe sont requis.' });
  }

  let cleanStaffId = (staffId && staffId.toString().trim() !== '') ? staffId : null;
  if (cleanStaffId) {
    const staffCheck = await query('SELECT id FROM public.school_account_requests WHERE id = $1 AND school_id = $2', [cleanStaffId, school.id]);
    if (staffCheck.rows.length === 0) {
      cleanStaffId = null; // Reset to null if staffId does not exist in school_account_requests
    }
  }

  try {
    if (id) {
      const result = await query(`
        UPDATE public.school_classes
        SET name = $1, level = $2, staff_id = $3, is_active = $4
        WHERE id = $5 AND school_id = $6 RETURNING *
      `, [name.trim(), level.trim(), cleanStaffId, isActive !== undefined ? isActive : true, id, school.id]);

      if (result.rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Classe introuvable.' });
      }
      return res.json({ success: true, data: result.rows[0] });
    }

    const result = await query(`
      INSERT INTO public.school_classes (school_id, name, level, staff_id)
      VALUES ($1, $2, $3, $4) RETURNING *
    `, [school.id, name.trim(), level.trim(), cleanStaffId]);

    res.status(201).json({ success: true, data: result.rows[0] });
  } catch (e) {
    if (e.code === '23503') {
      // Foreign key violation error handling fallback
      if (id) {
        const result = await query(`
          UPDATE public.school_classes
          SET name = $1, level = $2, is_active = $3
          WHERE id = $4 AND school_id = $5 RETURNING *
        `, [name.trim(), level.trim(), isActive !== undefined ? isActive : true, id, school.id]);
        return res.json({ success: true, data: result.rows[0] });
      }

      const result = await query(`
        INSERT INTO public.school_classes (school_id, name, level)
        VALUES ($1, $2, $3) RETURNING *
      `, [school.id, name.trim(), level.trim()]);

      return res.status(201).json({ success: true, data: result.rows[0] });
    }

    if (id) {
      const result = await query(`
        UPDATE public.school_classes
        SET name = $1, level = $2, is_active = $3
        WHERE id = $4 AND school_id = $5 RETURNING *
      `, [name.trim(), level.trim(), isActive !== undefined ? isActive : true, id, school.id]);
      return res.json({ success: true, data: result.rows[0] });
    }

    const result = await query(`
      INSERT INTO public.school_classes (school_id, name, level)
      VALUES ($1, $2, $3) RETURNING *
    `, [school.id, name.trim(), level.trim()]);

    res.status(201).json({ success: true, data: result.rows[0] });
  }
});

/**
 * @desc    Delete a class
 */
const deleteClass = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  const { id } = req.params;
  await query('DELETE FROM public.school_classes WHERE id = $1 AND school_id = $2', [id, school.id]);
  res.json({ success: true, message: 'Classe supprimée' });
});

/**
 * @desc    Delete a student
 */
const deleteStudent = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  const { id } = req.params;
  await query('DELETE FROM public.school_students WHERE id = $1 AND school_id = $2', [id, school.id]);
  res.json({ success: true, message: 'Élève supprimé' });
});

/**
 * @desc    Get school schedules
 */
const getSchedules = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  await ensureSchoolColumns();

  const result = await query(`
    SELECT sch.*, c.name as class_name
    FROM public.school_schedules sch
    JOIN public.school_classes c ON sch.class_id = c.id
    WHERE sch.school_id = $1
      AND ($2::uuid IS NULL OR c.staff_id = $2 OR sch.teacher_id = $2)
    ORDER BY sch.day_of_week, sch.start_time
  `, [school.id, req.schoolSession && ['enseignant', 'professeur'].includes(req.schoolSession.role) ? req.schoolSession.principalId : null]);

  res.json({ success: true, data: result.rows });
});

const getScheduleTeachers = asyncHandler(async (req, res) => {
  const school = await getPromoterSchool(req.userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  const result = await query(
    `SELECT id, full_name, role
     FROM public.school_account_requests
     WHERE school_id = $1
       AND LOWER(status) IN ('approuve', 'approuvé')
       AND COALESCE(is_active, TRUE) = TRUE
       AND LOWER(role) IN ('enseignant', 'professeur')
     ORDER BY LOWER(full_name)`,
    [school.id]
  );
  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Add a schedule slot
 */
const addSchedule = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  await ensureSchoolColumns();

  const { classId, dayOfWeek, startTime, endTime, subject, teacherName } = req.body;
  if (!classId || !dayOfWeek || !startTime || !endTime || !subject) {
    return res.status(400).json({ success: false, error: 'Veuillez remplir tous les champs obligatoires du cours.' });
  }
  if (!isValidUUID(classId)) {
    return res.status(400).json({ success: false, error: 'La classe sélectionnée est invalide.' });
  }

  const classCheck = await query(
    'SELECT id FROM public.school_classes WHERE id = $1 AND school_id = $2',
    [classId, school.id]
  );
  if (classCheck.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'La classe sélectionnée n’existe pas dans cette école.' });
  }

  try {
    const result = await query(`
      INSERT INTO public.school_schedules (school_id, class_id, day_of_week, start_time, end_time, subject, teacher_name)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *
    `, [school.id, classId.trim(), dayOfWeek.trim(), startTime.trim(), endTime.trim(), subject.trim(), teacherName?.trim() || null]);

    socketService.broadcastSchool(school.id, 'school:portal_updated', {
      type: 'schedule',
      id: result.rows[0].id,
      classId: result.rows[0].class_id,
      updatedAt: new Date().toISOString()
    });
    res.status(201).json({ success: true, data: result.rows[0] });
  } catch (error) {
    logger.error('Error adding school schedule:', error.message);
    if (error.code === '22P02') {
      return res.status(400).json({
        success: false,
        error: 'Une ancienne référence d’horaire est invalide. Réessayez après le redémarrage du service.'
      });
    }
    throw error;
  }
});

/**
 * @desc    Get all fees of a school
 */
const getFees = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  await ensureSchoolColumns();

  const result = await query(`
    SELECT f.*, s.full_name as student_name
    FROM public.school_fees f
    JOIN public.school_students s ON f.student_id = s.id
    WHERE f.school_id = $1 ORDER BY f.created_at DESC
  `, [school.id]);

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Record or add fee invoice for a student
 */
const addFeeInvoice = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  await ensureSchoolColumns();

  const { studentId, amountDue, amountPaid, dueDate, status } = req.body;
  if (!studentId || amountDue === undefined) {
    return res.status(400).json({ success: false, error: 'L\'élève et le montant dû sont requis.' });
  }
  if (!isValidUUID(studentId)) {
    return res.status(400).json({ success: false, error: 'L’élève sélectionné est invalide.' });
  }

  const studentCheck = await query(
    'SELECT id FROM public.school_students WHERE id = $1 AND school_id = $2',
    [studentId, school.id]
  );
  if (studentCheck.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'L’élève sélectionné n’existe pas dans cette école.' });
  }

  const result = await query(`
    INSERT INTO public.school_fees (school_id, student_id, amount_due, amount_paid, status, due_date)
    VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
  `, [school.id, studentId, amountDue || 0, amountPaid || 0, status || 'non_paye', dueDate || null]);

  socketService.broadcastSchool(school.id, 'school:portal_updated', {
    type: 'fee',
    id: result.rows[0].id,
    studentId,
    updatedAt: new Date().toISOString()
  });
  res.status(201).json({ success: true, data: result.rows[0] });
});

/**
 * @desc    Submit a staff account request from promoter
 */
const addAccountRequest = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  const { fullName, email, role, phone } = req.body;
  if (!fullName || !email || !role) {
    return res.status(400).json({ success: false, error: 'Champs obligatoires manquants (nom, email, rôle)' });
  }

  const generatedCode = 'SCH-' + Math.random().toString(36).substr(2, 6).toUpperCase();

  const result = await query(`
    INSERT INTO public.school_account_requests (school_id, full_name, email, role, phone, generated_code, status)
    VALUES ($1, $2, $3, $4, $5, $6, 'en_attente') RETURNING *
  `, [school.id, fullName, email, role, phone, generatedCode]);

  socketService.broadcast('admin:new_school_account_request', {
    id: result.rows[0].id,
    schoolName: school.school_name,
    fullName: result.rows[0].full_name,
    role: result.rows[0].role
  });

  res.status(201).json({
    success: true,
    data: result.rows[0],
    message: 'La demande a été envoyée à l’Admin principal pour approbation.'
  });
});

/**
 * @desc    Get staff account requests for promoter view
 */
const getAccountRequests = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const school = await getPromoterSchool(userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });

  const result = await query('SELECT * FROM public.school_account_requests WHERE school_id = $1 ORDER BY created_at DESC', [school.id]);
  res.json({ success: true, data: result.rows });
});

const getSchoolParents = asyncHandler(async (req, res) => {
  const school = await getPromoterSchool(req.userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });
  await ensureSchoolParentAccounts();

  const result = await query(
    `SELECT pa.id, pa.full_name, pa.phone, pa.generated_code, pa.is_active, pa.created_at,
            pa.email, pa.student_id,
            COALESCE(children.items, '[]'::json) AS children
     FROM public.school_parent_accounts pa
     LEFT JOIN LATERAL (
       SELECT json_agg(
         json_build_object('id', s.id, 'full_name', s.full_name, 'class_name', c.name)
         ORDER BY s.full_name
       ) AS items
       FROM public.school_parent_students ps
       JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
       LEFT JOIN public.school_classes c ON c.id = s.class_id
       WHERE ps.school_id = pa.school_id AND ps.parent_id = pa.id
         AND COALESCE(s.is_active, TRUE) = TRUE
     ) children ON TRUE
     WHERE pa.school_id = $1
     ORDER BY pa.created_at DESC`,
    [school.id]
  );
  res.json({ success: true, data: result.rows });
});

const addSchoolParent = asyncHandler(async (req, res) => {
  const school = await getPromoterSchool(req.userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });
  await ensureSchoolParentAccounts();

  const fullName = typeof req.body.fullName === 'string' ? req.body.fullName.trim() : '';
  const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const studentId = req.body.studentId;
  if (!fullName || !normalizeParentPhone(phone) || !isValidUUID(studentId)) {
    return res.status(400).json({ success: false, error: 'Le nom, un téléphone valide du parent et un élève valide sont requis.' });
  }
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return res.status(400).json({ success: false, error: 'L’adresse e-mail du parent est invalide.' });
  }

  const student = await query(
    'SELECT id FROM public.school_students WHERE id = $1 AND school_id = $2 AND COALESCE(is_active, TRUE) = TRUE',
    [studentId, school.id]
  );
  if (student.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'Élève introuvable dans cette école.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const parent = await linkParentToStudent(client, {
      schoolId: school.id,
      studentId,
      fullName,
      phone,
      email
    });
    await client.query('COMMIT');
    return res.status(parent.created ? 201 : 200).json({ success: true, data: parent });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) {
      logger.error('Unable to roll back parent enrollment:', rollbackError.message);
    }
    return res.status(error.statusCode || 400).json({ success: false, error: error.message || 'Impossible de créer le compte Parent.' });
  } finally {
    client.release();
  }
});

const deactivateSchoolParent = asyncHandler(async (req, res) => {
  const school = await getPromoterSchool(req.userId, req.schoolSession);
  if (!school) return res.status(403).json({ success: false, error: 'École introuvable' });
  await ensureSchoolParentAccounts();

  const result = await query(
    `UPDATE public.school_parent_accounts
     SET is_active = FALSE, updated_at = NOW()
     WHERE id = $1 AND school_id = $2 AND is_active = TRUE
     RETURNING id`,
    [req.params.id, school.id]
  );
  if (result.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'Compte Parent introuvable ou déjà désactivé.' });
  }
  res.json({ success: true, message: 'Code Parent désactivé.' });
});

module.exports = {
  submitSchoolRequest,
  getSchoolStatus,
  approveSchoolRequest,
  getSchoolDashboardData,
  getSchoolSettings,
  updateSchoolSettings,
  getStudents,
  addStudent,
  getClasses,
  addClass,
  getSchedules,
  getScheduleTeachers,
  addSchedule,
  getFees,
  addFeeInvoice,
  addAccountRequest,
  getAccountRequests,
  loginByCode,
  getSchoolPortalDashboard,
  deleteClass,
  deleteStudent,
  getSchoolParents,
  addSchoolParent,
  deactivateSchoolParent
};
