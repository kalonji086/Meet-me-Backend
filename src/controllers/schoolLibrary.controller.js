const { query } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');

const REQUESTABLE_STAFF_ROLES = new Set(['directeur', 'prefet', 'enseignant', 'professeur']);
const DEFAULT_LIBRARY_ROLES = new Set(['enseignant', 'professeur']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let schemaEnsured = false;

const fail = (res, status, error) => res.status(status).json({ success: false, error });
const isUuid = (value) => typeof value === 'string' && UUID_PATTERN.test(value);
const cleanText = (value, maxLength) => (
  typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength
    ? value.trim()
    : null
);
const isWebUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch (_) {
    return false;
  }
};

const ensureLibrarySchema = async () => {
  if (schemaEnsured) return;
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_library_books (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      author TEXT,
      description TEXT,
      language TEXT,
      resource_url TEXT NOT NULL,
      cover_url TEXT,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_by UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_library_books_school_active
    ON public.school_library_books (school_id, is_active, title)
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_library_access_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      principal_type TEXT NOT NULL CHECK (principal_type IN ('student', 'staff')),
      principal_id UUID NOT NULL,
      principal_role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reviewed_by UUID,
      reviewed_at TIMESTAMPTZ,
      UNIQUE (school_id, principal_type, principal_id)
    )
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_library_requests_school_status
    ON public.school_library_access_requests (school_id, status, requested_at DESC)
  `);
  schemaEnsured = true;
};

const getPromoterSchool = async (req) => {
  if (!isUuid(req.userId) || req.schoolSession) return null;
  const result = await query(
    `SELECT id, school_name
     FROM public.school_requests
     WHERE user_id = $1 AND LOWER(status) IN ('approuve', 'approuvé')
     ORDER BY created_at DESC LIMIT 1`,
    [req.userId]
  );
  return result.rows[0] || null;
};

const getStaffModuleAssignment = async (session) => {
  const result = await query(
    `SELECT modules
     FROM public.school_staff_module_assignments
     WHERE school_id = $1 AND staff_id = $2`,
    [session.schoolId, session.principalId]
  );
  return result.rows[0] || null;
};

const getMyLibrary = asyncHandler(async (req, res) => {
  await ensureLibrarySchema();
  const session = req.schoolSession;
  if (!session || !isUuid(session.schoolId) || !isUuid(session.principalId)) {
    return fail(res, 403, 'Une session scolaire est requise.');
  }
  const eligible = session.principalType === 'student'
    || (session.principalType === 'staff' && REQUESTABLE_STAFF_ROLES.has(session.role));
  if (!eligible) return fail(res, 403, 'Ce profil ne peut pas demander l’accès à la Bibliothèque.');

  let moduleAssignment = null;
  if (session.principalType === 'staff') {
    moduleAssignment = await getStaffModuleAssignment(session);
    if (moduleAssignment && !moduleAssignment.modules?.includes('library')) {
      return fail(res, 403, 'L’accès à la Bibliothèque n’a pas été attribué à ce profil.');
    }
  }

  const request = await query(
    `SELECT status, requested_at, reviewed_at
     FROM public.school_library_access_requests
     WHERE school_id = $1 AND principal_type = $2 AND principal_id = $3`,
    [session.schoolId, session.principalType, session.principalId]
  );
  const defaultStaffAccess = session.principalType === 'staff'
    && DEFAULT_LIBRARY_ROLES.has(session.role)
    && !moduleAssignment;
  const accessGranted = defaultStaffAccess
    || Boolean(moduleAssignment?.modules?.includes('library'))
    || request.rows[0]?.status === 'approved';
  if (!accessGranted) {
    return res.json({
      success: true,
      data: { accessGranted: false, requestStatus: request.rows[0]?.status || null, books: [] }
    });
  }
  const books = await query(
    `SELECT id, title, author, description, language, resource_url, cover_url, updated_at
     FROM public.school_library_books
     WHERE school_id = $1 AND is_active = TRUE
     ORDER BY title`,
    [session.schoolId]
  );
  return res.json({
    success: true,
    data: { accessGranted: true, requestStatus: request.rows[0]?.status || null, books: books.rows }
  });
});

const requestLibraryAccess = asyncHandler(async (req, res) => {
  await ensureLibrarySchema();
  const session = req.schoolSession;
  if (!session || !isUuid(session.schoolId) || !isUuid(session.principalId)) {
    return fail(res, 403, 'Une session scolaire est requise.');
  }
  const eligible = session.principalType === 'student'
    || (session.principalType === 'staff' && REQUESTABLE_STAFF_ROLES.has(session.role));
  if (!eligible) return fail(res, 403, 'Ce profil ne peut pas demander l’accès à la Bibliothèque.');

  if (session.principalType === 'staff') {
    const moduleAssignment = await getStaffModuleAssignment(session);
    if (moduleAssignment && moduleAssignment.modules?.includes('library')) {
      return fail(res, 409, 'L’accès à la Bibliothèque est déjà attribué.');
    }
    if (moduleAssignment) {
      return fail(res, 403, 'L’accès à la Bibliothèque n’a pas été attribué à ce profil.');
    }
    if (DEFAULT_LIBRARY_ROLES.has(session.role)) {
      return fail(res, 409, 'L’accès à la Bibliothèque est déjà activé par défaut.');
    }
  }

  const result = await query(
    `INSERT INTO public.school_library_access_requests
       (school_id, principal_type, principal_id, principal_role, status, requested_at, reviewed_by, reviewed_at)
     VALUES ($1, $2, $3, $4, 'pending', NOW(), NULL, NULL)
     ON CONFLICT (school_id, principal_type, principal_id)
     DO UPDATE SET
       principal_role = EXCLUDED.principal_role,
       status = CASE WHEN school_library_access_requests.status = 'approved'
                     THEN 'approved' ELSE 'pending' END,
       requested_at = CASE WHEN school_library_access_requests.status = 'approved'
                           THEN school_library_access_requests.requested_at ELSE NOW() END,
       reviewed_by = CASE WHEN school_library_access_requests.status = 'approved'
                          THEN school_library_access_requests.reviewed_by ELSE NULL END,
       reviewed_at = CASE WHEN school_library_access_requests.status = 'approved'
                          THEN school_library_access_requests.reviewed_at ELSE NULL END
     RETURNING id, status, requested_at`,
    [session.schoolId, session.principalType, session.principalId, session.role]
  );
  return res.status(201).json({ success: true, data: result.rows[0] });
});

const getLibraryBooksForPromoter = asyncHandler(async (req, res) => {
  await ensureLibrarySchema();
  const school = await getPromoterSchool(req);
  if (!school) return fail(res, 403, 'Accès réservé au promoteur de l’école.');
  const result = await query(
    `SELECT id, title, author, description, language, resource_url, cover_url, is_active, updated_at
     FROM public.school_library_books
     WHERE school_id = $1
     ORDER BY is_active DESC, title`,
    [school.id]
  );
  return res.json({ success: true, data: result.rows });
});

const createLibraryBook = asyncHandler(async (req, res) => {
  await ensureLibrarySchema();
  const school = await getPromoterSchool(req);
  if (!school) return fail(res, 403, 'Accès réservé au promoteur de l’école.');
  const title = cleanText(req.body.title, 180);
  const author = req.body.author === undefined || req.body.author === '' ? null : cleanText(req.body.author, 180);
  const description = req.body.description === undefined || req.body.description === '' ? null : cleanText(req.body.description, 2000);
  const language = req.body.language === undefined || req.body.language === '' ? null : cleanText(req.body.language, 60);
  const resourceUrl = typeof req.body.resourceUrl === 'string' ? req.body.resourceUrl.trim() : '';
  const coverUrl = typeof req.body.coverUrl === 'string' && req.body.coverUrl.trim() ? req.body.coverUrl.trim() : null;
  if (!title || !resourceUrl || !isWebUrl(resourceUrl) ||
      (req.body.author && !author) ||
      (req.body.description && !description) ||
      (req.body.language && !language) ||
      (coverUrl && !isWebUrl(coverUrl))) {
    return fail(res, 400, 'Titre, lien web valide et informations de livre valides requis.');
  }
  const result = await query(
    `INSERT INTO public.school_library_books
       (school_id, title, author, description, language, resource_url, cover_url, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, title, author, description, language, resource_url, cover_url, is_active, updated_at`,
    [school.id, title, author, description, language, resourceUrl, coverUrl, req.userId]
  );
  return res.status(201).json({ success: true, data: result.rows[0] });
});

const deactivateLibraryBook = asyncHandler(async (req, res) => {
  await ensureLibrarySchema();
  const school = await getPromoterSchool(req);
  if (!school) return fail(res, 403, 'Accès réservé au promoteur de l’école.');
  if (!isUuid(req.params.bookId)) return fail(res, 400, 'Identifiant de livre invalide.');
  const result = await query(
    `UPDATE public.school_library_books
     SET is_active = FALSE, updated_at = NOW()
     WHERE id = $1 AND school_id = $2 AND is_active = TRUE
     RETURNING id`,
    [req.params.bookId, school.id]
  );
  if (!result.rows.length) return fail(res, 404, 'Livre introuvable ou déjà retiré du catalogue.');
  return res.json({ success: true, message: 'Livre retiré du catalogue.' });
});

const getLibraryAccessRequests = asyncHandler(async (req, res) => {
  await ensureLibrarySchema();
  const school = await getPromoterSchool(req);
  if (!school) return fail(res, 403, 'Accès réservé au promoteur de l’école.');
  const result = await query(
    `SELECT r.id, r.principal_type, r.principal_id, r.principal_role, r.status, r.requested_at,
            COALESCE(s.full_name, staff.full_name) AS full_name,
            s.class_id, c.name AS class_name
     FROM public.school_library_access_requests r
     LEFT JOIN public.school_students s
       ON r.principal_type = 'student' AND s.id = r.principal_id AND s.school_id = r.school_id
     LEFT JOIN public.school_account_requests staff
       ON r.principal_type = 'staff' AND staff.id = r.principal_id AND staff.school_id = r.school_id
     LEFT JOIN public.school_classes c ON c.id = s.class_id
     WHERE r.school_id = $1
     ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.requested_at DESC`,
    [school.id]
  );
  return res.json({ success: true, data: result.rows });
});

const reviewLibraryAccessRequest = asyncHandler(async (req, res) => {
  await ensureLibrarySchema();
  const school = await getPromoterSchool(req);
  if (!school) return fail(res, 403, 'Accès réservé au promoteur de l’école.');
  const decision = req.body.decision;
  if (!isUuid(req.params.requestId) || !['approved', 'rejected'].includes(decision)) {
    return fail(res, 400, 'Demande ou décision invalide.');
  }
  const result = await query(
    `UPDATE public.school_library_access_requests
     SET status = $3, reviewed_by = $4, reviewed_at = NOW()
     WHERE id = $1 AND school_id = $2 AND status = 'pending'
       AND (
         (principal_type = 'student' AND EXISTS (
           SELECT 1 FROM public.school_students s
           WHERE s.id = principal_id AND s.school_id = $2 AND COALESCE(s.is_active, TRUE) = TRUE
         ))
         OR (principal_type = 'staff' AND EXISTS (
           SELECT 1 FROM public.school_account_requests staff
           WHERE staff.id = principal_id AND staff.school_id = $2
             AND LOWER(staff.status) IN ('approuve', 'approuvé') AND COALESCE(staff.is_active, TRUE) = TRUE
         ))
       )
     RETURNING id, status, reviewed_at`,
    [req.params.requestId, school.id, decision, req.userId]
  );
  if (!result.rows.length) {
    return fail(res, 404, 'Demande introuvable, déjà traitée ou compte scolaire inactif.');
  }
  return res.json({ success: true, data: result.rows[0] });
});

module.exports = {
  getMyLibrary,
  requestLibraryAccess,
  getLibraryBooksForPromoter,
  createLibraryBook,
  deactivateLibraryBook,
  getLibraryAccessRequests,
  reviewLibraryAccessRequest
};
