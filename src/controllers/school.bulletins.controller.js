const crypto = require('crypto');
const { query, pool } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');
const socketService = require('../services/socket.service');

const STAFF_ROLES = ['directeur', 'prefet', 'enseignant', 'professeur'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_CONFIG = Object.freeze({
  countryCode: null,
  countryName: null,
  programName: null,
  curriculumName: null,
  academicYear: null,
  gradeScale: { minimum: 0, maximum: 100, label: 'Score' },
  labels: {
    student: 'Student',
    school: 'School',
    academicYear: 'Academic year',
    period: 'Period',
    course: 'Course',
    assessment: 'Assessment',
    score: 'Score',
    average: 'Average (%)',
    attendance: 'Attendance',
    present: 'Present',
    absent: 'Absent',
    excused: 'Excused',
    late: 'Late'
  },
  template: { type: 'neutral', title: 'Student learning record', subtitle: '', footer: '' }
});

const fail = (res, status, error) => res.status(status).json({ success: false, error });
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const cleanOptionalText = (value, maxLength, field) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim().length > maxLength) {
    throw new Error(`${field} must be a string of at most ${maxLength} characters.`);
  }
  return value.trim() || null;
};

const isValidDate = (value) => {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

const isValidUuid = (value) => typeof value === 'string' && UUID.test(value);

const toNumber = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

const normalizeConfig = (row) => row ? ({
  countryCode: row.country_code,
  countryName: row.country_name,
  programName: row.program_name,
  curriculumName: row.curriculum_name,
  academicYear: row.academic_year,
  gradeScale: row.grade_scale || DEFAULT_CONFIG.gradeScale,
  labels: row.labels || DEFAULT_CONFIG.labels,
  template: row.template || DEFAULT_CONFIG.template
}) : { ...DEFAULT_CONFIG };

const getSchool = async (req, executor = query) => {
  if (req.schoolSession?.schoolId) {
    if (!isValidUuid(req.schoolSession.schoolId)) return null;
    const result = await executor(
      `SELECT id, user_id, school_name, school_email, school_phone, school_address, school_type, description
       FROM public.school_requests
       WHERE id = $1 AND LOWER(status) IN ('approuve', 'approuvé')`,
      [req.schoolSession.schoolId]
    );
    return result.rows[0] || null;
  }
  if (!isValidUuid(req.userId)) return null;
  const result = await executor(
    `SELECT id, user_id, school_name, school_email, school_phone, school_address, school_type, description
     FROM public.school_requests
     WHERE user_id = $1 AND LOWER(status) IN ('approuve', 'approuvé')
     ORDER BY created_at DESC LIMIT 1`,
    [req.userId]
  );
  return result.rows[0] || null;
};

const isStaff = (req) => {
  if (!req.schoolSession) return isValidUuid(req.userId);
  return req.schoolSession.principalType === 'staff'
    && STAFF_ROLES.includes(req.schoolSession.role);
};

const isSchoolAdmin = (req) => !req.schoolSession
  ? isValidUuid(req.userId)
  : req.schoolSession.principalType === 'staff' && req.schoolSession.role === 'directeur';

const requireStaff = (req, res) => {
  if (!req.schoolSession && !isValidUuid(req.userId)) {
    fail(res, 401, 'Authentication is required.');
    return false;
  }
  if (!isStaff(req)) {
    fail(res, 403, 'This action is available to authorized school staff only.');
    return false;
  }
  return true;
};

const requireSchoolAdmin = (req, res) => {
  if (!req.schoolSession && !isValidUuid(req.userId)) {
    fail(res, 401, 'Authentication is required.');
    return false;
  }
  if (!isSchoolAdmin(req)) {
    fail(res, 403, 'Only a school director or owner may perform this action.');
    return false;
  }
  return true;
};

const getOwnStudentId = async (req, school, executor = query) => {
  const session = req.schoolSession;
  if (session?.principalType === 'student' && isValidUuid(session.principalId)) {
    return session.principalId;
  }
  if (session?.principalType === 'parent' && isValidUuid(session.principalId)) {
    const requestedStudentId = req.query.studentId || null;
    if (requestedStudentId && !isValidUuid(requestedStudentId)) return null;
    const result = await executor(
      `SELECT ps.student_id
       FROM public.school_parent_accounts pa
       JOIN public.school_parent_students ps
         ON ps.parent_id = pa.id AND ps.school_id = pa.school_id
       JOIN public.school_students s
         ON s.id = ps.student_id AND s.school_id = ps.school_id
       WHERE pa.id = $1 AND pa.school_id = $2 AND pa.is_active = TRUE
         AND COALESCE(s.is_active, TRUE) = TRUE
         AND ($3::uuid IS NULL OR ps.student_id = $3::uuid)
       ORDER BY CASE WHEN ps.student_id = pa.student_id THEN 0 ELSE 1 END
       LIMIT 1`,
      [session.principalId, school.id, requestedStudentId]
    );
    return result.rows[0]?.student_id || null;
  }
  if (isValidUuid(req.userId)) {
    const result = await executor(
      `SELECT id FROM public.school_students
       WHERE school_id = $1 AND profile_id = $2 AND COALESCE(is_active, TRUE) = TRUE`,
      [school.id, req.userId]
    );
    return result.rows[0]?.id || null;
  }
  return null;
};

const getBulletinConfiguration = asyncHandler(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const school = await getSchool(req);
  if (!school) return fail(res, 404, 'Approved school not found.');
  const result = await query(
    'SELECT * FROM public.school_bulletin_configs WHERE school_id = $1',
    [school.id]
  );
  res.json({
    success: true,
    data: {
      schoolId: school.id,
      schoolName: school.school_name,
      ...normalizeConfig(result.rows[0]),
      defaultsApplied: result.rows.length === 0,
      standardNotice: 'Defaults are neutral and editable; they do not represent any country-specific legal standard.'
    }
  });
});

