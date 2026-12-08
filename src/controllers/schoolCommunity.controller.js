const { query } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');
const socketService = require('../services/socket.service');
const { ensureSchoolParentLinks } = require('../utils/schoolParentLinks');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STAFF_ROLES = new Set(['directeur', 'prefet', 'enseignant', 'professeur']);
const MANAGER_ROLES = new Set(['directeur', 'prefet']);
let schemaEnsured = false;

const isUuid = (value) => typeof value === 'string' && UUID_PATTERN.test(value);
const cleanText = (value, limit) => (
  typeof value === 'string' && value.trim().length > 0 && value.trim().length <= limit
    ? value.trim()
    : null
);
const fail = (res, status, error) => res.status(status).json({ success: false, error });

const ensureSchoolCommunitySchema = async () => {
  if (schemaEnsured) return;
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_communication_groups (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      class_id UUID REFERENCES public.school_classes(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      membership_seeded BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (school_id, class_id)
    )
  `);
  await query(`
    ALTER TABLE public.school_communication_groups
      ALTER COLUMN class_id DROP NOT NULL,
      ADD COLUMN IF NOT EXISTS membership_seeded BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_communication_group_members (
      group_id UUID NOT NULL REFERENCES public.school_communication_groups(id) ON DELETE CASCADE,
      principal_type TEXT NOT NULL CHECK (principal_type IN ('student', 'parent', 'staff')),
      principal_id UUID NOT NULL,
      added_by UUID NOT NULL,
      added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (group_id, principal_type, principal_id)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_group_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      group_id UUID NOT NULL REFERENCES public.school_communication_groups(id) ON DELETE CASCADE,
      sender_type TEXT NOT NULL CHECK (sender_type IN ('promoter', 'staff', 'student', 'parent')),
      sender_id UUID NOT NULL,
      sender_name TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      attachment_url TEXT,
      attachment_name TEXT,
      attachment_type TEXT CHECK (attachment_type IS NULL OR attachment_type IN ('image', 'audio', 'video', 'document')),
      reply_to_id UUID REFERENCES public.school_group_messages(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_group_messages_group_date
    ON public.school_group_messages (school_id, group_id, created_at DESC)
  `);
  await query(`
    ALTER TABLE public.school_group_messages
      DROP CONSTRAINT IF EXISTS school_group_messages_attachment_type_check,
      ADD CONSTRAINT school_group_messages_attachment_type_check
        CHECK (attachment_type IS NULL OR attachment_type IN ('image', 'audio', 'video', 'document'))
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_group_message_reactions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      group_id UUID NOT NULL REFERENCES public.school_communication_groups(id) ON DELETE CASCADE,
      message_id UUID NOT NULL REFERENCES public.school_group_messages(id) ON DELETE CASCADE,
      principal_type TEXT NOT NULL,
      principal_id UUID NOT NULL,
      emoji TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (message_id, principal_type, principal_id, emoji)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_group_message_reads (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      group_id UUID NOT NULL REFERENCES public.school_communication_groups(id) ON DELETE CASCADE,
      principal_type TEXT NOT NULL,
      principal_id UUID NOT NULL,
      last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (group_id, principal_type, principal_id)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_announcements (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      audience TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'parents', 'students', 'staff', 'class')),
      class_id UUID REFERENCES public.school_classes(id) ON DELETE SET NULL,
      version INTEGER NOT NULL DEFAULT 1,
      is_published BOOLEAN NOT NULL DEFAULT TRUE,
      created_by_type TEXT NOT NULL,
      created_by UUID NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    ALTER TABLE public.school_announcements
      ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT TRUE
  `);
  await query(`
    ALTER TABLE public.school_announcements
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);
  await query(`
    ALTER TABLE public.school_announcements
      ADD COLUMN IF NOT EXISTS body TEXT NOT NULL DEFAULT '',
      ADD COLUMN IF NOT EXISTS audience TEXT NOT NULL DEFAULT 'all',
      ADD COLUMN IF NOT EXISTS class_id UUID,
      ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS created_by_type TEXT NOT NULL DEFAULT 'promoter',
      ADD COLUMN IF NOT EXISTS created_by UUID,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);
  await query(`
    UPDATE public.school_announcements AS a
    SET body = COALESCE(
      NULLIF(a.body, ''),
      NULLIF(to_jsonb(a) ->> 'content', ''),
      NULLIF(to_jsonb(a) ->> 'message', ''),
      ''
    )
    WHERE a.body = ''
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_announcements_school_date
    ON public.school_announcements (school_id, is_published, updated_at DESC)
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_announcement_reads (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      announcement_id UUID NOT NULL REFERENCES public.school_announcements(id) ON DELETE CASCADE,
      principal_type TEXT NOT NULL,
      principal_id UUID NOT NULL,
      read_version INTEGER NOT NULL,
      read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (announcement_id, principal_type, principal_id)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_meetings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT,
      location TEXT,
      audience TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'parents', 'students', 'staff', 'class')),
      class_id UUID REFERENCES public.school_classes(id) ON DELETE SET NULL,
      starts_at TIMESTAMPTZ NOT NULL,
      ends_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
      created_by_type TEXT NOT NULL,
      created_by UUID NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_meetings_school_date
    ON public.school_meetings (school_id, status, starts_at)
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_regulations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL UNIQUE REFERENCES public.school_requests(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_by UUID NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_regulation_reads (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      principal_type TEXT NOT NULL,
      principal_id UUID NOT NULL,
      read_version INTEGER NOT NULL,
      read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (school_id, principal_type, principal_id)
    )
  `);
  schemaEnsured = true;
};

const getActor = async (req) => {
  const session = req.schoolSession;
  if (session?.schoolSession && isUuid(session.schoolId) && isUuid(session.principalId)) {
    const school = await query(
      'SELECT user_id FROM public.school_requests WHERE id = $1 AND LOWER(status) IN (\'approuve\', \'approuvé\')',
      [session.schoolId]
    );
    if (!school.rows[0]) return null;
    return {
      schoolId: session.schoolId,
      schoolOwnerId: school.rows[0].user_id,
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
  return {
    schoolId: result.rows[0].id,
    schoolOwnerId: result.rows[0].user_id,
    type: 'promoter',
    id: req.userId,
    role: 'promoter'
  };
};

const hasModule = async (actor, moduleName) => {
  if (actor.type !== 'staff') return true;
  if (!STAFF_ROLES.has(actor.role)) return false;
  const result = await query(
    `SELECT modules FROM public.school_staff_module_assignments
     WHERE school_id = $1 AND staff_id = $2`,
    [actor.schoolId, actor.id]
  );
  return !result.rows.length || (
    Array.isArray(result.rows[0].modules) && result.rows[0].modules.includes(moduleName)
  );
};

const ensureClassGroups = async (schoolId) => {
  await query(
    `INSERT INTO public.school_communication_groups (school_id, class_id, name)
     SELECT c.school_id, c.id, c.name || ' · Groupe de classe'
     FROM public.school_classes c
     WHERE c.school_id = $1
     ON CONFLICT (school_id, class_id)
     DO UPDATE SET name = EXCLUDED.name, updated_at = NOW()
     WHERE public.school_communication_groups.is_active = TRUE`,
    [schoolId]
  );
};

const seedClassGroupMembers = async (schoolId, addedBy) => {
  await query(
    `WITH groups_to_seed AS (
       UPDATE public.school_communication_groups
       SET membership_seeded = TRUE
       WHERE school_id = $1 AND class_id IS NOT NULL AND membership_seeded = FALSE AND is_active = TRUE
       RETURNING id, school_id, class_id
     ),
     class_members AS (
       SELECT g.id AS group_id, 'student'::text AS principal_type, s.id AS principal_id
       FROM groups_to_seed g
       JOIN public.school_students s ON s.school_id = g.school_id AND s.class_id = g.class_id
       WHERE COALESCE(s.is_active, TRUE) = TRUE
       UNION
       SELECT g.id, 'parent'::text, ps.parent_id
       FROM groups_to_seed g
       JOIN public.school_parent_students ps ON ps.school_id = g.school_id
       JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
       JOIN public.school_parent_accounts pa ON pa.id = ps.parent_id AND pa.school_id = ps.school_id
       WHERE s.class_id = g.class_id AND COALESCE(s.is_active, TRUE) = TRUE
         AND COALESCE(pa.is_active, TRUE) = TRUE
       UNION
       SELECT g.id, 'staff'::text, c.staff_id
       FROM groups_to_seed g
       JOIN public.school_classes c ON c.id = g.class_id AND c.school_id = g.school_id
       JOIN public.school_account_requests sar ON sar.id = c.staff_id AND sar.school_id = g.school_id
       WHERE c.staff_id IS NOT NULL AND LOWER(sar.status) IN ('approuve', 'approuvé')
         AND COALESCE(sar.is_active, TRUE) = TRUE
     )
     INSERT INTO public.school_communication_group_members
       (group_id, principal_type, principal_id, added_by)
     SELECT group_id, principal_type, principal_id, $2 FROM class_members
     ON CONFLICT (group_id, principal_type, principal_id) DO NOTHING`,
    [schoolId, addedBy]
  );
};

const groupAccess = async (actor, groupId) => {
  if (!isUuid(groupId)) return null;
  const result = await query(
    `SELECT g.id, g.school_id, g.class_id, g.name, c.name AS class_name
     FROM public.school_communication_groups g
     LEFT JOIN public.school_classes c ON c.id = g.class_id AND c.school_id = g.school_id
     WHERE g.id = $1 AND g.school_id = $2 AND g.is_active = TRUE`,
    [groupId, actor.schoolId]
  );
  const group = result.rows[0];
  if (!group) return null;
  if (actor.type === 'promoter') return group;
  if (actor.type === 'staff') {
    if (!STAFF_ROLES.has(actor.role) || !(await hasModule(actor, 'school-groups'))) return null;
  }
  if (!['student', 'parent', 'staff'].includes(actor.type)) return null;
  const membership = await query(
    `SELECT 1 FROM public.school_communication_group_members
     WHERE group_id = $1 AND principal_type = $2 AND principal_id = $3`,
    [group.id, actor.type, actor.id]
  );
  return membership.rows.length ? group : null;
};

const notifySchool = (actor, event, data) => {
  socketService.broadcastSchool(actor.schoolId, event, data);
  if (actor.schoolOwnerId && String(actor.schoolOwnerId) !== String(actor.id)) {
    socketService.sendToUser(actor.schoolOwnerId, event, data);
  }
};

const getSchoolCommunity = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const groupModuleAvailable = actor.type !== 'staff' || await hasModule(actor, 'school-groups');
  if (groupModuleAvailable) {
    await ensureSchoolParentLinks();
    await ensureClassGroups(actor.schoolId);
    await seedClassGroupMembers(actor.schoolId, actor.schoolOwnerId);
  }
  const groupResult = groupModuleAvailable ? await query(
    `SELECT g.id, g.class_id, g.name, c.name AS class_name,
            (SELECT COUNT(*)::int FROM public.school_communication_group_members gm WHERE gm.group_id = g.id) AS member_count,
            COALESCE((
              SELECT COUNT(*)::int
              FROM public.school_group_messages m
              WHERE m.group_id = g.id AND m.created_at > COALESCE((
                SELECT r.last_read_at FROM public.school_group_message_reads r
                WHERE r.group_id = g.id AND r.principal_type = $2 AND r.principal_id = $3
              ), 'epoch'::timestamptz)
                AND (m.sender_type <> $2 OR m.sender_id <> $3)
            ), 0) AS unread_count
     FROM public.school_communication_groups g
     LEFT JOIN public.school_classes c ON c.id = g.class_id AND c.school_id = g.school_id
     WHERE g.school_id = $1 AND g.is_active = TRUE AND (
       $2 = 'promoter'
       OR EXISTS (
         SELECT 1 FROM public.school_communication_group_members gm
         WHERE gm.group_id = g.id AND gm.principal_type = $2 AND gm.principal_id = $3
       )
     )
     ORDER BY g.name`,
    [actor.schoolId, actor.type, actor.id]
  ) : { rows: [] };
  const groups = groupModuleAvailable ? groupResult.rows : [];
  const announcements = await query(
    `SELECT a.id, a.title, a.body, a.audience, a.class_id, a.version, a.updated_at,
            COALESCE(r.read_version, 0) < a.version AS is_new
     FROM public.school_announcements a
     LEFT JOIN public.school_announcement_reads r
       ON r.announcement_id = a.id AND r.principal_type = $2 AND r.principal_id = $3
     WHERE a.school_id = $1 AND (a.is_published = TRUE OR $2 = 'promoter')
       AND (
         $2 = 'promoter' OR a.audience = 'all'
         OR (a.audience = 'parents' AND $2 = 'parent')
         OR (a.audience = 'students' AND $2 = 'student')
         OR (a.audience = 'staff' AND $2 = 'staff')
         OR (a.audience = 'class' AND (
           ($2 = 'student' AND EXISTS (
             SELECT 1 FROM public.school_students s WHERE s.id = $3 AND s.class_id = a.class_id
               AND s.school_id = $1 AND COALESCE(s.is_active, TRUE)
           ))
           OR ($2 = 'parent' AND EXISTS (
             SELECT 1 FROM public.school_parent_students ps
             JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
             WHERE ps.parent_id = $3 AND ps.school_id = $1 AND s.class_id = a.class_id
               AND COALESCE(s.is_active, TRUE)
           ))
           OR ($2 = 'staff' AND (
             $4 IN ('directeur', 'prefet')
             OR EXISTS (SELECT 1 FROM public.school_classes c WHERE c.id = a.class_id AND c.staff_id = $3)
           ))
         ))
       )
     ORDER BY a.updated_at DESC`,
    [actor.schoolId, actor.type, actor.id, actor.role]
  );
  const meetings = await query(
    `SELECT m.id, m.title, m.description, m.location, m.audience, m.class_id,
            m.starts_at, m.ends_at, m.status, m.created_at
     FROM public.school_meetings m
     WHERE m.school_id = $1 AND m.status = 'scheduled'
       AND (
         $2 = 'promoter' OR m.audience = 'all'
         OR (m.audience = 'parents' AND $2 = 'parent')
         OR (m.audience = 'students' AND $2 = 'student')
         OR (m.audience = 'staff' AND $2 = 'staff')
         OR (m.audience = 'class' AND (
           ($2 = 'student' AND EXISTS (SELECT 1 FROM public.school_students s WHERE s.id = $3 AND s.class_id = m.class_id AND s.school_id = $1))
           OR ($2 = 'parent' AND EXISTS (
             SELECT 1 FROM public.school_parent_students ps
             JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
             WHERE ps.parent_id = $3 AND ps.school_id = $1 AND s.class_id = m.class_id
           ))
           OR ($2 = 'staff' AND (
             $4 IN ('directeur', 'prefet')
             OR EXISTS (SELECT 1 FROM public.school_classes c WHERE c.id = m.class_id AND c.staff_id = $3)
           ))
         ))
       )
     ORDER BY m.starts_at`,
    [actor.schoolId, actor.type, actor.id, actor.role]
  );
  const regulationResult = await query(
    `SELECT r.id, r.title, r.content, r.version, r.updated_at,
            COALESCE(reads.read_version, 0) < r.version AS is_new
     FROM public.school_regulations r
     LEFT JOIN public.school_regulation_reads reads
       ON reads.school_id = r.school_id AND reads.principal_type = $2 AND reads.principal_id = $3
     WHERE r.school_id = $1`,
    [actor.schoolId, actor.type, actor.id]
  );
  const canManageAnnouncements = actor.type === 'promoter' || (
    actor.type === 'staff' && MANAGER_ROLES.has(actor.role) && await hasModule(actor, 'announcements')
  );
  const canManageMeetings = actor.type === 'promoter' || (
    actor.type === 'staff' && MANAGER_ROLES.has(actor.role) && await hasModule(actor, 'meetings')
  );
  const canManageGroups = actor.type === 'promoter';
  const classes = canManageAnnouncements || canManageMeetings
    ? await query(
      'SELECT id, name, level FROM public.school_classes WHERE school_id = $1 ORDER BY name',
      [actor.schoolId]
    )
    : { rows: [] };
  return res.json({
    success: true,
    data: {
      groups,
      classes: classes.rows,
      announcements: announcements.rows,
      meetings: meetings.rows,
      regulation: regulationResult.rows[0] || null,
      canManageAnnouncements,
      canManageMeetings,
      canManageGroups,
      actor: { type: actor.type, id: actor.id, role: actor.role }
    }
  });
});

const getSchoolGroupMembers = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'promoter') return fail(res, 403, 'Seul le promoteur peut gérer les membres des groupes.');
  const groupId = req.params.groupId;
  if (!isUuid(groupId)) return fail(res, 400, 'Identifiant de groupe invalide.');
  const group = await query(
    `SELECT id, name FROM public.school_communication_groups
     WHERE id = $1 AND school_id = $2 AND is_active = TRUE`,
    [groupId, actor.schoolId]
  );
  if (!group.rows[0]) return fail(res, 404, 'Groupe introuvable.');
  await ensureSchoolParentLinks();
  const members = await query(
    `WITH candidates AS (
       SELECT s.id AS principal_id, 'student'::text AS principal_type, s.full_name,
              c.name AS class_name, NULL::text AS role
       FROM public.school_students s
       LEFT JOIN public.school_classes c ON c.id = s.class_id AND c.school_id = s.school_id
       WHERE s.school_id = $1 AND COALESCE(s.is_active, TRUE) = TRUE
       UNION ALL
       SELECT pa.id, 'parent'::text, pa.full_name, NULL::text, NULL::text
       FROM public.school_parent_accounts pa
       WHERE pa.school_id = $1 AND COALESCE(pa.is_active, TRUE) = TRUE
         AND EXISTS (
           SELECT 1 FROM public.school_parent_students ps
           JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
           WHERE ps.school_id = pa.school_id AND ps.parent_id = pa.id
             AND COALESCE(s.is_active, TRUE) = TRUE
         )
       UNION ALL
       SELECT sar.id, 'staff'::text, sar.full_name, NULL::text, sar.role::text
       FROM public.school_account_requests sar
       WHERE sar.school_id = $1 AND LOWER(sar.status) IN ('approuve', 'approuvé')
         AND COALESCE(sar.is_active, TRUE) = TRUE
     )
     SELECT c.principal_id, c.principal_type, c.full_name, c.class_name, c.role,
            gm.principal_id IS NOT NULL AS is_member
     FROM candidates c
     LEFT JOIN public.school_communication_group_members gm
       ON gm.group_id = $2 AND gm.principal_type = c.principal_type AND gm.principal_id = c.principal_id
     ORDER BY c.principal_type, c.full_name`,
    [actor.schoolId, groupId]
  );
  return res.json({ success: true, data: { group: group.rows[0], members: members.rows } });
});

const createSchoolGroup = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'promoter') return fail(res, 403, 'Seul le promoteur peut créer un groupe.');
  const name = cleanText(req.body?.name, 120);
  if (!name) return fail(res, 400, 'Saisissez un nom de groupe valide.');
  const result = await query(
    `INSERT INTO public.school_communication_groups
       (school_id, class_id, name, membership_seeded)
     VALUES ($1, NULL, $2, TRUE)
     RETURNING id, class_id, name, created_at`,
    [actor.schoolId, name]
  );
  const group = { ...result.rows[0], member_count: 0, unread_count: 0 };
  notifySchool(actor, 'school:content_updated', {
    type: 'group_created',
    groupId: group.id,
    updatedAt: new Date().toISOString()
  });
  return res.status(201).json({ success: true, data: group });
});

const addSchoolGroupMember = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'promoter') return fail(res, 403, 'Seul le promoteur peut ajouter des membres.');
  const groupId = req.params.groupId;
  const principalId = req.body?.principalId;
  const principalType = req.body?.principalType;
  if (!isUuid(groupId) || !isUuid(principalId) || !['student', 'parent', 'staff'].includes(principalType)) {
    return fail(res, 400, 'Groupe ou membre invalide.');
  }
  const group = await query(
    `SELECT id FROM public.school_communication_groups
     WHERE id = $1 AND school_id = $2 AND is_active = TRUE`,
    [groupId, actor.schoolId]
  );
  if (!group.rows[0]) return fail(res, 404, 'Groupe introuvable.');
  await ensureSchoolParentLinks();
  const candidate = await query(
    `SELECT id FROM (
       SELECT id FROM public.school_students
       WHERE $2 = 'student' AND id = $3 AND school_id = $1 AND COALESCE(is_active, TRUE) = TRUE
       UNION ALL
       SELECT pa.id FROM public.school_parent_accounts pa
       WHERE $2 = 'parent' AND pa.id = $3 AND pa.school_id = $1 AND COALESCE(pa.is_active, TRUE) = TRUE
         AND EXISTS (
           SELECT 1 FROM public.school_parent_students ps
           JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
           WHERE ps.parent_id = pa.id AND ps.school_id = pa.school_id AND COALESCE(s.is_active, TRUE) = TRUE
         )
       UNION ALL
       SELECT sar.id FROM public.school_account_requests sar
       WHERE $2 = 'staff' AND sar.id = $3 AND sar.school_id = $1
         AND LOWER(sar.status) IN ('approuve', 'approuvé') AND COALESCE(sar.is_active, TRUE) = TRUE
     ) eligible LIMIT 1`,
    [actor.schoolId, principalType, principalId]
  );
  if (!candidate.rows[0]) return fail(res, 404, 'Ce membre actif est introuvable dans cette école.');
  const added = await query(
    `INSERT INTO public.school_communication_group_members
       (group_id, principal_type, principal_id, added_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (group_id, principal_type, principal_id) DO NOTHING
     RETURNING group_id`,
    [groupId, principalType, principalId, actor.id]
  );
  if (!added.rows.length) return fail(res, 409, 'Cette personne fait déjà partie du groupe.');
  notifySchool(actor, 'school:content_updated', {
    type: 'group_membership_updated',
    groupId,
    updatedAt: new Date().toISOString()
  });
  return res.status(201).json({ success: true });
});

const removeSchoolGroupMember = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'promoter') return fail(res, 403, 'Seul le promoteur peut retirer des membres.');
  const { groupId, principalType, principalId } = req.params;
  if (!isUuid(groupId) || !isUuid(principalId) || !['student', 'parent', 'staff'].includes(principalType)) {
    return fail(res, 400, 'Groupe ou membre invalide.');
  }
  const result = await query(
    `DELETE FROM public.school_communication_group_members gm
     USING public.school_communication_groups g
     WHERE gm.group_id = g.id AND g.id = $1 AND g.school_id = $2 AND g.is_active = TRUE
       AND gm.principal_type = $3 AND gm.principal_id = $4
     RETURNING gm.group_id`,
    [groupId, actor.schoolId, principalType, principalId]
  );
  if (!result.rows.length) return fail(res, 404, 'Ce membre ne fait pas partie de ce groupe.');
  await socketService.revokeSchoolGroupMember(groupId, principalType, principalId, 'membership_removed');
  notifySchool(actor, 'school:content_updated', {
    type: 'group_membership_updated',
    groupId,
    updatedAt: new Date().toISOString()
  });
  return res.json({ success: true });
});

const deleteSchoolGroup = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'promoter') return fail(res, 403, 'Seul le promoteur peut supprimer un groupe.');
  const groupId = req.params.groupId;
  if (!isUuid(groupId)) return fail(res, 400, 'Identifiant de groupe invalide.');
  const result = await query(
    `WITH archived AS (
       UPDATE public.school_communication_groups
       SET is_active = FALSE, updated_at = NOW()
       WHERE id = $1 AND school_id = $2 AND is_active = TRUE
       RETURNING id
     ),
     deleted_messages AS (
       DELETE FROM public.school_group_messages m USING archived a
       WHERE m.group_id = a.id RETURNING m.id
     ),
     deleted_reads AS (
       DELETE FROM public.school_group_message_reads r USING archived a
       WHERE r.group_id = a.id RETURNING r.id
     ),
     deleted_members AS (
       DELETE FROM public.school_communication_group_members gm USING archived a
       WHERE gm.group_id = a.id RETURNING gm.group_id
     )
     SELECT id FROM archived`,
    [groupId, actor.schoolId]
  );
  if (!result.rows.length) return fail(res, 404, 'Groupe introuvable.');
  await socketService.revokeSchoolGroup(groupId, 'group_deleted');
  notifySchool(actor, 'school:content_updated', {
    type: 'group_deleted',
    groupId,
    updatedAt: new Date().toISOString()
  });
  return res.json({ success: true });
});

const getGroupMessages = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const group = await groupAccess(actor, req.params.groupId);
  if (!group) return fail(res, 403, 'Ce groupe de classe ne vous est pas accessible.');
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
  const result = await query(
    `SELECT m.id, m.sender_type, m.sender_id, m.sender_name, m.content,
            m.attachment_url, m.attachment_name, m.attachment_type, m.reply_to_id, m.created_at,
            reply.content AS reply_content, reply.sender_name AS reply_sender_name
     FROM public.school_group_messages m
     LEFT JOIN public.school_group_messages reply ON reply.id = m.reply_to_id AND reply.group_id = m.group_id
     WHERE m.school_id = $1 AND m.group_id = $2
     ORDER BY m.created_at DESC LIMIT $3`,
    [actor.schoolId, group.id, limit]
  );
  const messages = result.rows.reverse();
  if (messages.length) {
    const ids = messages.map((message) => message.id);
    const reactions = await query(
      `SELECT message_id, emoji, COUNT(*)::int AS count,
              BOOL_OR(principal_type = $3 AND principal_id = $4) AS reacted
       FROM public.school_group_message_reactions
       WHERE school_id = $1 AND group_id = $2 AND message_id = ANY($5::uuid[])
       GROUP BY message_id, emoji`,
      [actor.schoolId, group.id, actor.type, actor.id, ids]
    );
    const byMessage = new Map();
    reactions.rows.forEach((reaction) => {
      const current = byMessage.get(reaction.message_id) || [];
      current.push({ emoji: reaction.emoji, count: reaction.count, reacted: reaction.reacted });
      byMessage.set(reaction.message_id, current);
    });
    messages.forEach((message) => { message.reactions = byMessage.get(message.id) || []; });
  }
  return res.json({ success: true, data: { group, messages } });
});

const getSenderName = async (actor) => {
  if (actor.type === 'promoter') {
    const result = await query('SELECT full_name FROM public.profiles WHERE id = $1', [actor.id]);
    return result.rows[0]?.full_name || 'Promoteur';
  }
  const table = actor.type === 'student' ? 'school_students'
    : actor.type === 'parent' ? 'school_parent_accounts' : 'school_account_requests';
  const result = await query(
    `SELECT full_name FROM public.${table} WHERE id = $1 AND school_id = $2`,
    [actor.id, actor.schoolId]
  );
  return result.rows[0]?.full_name || null;
};

const sendGroupMessage = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const group = await groupAccess(actor, req.params.groupId);
  if (!group) return fail(res, 403, 'Ce groupe de classe ne vous est pas accessible.');
  const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
  const attachmentUrl = typeof req.body.attachmentUrl === 'string' ? req.body.attachmentUrl.trim() : '';
  const attachmentType = req.body.attachmentType;
  if (!content && !attachmentUrl) return fail(res, 400, 'Écrivez un message ou ajoutez une pièce jointe.');
  if (content.length > 4000) return fail(res, 400, 'Le message dépasse la limite autorisée.');
  if (attachmentUrl && (!/^https?:\/\//i.test(attachmentUrl) || !['image', 'audio', 'video', 'document'].includes(attachmentType))) {
    return fail(res, 400, 'La pièce jointe est invalide.');
  }
  if (req.body.replyToId && !isUuid(req.body.replyToId)) return fail(res, 400, 'La réponse citée est invalide.');
  if (req.body.replyToId) {
    const reply = await query(
      'SELECT id FROM public.school_group_messages WHERE id = $1 AND group_id = $2 AND school_id = $3',
      [req.body.replyToId, group.id, actor.schoolId]
    );
    if (!reply.rows.length) return fail(res, 404, 'Le message auquel vous répondez est introuvable.');
  }
  const senderName = await getSenderName(actor);
  if (!senderName) return fail(res, 403, 'Le compte d’expéditeur n’est plus actif.');
  const result = await query(
    `INSERT INTO public.school_group_messages
       (school_id, group_id, sender_type, sender_id, sender_name, content,
        attachment_url, attachment_name, attachment_type, reply_to_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, sender_type, sender_id, sender_name, content, attachment_url,
               attachment_name, attachment_type, reply_to_id, created_at`,
    [
      actor.schoolId, group.id, actor.type, actor.id, senderName, content,
      attachmentUrl || null, cleanText(req.body.attachmentName, 240), attachmentUrl ? attachmentType : null,
      req.body.replyToId || null
    ]
  );
  const message = { ...result.rows[0], reactions: [] };
  socketService.sendToSchoolGroup(group.id, 'school:group_message', { groupId: group.id, message });
  notifySchool(actor, 'school:content_updated', { type: 'group_message', id: message.id, groupId: group.id });
  return res.status(201).json({ success: true, data: message });
});

const markGroupRead = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const group = await groupAccess(actor, req.params.groupId);
  if (!group) return fail(res, 403, 'Ce groupe de classe ne vous est pas accessible.');
  const result = await query(
    `INSERT INTO public.school_group_message_reads
       (school_id, group_id, principal_type, principal_id, last_read_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (group_id, principal_type, principal_id)
     DO UPDATE SET last_read_at = NOW()
     RETURNING last_read_at`,
    [actor.schoolId, group.id, actor.type, actor.id]
  );
  const data = { groupId: group.id, principalType: actor.type, principalId: actor.id, lastReadAt: result.rows[0].last_read_at };
  socketService.sendToSchoolGroup(group.id, 'school:group_read', data);
  return res.json({ success: true, data });
});

const toggleGroupReaction = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const group = await groupAccess(actor, req.params.groupId);
  if (!group) return fail(res, 403, 'Ce groupe de classe ne vous est pas accessible.');
  const messageId = req.params.messageId;
  const emoji = cleanText(req.body.emoji, 16);
  if (!isUuid(messageId) || !emoji || /\s/.test(emoji)) return fail(res, 400, 'Réaction invalide.');
  const message = await query(
    'SELECT id FROM public.school_group_messages WHERE id = $1 AND group_id = $2 AND school_id = $3',
    [messageId, group.id, actor.schoolId]
  );
  if (!message.rows.length) return fail(res, 404, 'Message introuvable.');
  const removed = await query(
    `DELETE FROM public.school_group_message_reactions
     WHERE school_id = $5 AND group_id = $6 AND message_id = $1
       AND principal_type = $2 AND principal_id = $3 AND emoji = $4
     RETURNING id`,
    [messageId, actor.type, actor.id, emoji, actor.schoolId, group.id]
  );
  if (!removed.rows.length) {
    await query(
      `INSERT INTO public.school_group_message_reactions
         (school_id, group_id, message_id, principal_type, principal_id, emoji)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (message_id, principal_type, principal_id, emoji) DO NOTHING`,
      [actor.schoolId, group.id, messageId, actor.type, actor.id, emoji]
    );
  }
  const reactions = await query(
    `SELECT emoji, COUNT(*)::int AS count,
            BOOL_OR(principal_type = $3 AND principal_id = $4) AS reacted
     FROM public.school_group_message_reactions
     WHERE message_id = $1 AND group_id = $2
     GROUP BY emoji`,
    [messageId, group.id, actor.type, actor.id]
  );
  const data = { groupId: group.id, messageId, reactions: reactions.rows };
  socketService.sendToSchoolGroup(group.id, 'school:group_reaction', data);
  return res.json({ success: true, data: { reactions: reactions.rows } });
});

const getAnnouncements = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const result = await query(
    `SELECT a.id, a.title, a.body, a.audience, a.class_id, a.version, a.is_published, a.updated_at,
            COALESCE(r.read_version, 0) < a.version AS is_new
     FROM public.school_announcements a
     LEFT JOIN public.school_announcement_reads r
       ON r.announcement_id = a.id AND r.principal_type = $2 AND r.principal_id = $3
     WHERE a.school_id = $1 AND (a.is_published OR $2 = 'promoter')
       AND (
         $2 = 'promoter' OR a.audience = 'all'
         OR (a.audience = 'parents' AND $2 = 'parent')
         OR (a.audience = 'students' AND $2 = 'student')
         OR (a.audience = 'staff' AND $2 = 'staff')
         OR (a.audience = 'class' AND (
           ($2 = 'student' AND EXISTS (SELECT 1 FROM public.school_students s WHERE s.id = $3 AND s.school_id = $1 AND s.class_id = a.class_id))
           OR ($2 = 'parent' AND EXISTS (
             SELECT 1 FROM public.school_parent_students ps
             JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
             WHERE ps.parent_id = $3 AND ps.school_id = $1 AND s.class_id = a.class_id
           ))
           OR ($2 = 'staff' AND ($4 IN ('directeur', 'prefet')
             OR EXISTS (SELECT 1 FROM public.school_classes c WHERE c.id = a.class_id AND c.school_id = $1 AND c.staff_id = $3)))
         ))
       )
     ORDER BY a.updated_at DESC`,
    [actor.schoolId, actor.type, actor.id, actor.role]
  );
  return res.json({ success: true, data: result.rows });
});

const createAnnouncement = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  if (actor.type !== 'promoter' && (!MANAGER_ROLES.has(actor.role) || !(await hasModule(actor, 'announcements')))) {
    return fail(res, 403, 'Le module Annonces n’est pas attribué à votre compte.');
  }
  const title = cleanText(req.body.title, 180);
  const body = cleanText(req.body.body, 6000);
  const audience = ['all', 'parents', 'students', 'staff', 'class'].includes(req.body.audience) ? req.body.audience : 'all';
  const classId = req.body.classId || null;
  if (!title || !body || (audience === 'class' && !isUuid(classId))) {
    return fail(res, 400, 'Titre, contenu et classe cible valides requis.');
  }
  if (classId) {
    const classResult = await query('SELECT id FROM public.school_classes WHERE id = $1 AND school_id = $2', [classId, actor.schoolId]);
    if (!classResult.rows.length) return fail(res, 404, 'Classe introuvable dans cette école.');
  }
  const result = await query(
    `INSERT INTO public.school_announcements
       (school_id, title, body, audience, class_id, created_by_type, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, title, body, audience, class_id, version, updated_at`,
    [actor.schoolId, title, body, audience, audience === 'class' ? classId : null, actor.type, actor.id]
  );
  notifySchool(actor, 'school:content_updated', { type: 'announcement', id: result.rows[0].id });
  return res.status(201).json({ success: true, data: result.rows[0] });
});

const updateAnnouncement = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  if (actor.type !== 'promoter' && (!MANAGER_ROLES.has(actor.role) || !(await hasModule(actor, 'announcements')))) {
    return fail(res, 403, 'Le module Annonces n’est pas attribué à votre compte.');
  }
  if (!isUuid(req.params.announcementId)) return fail(res, 400, 'Annonce invalide.');
  const title = cleanText(req.body.title, 180);
  const body = cleanText(req.body.body, 6000);
  const audience = ['all', 'parents', 'students', 'staff', 'class'].includes(req.body.audience) ? req.body.audience : 'all';
  const classId = req.body.classId || null;
  if (!title || !body || (audience === 'class' && !isUuid(classId))) return fail(res, 400, 'Annonce incomplète.');
  if (classId) {
    const classResult = await query('SELECT id FROM public.school_classes WHERE id = $1 AND school_id = $2', [classId, actor.schoolId]);
    if (!classResult.rows.length) return fail(res, 404, 'Classe introuvable dans cette école.');
  }
  const result = await query(
    `UPDATE public.school_announcements
     SET title = $3, body = $4, audience = $5, class_id = $6,
         version = version + 1, updated_at = NOW()
     WHERE id = $1 AND school_id = $2
     RETURNING id, title, body, audience, class_id, version, updated_at`,
    [req.params.announcementId, actor.schoolId, title, body, audience, audience === 'class' ? classId : null]
  );
  if (!result.rows.length) return fail(res, 404, 'Annonce introuvable.');
  notifySchool(actor, 'school:content_updated', { type: 'announcement', id: result.rows[0].id });
  return res.json({ success: true, data: result.rows[0] });
});

const markAnnouncementRead = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  if (!isUuid(req.params.announcementId)) return fail(res, 400, 'Annonce invalide.');
  const result = await query(
    `INSERT INTO public.school_announcement_reads (announcement_id, principal_type, principal_id, read_version)
     SELECT id, $2, $3, version FROM public.school_announcements
     WHERE id = $1 AND school_id = $4 AND is_published = TRUE
     ON CONFLICT (announcement_id, principal_type, principal_id)
     DO UPDATE SET read_version = EXCLUDED.read_version, read_at = NOW()
     RETURNING announcement_id`,
    [req.params.announcementId, actor.type, actor.id, actor.schoolId]
  );
  if (!result.rows.length) return fail(res, 404, 'Annonce introuvable.');
  return res.json({ success: true });
});

const getMeetings = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const result = await query(
    `SELECT id, title, description, location, audience, class_id, starts_at, ends_at, status, created_at
     FROM public.school_meetings
     WHERE school_id = $1 AND ($2 = 'promoter' OR status = 'scheduled')
       AND (
         $2 = 'promoter' OR audience = 'all'
         OR (audience = 'parents' AND $2 = 'parent')
         OR (audience = 'students' AND $2 = 'student')
         OR (audience = 'staff' AND $2 = 'staff')
         OR (audience = 'class' AND (
           ($2 = 'student' AND EXISTS (SELECT 1 FROM public.school_students s WHERE s.id = $3 AND s.school_id = $1 AND s.class_id = school_meetings.class_id))
           OR ($2 = 'parent' AND EXISTS (
             SELECT 1 FROM public.school_parent_students ps JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
             WHERE ps.parent_id = $3 AND ps.school_id = $1 AND s.class_id = school_meetings.class_id
           ))
           OR ($2 = 'staff' AND ($4 IN ('directeur', 'prefet')
             OR EXISTS (SELECT 1 FROM public.school_classes c WHERE c.id = school_meetings.class_id AND c.school_id = $1 AND c.staff_id = $3)))
         ))
       )
     ORDER BY starts_at`,
    [actor.schoolId, actor.type, actor.id, actor.role]
  );
  return res.json({ success: true, data: result.rows });
});

const createMeeting = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  if (actor.type !== 'promoter' && (!MANAGER_ROLES.has(actor.role) || !(await hasModule(actor, 'meetings')))) {
    return fail(res, 403, 'Le module Réunions n’est pas attribué à votre compte.');
  }
  const title = cleanText(req.body.title, 180);
  const startsAt = new Date(req.body.startsAt);
  const endsAt = new Date(req.body.endsAt);
  const audience = ['all', 'parents', 'students', 'staff', 'class'].includes(req.body.audience) ? req.body.audience : 'all';
  const classId = req.body.classId || null;
  if (!title || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt ||
      (audience === 'class' && !isUuid(classId))) {
    return fail(res, 400, 'Titre, horaires et classe cible valides requis.');
  }
  if (classId) {
    const classResult = await query('SELECT id FROM public.school_classes WHERE id = $1 AND school_id = $2', [classId, actor.schoolId]);
    if (!classResult.rows.length) return fail(res, 404, 'Classe introuvable dans cette école.');
  }
  const result = await query(
    `INSERT INTO public.school_meetings
       (school_id, title, description, location, audience, class_id, starts_at, ends_at, created_by_type, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id, title, description, location, audience, class_id, starts_at, ends_at, status`,
    [
      actor.schoolId, title, cleanText(req.body.description, 2000), cleanText(req.body.location, 240),
      audience, audience === 'class' ? classId : null, startsAt.toISOString(), endsAt.toISOString(), actor.type, actor.id
    ]
  );
  notifySchool(actor, 'school:content_updated', { type: 'meeting', id: result.rows[0].id });
  return res.status(201).json({ success: true, data: result.rows[0] });
});

const cancelMeeting = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  if (actor.type !== 'promoter' && (!MANAGER_ROLES.has(actor.role) || !(await hasModule(actor, 'meetings')))) {
    return fail(res, 403, 'Le module Réunions n’est pas attribué à votre compte.');
  }
  if (!isUuid(req.params.meetingId)) return fail(res, 400, 'Réunion invalide.');
  const result = await query(
    `UPDATE public.school_meetings SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1 AND school_id = $2 AND status = 'scheduled' RETURNING id`,
    [req.params.meetingId, actor.schoolId]
  );
  if (!result.rows.length) return fail(res, 404, 'Réunion introuvable ou déjà annulée.');
  notifySchool(actor, 'school:content_updated', { type: 'meeting', id: result.rows[0].id });
  return res.json({ success: true });
});

const getRegulation = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const result = await query(
    `SELECT r.id, r.title, r.content, r.version, r.updated_at,
            COALESCE(reads.read_version, 0) < r.version AS is_new
     FROM public.school_regulations r
     LEFT JOIN public.school_regulation_reads reads
       ON reads.school_id = r.school_id AND reads.principal_type = $2 AND reads.principal_id = $3
     WHERE r.school_id = $1`,
    [actor.schoolId, actor.type, actor.id]
  );
  return res.json({ success: true, data: result.rows[0] || null });
});

const saveRegulation = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'promoter') return fail(res, 403, 'Seul le promoteur peut modifier le règlement intérieur.');
  const title = cleanText(req.body.title, 180);
  const content = cleanText(req.body.content, 20000);
  if (!title || !content) return fail(res, 400, 'Titre et contenu du règlement requis.');
  const result = await query(
    `INSERT INTO public.school_regulations (school_id, title, content, updated_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (school_id) DO UPDATE
     SET title = EXCLUDED.title, content = EXCLUDED.content,
         version = school_regulations.version + 1, updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING id, title, content, version, updated_at`,
    [actor.schoolId, title, content, actor.id]
  );
  notifySchool(actor, 'school:content_updated', { type: 'regulation', version: result.rows[0].version });
  return res.json({ success: true, data: result.rows[0] });
});

const deleteRegulation = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor || actor.type !== 'promoter') {
    return fail(res, 403, 'Seul le promoteur peut supprimer le règlement intérieur.');
  }
  const result = await query(
    `WITH deleted_regulation AS (
       DELETE FROM public.school_regulations
       WHERE school_id = $1
       RETURNING id, school_id
     ),
     deleted_reads AS (
       DELETE FROM public.school_regulation_reads reads
       USING deleted_regulation
       WHERE reads.school_id = deleted_regulation.school_id
     )
     SELECT id FROM deleted_regulation`,
    [actor.schoolId]
  );
  if (!result.rows.length) return fail(res, 404, 'Aucun règlement intérieur à supprimer.');
  notifySchool(actor, 'school:content_updated', {
    type: 'regulation',
    id: result.rows[0].id,
    action: 'deleted'
  });
  return res.json({ success: true });
});

const markRegulationRead = asyncHandler(async (req, res) => {
  await ensureSchoolCommunitySchema();
  const actor = await getActor(req);
  if (!actor) return fail(res, 403, 'École approuvée introuvable pour ce compte.');
  const result = await query(
    `INSERT INTO public.school_regulation_reads (school_id, principal_type, principal_id, read_version)
     SELECT school_id, $2, $3, version FROM public.school_regulations WHERE school_id = $1
     ON CONFLICT (school_id, principal_type, principal_id)
     DO UPDATE SET read_version = EXCLUDED.read_version, read_at = NOW()
     RETURNING school_id`,
    [actor.schoolId, actor.type, actor.id]
  );
  if (!result.rows.length) return fail(res, 404, 'Aucun règlement intérieur publié.');
  return res.json({ success: true });
});

module.exports = {
  ensureSchoolCommunitySchema,
  getSchoolCommunity,
  createSchoolGroup,
  getSchoolGroupMembers,
  addSchoolGroupMember,
  removeSchoolGroupMember,
  deleteSchoolGroup,
  getGroupMessages,
  sendGroupMessage,
  markGroupRead,
  toggleGroupReaction,
  getAnnouncements,
  createAnnouncement,
  updateAnnouncement,
  markAnnouncementRead,
  getMeetings,
  createMeeting,
  cancelMeeting,
  getRegulation,
  saveRegulation,
  deleteRegulation,
  markRegulationRead,
  groupAccess
};