const updateBulletinConfiguration = asyncHandler(async (req, res) => {
  if (!requireSchoolAdmin(req, res)) return;
  const school = await getSchool(req);
  if (!school) return fail(res, 404, 'Approved school not found.');
  const body = req.body || {};
  const allowedFields = ['countryCode', 'countryName', 'programName', 'curriculumName', 'academicYear', 'gradeScale', 'labels', 'template'];
  if (!isPlainObject(body) || Object.keys(body).length === 0
    || Object.keys(body).some((key) => !allowedFields.includes(key))) {
    return fail(res, 400, 'Configuration must contain only supported fields.');
  }

  const existing = await query(
    'SELECT * FROM public.school_bulletin_configs WHERE school_id = $1',
    [school.id]
  );
  const current = normalizeConfig(existing.rows[0]);
  const next = { ...current };
  try {
    for (const [field, maxLength] of [
      ['countryCode', 32],
      ['countryName', 120],
      ['programName', 160],
      ['curriculumName', 160],
      ['academicYear', 80]
    ]) {
      if (hasOwn(body, field)) {
        next[field] = cleanOptionalText(body[field], maxLength, field);
        if (field === 'countryCode' && next[field] && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(next[field])) {
          return fail(res, 400, 'countryCode must be an ISO-style or custom alphanumeric code.');
        }
      }
    }

    if (hasOwn(body, 'gradeScale')) {
      const scale = body.gradeScale;
      if (!isPlainObject(scale) || scale.minimum === '' || scale.minimum === null
        || scale.maximum === '' || scale.maximum === null
        || !Number.isFinite(Number(scale.minimum)) || !Number.isFinite(Number(scale.maximum))
        || Number(scale.maximum) <= Number(scale.minimum)) {
        return fail(res, 400, 'gradeScale requires numeric minimum and maximum values, with maximum greater than minimum.');
      }
      next.gradeScale = {
        minimum: Number(scale.minimum),
        maximum: Number(scale.maximum),
        label: cleanOptionalText(scale.label || 'Score', 80, 'gradeScale.label')
      };
    }
    for (const field of ['labels', 'template']) {
      if (hasOwn(body, field)) {
        if (!isPlainObject(body[field]) || JSON.stringify(body[field]).length > 10000) {
          return fail(res, 400, `${field} must be a JSON object no larger than 10 KB.`);
        }
        for (const [key, value] of Object.entries(body[field])) {
          if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(key) || typeof value !== 'string' || value.length > 240) {
            return fail(res, 400, `${field} values must be short text labels.`);
          }
        }
        next[field] = body[field];
      }
    }
  } catch (error) {
    return fail(res, 400, error.message);
  }

  const result = await query(
    `INSERT INTO public.school_bulletin_configs
       (school_id, country_code, country_name, program_name, curriculum_name, academic_year,
        grade_scale, labels, template, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, NOW())
     ON CONFLICT (school_id) DO UPDATE SET
       country_code = EXCLUDED.country_code, country_name = EXCLUDED.country_name,
       program_name = EXCLUDED.program_name, curriculum_name = EXCLUDED.curriculum_name,
       academic_year = EXCLUDED.academic_year, grade_scale = EXCLUDED.grade_scale,
       labels = EXCLUDED.labels, template = EXCLUDED.template, updated_by = EXCLUDED.updated_by,
       updated_at = NOW()
     RETURNING *`,
    [
      school.id, next.countryCode, next.countryName, next.programName, next.curriculumName,
      next.academicYear, JSON.stringify(next.gradeScale), JSON.stringify(next.labels),
      JSON.stringify(next.template), req.userId || null
    ]
  );
  res.json({ success: true, data: normalizeConfig(result.rows[0]) });
});

const listBulletinEligibleStudents = asyncHandler(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const school = await getSchool(req);
  if (!school) return fail(res, 404, 'Approved school not found.');
  const { classId } = req.query || {};
  if (classId && !isValidUuid(classId)) return fail(res, 400, 'classId must be a valid UUID.');
  const assignedStaffId = ['enseignant', 'professeur'].includes(req.schoolSession?.role)
    ? req.schoolSession.principalId
    : null;
  const result = await query(
    `SELECT s.id, s.full_name, s.first_name, s.last_name, s.gender, s.birth_date,
            s.class_id, c.name AS class_name, c.level AS class_level,
            (SELECT COUNT(*)::int
             FROM public.school_grades g
             JOIN public.school_evaluations e ON e.id = g.evaluation_id AND e.school_id = $1
             WHERE g.student_id = s.id AND e.is_published = TRUE
               AND COALESCE(g.is_approved, TRUE) = TRUE) AS published_grades_count
     FROM public.school_students s
     LEFT JOIN public.school_classes c ON c.id = s.class_id AND c.school_id = s.school_id
     WHERE s.school_id = $1 AND COALESCE(s.is_active, TRUE) = TRUE
       AND ($2::uuid IS NULL OR s.class_id = $2)
       AND ($3::uuid IS NULL OR s.class_id IN (
         SELECT assigned.id FROM public.school_classes assigned
         WHERE assigned.school_id = $1 AND assigned.staff_id = $3
       ))
     ORDER BY COALESCE(s.full_name, s.first_name, '') ASC, s.id ASC`,
    [school.id, classId || null, assignedStaffId]
  );
  res.json({ success: true, data: result.rows });
});

const getStudentRecord = async (executor, schoolId, studentId, lock = false) => {
  const result = await executor(
    `SELECT s.id, s.full_name, s.first_name, s.last_name, s.gender, s.birth_date,
            s.class_id, c.name AS class_name, c.level AS class_level,
            sr.id AS school_id, sr.school_name, sr.school_email, sr.school_phone,
            sr.school_address, sr.school_type, sr.description AS school_description
     FROM public.school_students s
     JOIN public.school_requests sr ON sr.id = s.school_id
     LEFT JOIN public.school_classes c ON c.id = s.class_id AND c.school_id = s.school_id
     WHERE s.id = $1 AND s.school_id = $2 AND COALESCE(s.is_active, TRUE) = TRUE${lock ? ' FOR UPDATE OF s' : ''}`,
    [studentId, schoolId]
  );
  return result.rows[0] || null;
};

const mayAccessStudent = async (req, school, student, executor = query) => {
  if (!req.schoolSession || !['enseignant', 'professeur'].includes(req.schoolSession.role)) return true;
  if (!isValidUuid(req.schoolSession.principalId)) return false;
  const result = await executor(
    `SELECT 1 FROM public.school_classes
     WHERE id = $1 AND school_id = $2 AND staff_id = $3`,
    [student.class_id, school.id, req.schoolSession.principalId]
  );
  return result.rows.length > 0;
};

const buildBulletinContent = (student, config, grades, attendanceRows, period, academicYear) => {
  const normalizedGrades = grades.map((grade) => {
    const score = toNumber(grade.score);
    const maxScore = toNumber(grade.max_score);
    return {
      evaluationId: grade.evaluation_id,
      title: grade.title,
      type: grade.type,
      subject: grade.subject_name,
      date: grade.evaluation_date,
      score,
      maxScore,
      normalizedPercent: score !== null && maxScore !== null && maxScore > 0
        ? Number(((score / maxScore) * 100).toFixed(2))
        : null,
      comment: grade.comment || null
    };
  });
  const validGrades = normalizedGrades.filter((grade) => grade.score !== null && grade.maxScore > 0);
  const totalScore = validGrades.reduce((sum, grade) => sum + grade.score, 0);
  const totalMaxScore = validGrades.reduce((sum, grade) => sum + grade.maxScore, 0);
  const attendance = { present: 0, absent: 0, excused: 0, late: 0, unclassified: 0 };
  for (const row of attendanceRows) {
    const status = String(row.status || '').trim().toLowerCase();
    if (['present', 'présent', 'presente', 'présente', 'present(e)'].includes(status)) attendance.present += 1;
    else if (['absent', 'absente'].includes(status)) attendance.absent += 1;
    else if (['excused', 'justified', 'justifie', 'justifié', 'excused_absence'].includes(status)) attendance.excused += 1;
    else if (['late', 'tardy', 'retard'].includes(status)) attendance.late += 1;
    else attendance.unclassified += 1;
  }
  const attendanceDenominator = attendance.present + attendance.absent + attendance.late;
  const studentName = student.full_name
    || [student.first_name, student.last_name].filter(Boolean).join(' ')
    || null;
  return {
    schemaVersion: 1,
    template: config.template,
    labels: config.labels,
    configuration: {
      countryCode: config.countryCode,
      countryName: config.countryName,
      programName: config.programName,
      curriculumName: config.curriculumName,
      gradeScale: config.gradeScale,
      standardNotice: 'School-configured presentation; no country-specific legal grading standard is asserted.'
    },
    school: {
      id: student.school_id,
      name: student.school_name,
      email: student.school_email,
      phone: student.school_phone,
      address: student.school_address,
      type: student.school_type,
      description: student.school_description
    },
    student: {
      id: student.id,
      fullName: studentName,
      gender: student.gender,
      birthDate: student.birth_date,
      classId: student.class_id,
      className: student.class_name,
      classLevel: student.class_level
    },
    academicYear,
    period,
    grades: normalizedGrades,
    gradeSummary: {
      evaluationCount: normalizedGrades.length,
      validScoreCount: validGrades.length,
      totalScore: Number(totalScore.toFixed(2)),
      totalMaxScore: Number(totalMaxScore.toFixed(2)),
      averagePercent: totalMaxScore > 0 ? Number(((totalScore / totalMaxScore) * 100).toFixed(2)) : null
    },
    attendance: {
      periodStart: period.startDate,
      periodEnd: period.endDate,
      recordedCount: attendanceRows.length,
      ...attendance,
      records: attendanceRows.map((row) => ({
        date: row.date,
        status: row.status,
        reason: row.reason || null
      })),
      attendanceRatePercent: attendanceDenominator > 0
        ? Number((((attendance.present + attendance.late) / attendanceDenominator) * 100).toFixed(2))
        : null,
      rateBasis: 'present plus late, divided by present, absent and late; excused and unclassified records are excluded.'
    }
  };
};

const validatePeriod = (body, res) => {
  const period = body.period;
  if (!isPlainObject(period) || !isValidDate(period.startDate) || !isValidDate(period.endDate)) {
    fail(res, 400, 'period.startDate and period.endDate must be valid YYYY-MM-DD dates.');
    return null;
  }
  if (period.startDate > period.endDate) {
    fail(res, 400, 'period.startDate must be on or before period.endDate.');
    return null;
  }
  return { startDate: period.startDate, endDate: period.endDate };
};

const generateStudentBulletin = asyncHandler(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const body = req.body || {};
  if (!isPlainObject(body) || Object.keys(body).some((key) => !['studentId', 'period', 'academicYear'].includes(key))) {
    return fail(res, 400, 'Bulletin request must contain only studentId, period and academicYear.');
  }
  const studentId = body.studentId;
  if (!isValidUuid(studentId)) return fail(res, 400, 'studentId must be a valid UUID.');
  const period = validatePeriod(body, res);
  if (!period) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const school = await getSchool(req, client.query.bind(client));
    if (!school) {
      await client.query('ROLLBACK');
      return fail(res, 404, 'Approved school not found.');
    }
    const student = await getStudentRecord(client.query.bind(client), school.id, studentId, true);
    if (!student) {
      await client.query('ROLLBACK');
      return fail(res, 404, 'Active student not found in this school.');
    }
    if (!(await mayAccessStudent(req, school, student, client.query.bind(client)))) {
      await client.query('ROLLBACK');
      return fail(res, 403, 'This student is outside your assigned classes.');
    }
    const configResult = await client.query(
      'SELECT * FROM public.school_bulletin_configs WHERE school_id = $1',
      [school.id]
    );
    const config = normalizeConfig(configResult.rows[0]);
    let academicYear;
    try {
      academicYear = cleanOptionalText(
        body.academicYear || config.academicYear || 'Unspecified',
        80,
        'academicYear'
      );
    } catch (error) {
      await client.query('ROLLBACK');
      return fail(res, 400, error.message);
    }
    if (!academicYear) {
      await client.query('ROLLBACK');
      return fail(res, 400, 'academicYear cannot be empty.');
    }
    const existing = await client.query(
      `SELECT id, status FROM public.school_bulletins
       WHERE school_id = $1 AND student_id = $2 AND academic_year = $3
         AND period_start = $4::date AND period_end = $5::date FOR UPDATE`,
      [school.id, studentId, academicYear, period.startDate, period.endDate]
    );
    if (existing.rows[0]?.status === 'published') {
      await client.query('ROLLBACK');
      return fail(res, 409, 'This bulletin is already published and cannot be regenerated.');
    }

    const gradeResult = await client.query(
      `SELECT g.score, g.comment, e.id AS evaluation_id, e.title, e.type, e.max_score,
              e.evaluation_date, sub.name AS subject_name
       FROM public.school_grades g
       JOIN public.school_evaluations e ON e.id = g.evaluation_id
       LEFT JOIN public.school_subjects sub ON sub.id = e.subject_id AND sub.school_id = e.school_id
       WHERE g.student_id = $1 AND e.school_id = $2 AND e.is_published = TRUE
         AND COALESCE(g.is_approved, TRUE) = TRUE
         AND e.evaluation_date BETWEEN $3::date AND $4::date
         AND (e.class_id IS NULL OR e.class_id = $5)
       ORDER BY e.evaluation_date ASC, sub.name ASC, e.title ASC`,
      [studentId, school.id, period.startDate, period.endDate, student.class_id]
    );
    const attendanceResult = await client.query(
      `SELECT date, status, reason FROM public.school_attendance
       WHERE school_id = $1 AND student_id = $2
         AND date BETWEEN $3::date AND $4::date
       ORDER BY date ASC`,
      [school.id, studentId, period.startDate, period.endDate]
    );
    const content = buildBulletinContent(
      student,
      config,
      gradeResult.rows,
      attendanceResult.rows,
      period,
      academicYear
    );
    const result = await client.query(
      `INSERT INTO public.school_bulletins
         (school_id, student_id, academic_year, period_start, period_end, status, content,
          generated_by, generated_at, updated_at)
       VALUES ($1, $2, $3, $4::date, $5::date, 'draft', $6::jsonb, $7, NOW(), NOW())
       ON CONFLICT (school_id, student_id, academic_year, period_start, period_end)
       DO UPDATE SET content = EXCLUDED.content, status = 'draft', generated_by = EXCLUDED.generated_by,
                     generated_at = NOW(), updated_at = NOW(), published_by = NULL, published_at = NULL
       WHERE public.school_bulletins.status = 'draft'
       RETURNING id, school_id, student_id, academic_year, period_start, period_end, status, content, generated_at`,
      [
        school.id, studentId, academicYear, period.startDate, period.endDate,
        JSON.stringify(content), req.userId || null
      ]
    );
    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return fail(res, 409, 'This bulletin was published while it was being generated.');
    }
    await client.query('COMMIT');
    return res.status(201).json({ success: true, data: result.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

const publishStudentBulletin = asyncHandler(async (req, res) => {
  if (!requireSchoolAdmin(req, res)) return;
  const bulletinId = req.params?.bulletinId;
  if (!isValidUuid(bulletinId)) return fail(res, 400, 'bulletinId must be a valid UUID.');
  const school = await getSchool(req);
  if (!school) return fail(res, 404, 'Approved school not found.');
  const result = await query(
    `UPDATE public.school_bulletins
     SET status = 'published', published_by = $1, published_at = COALESCE(published_at, NOW()), updated_at = NOW()
     WHERE id = $2 AND school_id = $3 AND status IN ('draft', 'published')
     RETURNING id, school_id, student_id, academic_year, period_start, period_end, status, content, published_at`,
    [req.userId || null, bulletinId, school.id]
  );
  if (result.rows.length === 0) return fail(res, 404, 'Draft bulletin not found in this school.');
  socketService.broadcastSchool(school.id, 'school:portal_updated', {
    type: 'bulletin',
    id: result.rows[0].id,
    studentId: result.rows[0].student_id,
    published: true,
    updatedAt: new Date().toISOString()
  });
  res.json({ success: true, data: result.rows[0] });
});

const getMyPublishedBulletins = asyncHandler(async (req, res) => {
  const school = await getSchool(req);
  if (!school) return fail(res, 404, 'Approved school not found.');
  const studentId = await getOwnStudentId(req, school);
  if (!studentId) return fail(res, 403, 'No active student record is linked to this account.');
  const result = await query(
    `SELECT id, school_id, student_id, academic_year, period_start, period_end,
            status, content, generated_at, published_at
     FROM public.school_bulletins
     WHERE school_id = $1 AND student_id = $2 AND status = 'published'
     ORDER BY period_end DESC, published_at DESC`,
    [school.id, studentId]
  );
  res.json({ success: true, data: result.rows });
});

const issueSchoolCertificate = asyncHandler(async (req, res) => {
  if (!requireSchoolAdmin(req, res)) return;
  const body = req.body || {};
  if (!isPlainObject(body)
    || Object.keys(body).some((key) => !['studentId', 'certificateType', 'title', 'academicYear', 'issuedAt', 'description'].includes(key))) {
    return fail(res, 400, 'Certificate request contains unsupported fields.');
  }
  if (!isValidUuid(body.studentId)) return fail(res, 400, 'studentId must be a valid UUID.');
  let certificateType;
  let title;
  let academicYear;
  let description;
  try {
    certificateType = cleanOptionalText(body.certificateType, 80, 'certificateType');
    title = cleanOptionalText(body.title || certificateType, 160, 'title');
    academicYear = cleanOptionalText(body.academicYear, 80, 'academicYear');
    description = cleanOptionalText(body.description, 500, 'description');
  } catch (error) {
    return fail(res, 400, error.message);
  }
  if (!certificateType || !title) return fail(res, 400, 'certificateType is required.');
  if (body.issuedAt !== undefined && !isValidDate(body.issuedAt)) {
    return fail(res, 400, 'issuedAt must be a valid YYYY-MM-DD date.');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const school = await getSchool(req, client.query.bind(client));
    if (!school) {
      await client.query('ROLLBACK');
      return fail(res, 404, 'Approved school not found.');
    }
    const student = await getStudentRecord(client.query.bind(client), school.id, body.studentId, true);
    if (!student) {
      await client.query('ROLLBACK');
      return fail(res, 404, 'Active student not found in this school.');
    }
    const configResult = await client.query(
      'SELECT * FROM public.school_bulletin_configs WHERE school_id = $1',
      [school.id]
    );
    const config = normalizeConfig(configResult.rows[0]);
    const resolvedAcademicYear = academicYear || config.academicYear;
    const certificateContent = {
      template: config.template,
      labels: config.labels,
      configuration: {
        countryCode: config.countryCode,
        countryName: config.countryName,
        programName: config.programName,
        curriculumName: config.curriculumName,
        standardNotice: 'School-issued record; no country-specific legal certificate standard is asserted.'
      },
      school: {
        id: student.school_id,
        name: student.school_name,
        email: student.school_email,
        phone: student.school_phone,
        address: student.school_address,
        type: student.school_type
      },
      student: {
        id: student.id,
        fullName: student.full_name || [student.first_name, student.last_name].filter(Boolean).join(' '),
        gender: student.gender,
        birthDate: student.birth_date,
        className: student.class_name,
        classLevel: student.class_level
      },
      certificateType,
      title,
      academicYear: resolvedAcademicYear,
      issuedAt: body.issuedAt || new Date().toISOString().slice(0, 10),
      description: description || ''
    };
    let certificate;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const verificationReference = `SCH-${crypto.randomBytes(9).toString('hex').toUpperCase()}`;
      const result = await client.query(
        `INSERT INTO public.school_certificates
           (school_id, student_id, certificate_type, title, academic_year, issued_at,
            verification_reference, content, issued_by)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8::jsonb, $9)
         ON CONFLICT (verification_reference) DO NOTHING
         RETURNING id, school_id, student_id, certificate_type, title, academic_year,
                   issued_at, verification_reference, content, created_at`,
        [
          school.id, student.id, certificateType, title, resolvedAcademicYear,
          certificateContent.issuedAt, verificationReference, JSON.stringify(certificateContent),
          req.userId || null
        ]
      );
      if (result.rows.length > 0) {
        certificate = result.rows[0];
        break;
      }
    }
    if (!certificate) {
      await client.query('ROLLBACK');
      return fail(res, 503, 'Could not allocate a unique certificate verification reference.');
    }
    await client.query('COMMIT');
    socketService.broadcastSchool(school.id, 'school:portal_updated', {
      type: 'certificate',
      id: certificate.id,
      studentId: student.id,
      updatedAt: new Date().toISOString()
    });
    return res.status(201).json({ success: true, data: certificate });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
});

const listSchoolCertificates = asyncHandler(async (req, res) => {
  if (!requireStaff(req, res)) return;
  const school = await getSchool(req);
  if (!school) return fail(res, 404, 'Approved school not found.');
  const result = await query(
    `SELECT id, school_id, student_id, certificate_type, title, academic_year,
            issued_at, verification_reference, content, created_at
     FROM public.school_certificates
     WHERE school_id = $1 ORDER BY issued_at DESC, created_at DESC`,
    [school.id]
  );
  res.json({ success: true, data: result.rows });
});

const getMySchoolCertificates = asyncHandler(async (req, res) => {
  const school = await getSchool(req);
  if (!school) return fail(res, 404, 'Approved school not found.');
  const studentId = await getOwnStudentId(req, school);
  if (!studentId) return fail(res, 403, 'No active student record is linked to this account.');
  const result = await query(
    `SELECT id, school_id, student_id, certificate_type, title, academic_year,
            issued_at, verification_reference, content, created_at
     FROM public.school_certificates
     WHERE school_id = $1 AND student_id = $2
     ORDER BY issued_at DESC, created_at DESC`,
    [school.id, studentId]
  );
  res.json({ success: true, data: result.rows });
});

module.exports = {
  getBulletinConfiguration,
  updateBulletinConfiguration,
  listBulletinEligibleStudents,
  generateStudentBulletin,
  publishStudentBulletin,
  getMyPublishedBulletins,
  issueSchoolCertificate,
  listSchoolCertificates,
  getMySchoolCertificates,
  buildBulletinContent
};
