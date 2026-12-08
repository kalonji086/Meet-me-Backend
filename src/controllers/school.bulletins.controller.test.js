jest.mock('../config/db', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../services/socket.service', () => ({
  broadcastSchool: jest.fn()
}));

const crypto = require('crypto');
const { query, pool } = require('../config/db');
const {
  getMyPublishedBulletins,
  listBulletinEligibleStudents,
  generateStudentBulletin,
  issueSchoolCertificate
} = require('./school.bulletins.controller');

const schoolId = 'c8307a17-b04d-4fed-95b4-9f125f08005f';
const studentId = '009dc135-3074-4f71-9e57-b933bb5e79e2';
const userId = '4c4fc61a-5969-45f2-8a08-11ced6e004fc';
const bulletinId = '8e3f7de8-990d-4940-aa8e-165032c05be3';

const response = () => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
};

const approvedSchool = {
  id: schoolId,
  school_name: 'Actual School',
  school_email: 'school@example.test',
  school_phone: '+1 555 0100',
  school_address: '1 Main Street',
  school_type: 'Secondary'
};

const setupClient = (results) => {
  const client = { query: jest.fn(), release: jest.fn() };
  results.forEach((result) => client.query.mockResolvedValueOnce(result));
  pool.connect.mockResolvedValue(client);
  return client;
};

describe('school bulletin and certificate data APIs', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('limits student bulletin reads to the authenticated student record and published rows', async () => {
    query
      .mockResolvedValueOnce({ rows: [approvedSchool] })
      .mockResolvedValueOnce({ rows: [{ id: bulletinId, status: 'published' }] });
    const req = {
      schoolSession: { schoolId, principalType: 'student', principalId: studentId, role: 'student' }
    };
    const res = response();

    await getMyPublishedBulletins(req, res, jest.fn());

    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining("status = 'published'"), [schoolId, studentId]);
    expect(query.mock.calls[1][0]).toContain('student_id = $2');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: bulletinId, status: 'published' }] });
  });

  it('scopes roster results to the resolved school and a teacher assigned class', async () => {
    query
      .mockResolvedValueOnce({ rows: [approvedSchool] })
      .mockResolvedValueOnce({ rows: [{ id: studentId }] });
    const req = {
      schoolSession: {
        schoolId, principalType: 'staff', principalId: userId, role: 'professeur'
      },
      query: {}
    };
    const res = response();

    await listBulletinEligibleStudents(req, res, jest.fn());

    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('assigned.staff_id = $3'), [schoolId, null, userId]);
    expect(query.mock.calls[1][0]).toContain('s.school_id = $1');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: [{ id: studentId }] });
  });

  it('builds and saves a bulletin from published evaluations and recorded attendance without updating grades', async () => {
    const student = {
      id: studentId,
      school_id: schoolId,
      school_name: 'Actual School',
      full_name: 'A Student',
      class_id: null,
      class_name: null,
      class_level: null
    };
    const client = setupClient([
      { rows: [] }, // BEGIN
      { rows: [approvedSchool] },
      { rows: [student] },
      { rows: [{ academic_year: '2025/2026' }] },
      { rows: [] }, // existing bulletin
      { rows: [
        { evaluation_id: 'assessment-a', title: 'Assessment A', type: 'test', max_score: '20', score: '15', evaluation_date: '2026-03-10' },
        { evaluation_id: 'assessment-b', title: 'Assessment B', type: 'exam', max_score: '50', score: '40', evaluation_date: '2026-03-15' }
      ] },
      { rows: [{ date: '2026-03-12', status: 'present' }, { date: '2026-03-13', status: 'absent' }, { date: '2026-03-14', status: 'excused' }] },
      { rows: [{ id: bulletinId, status: 'draft', content: {} }] },
      { rows: [] } // COMMIT
    ]);
    const req = {
      userId,
      schoolSession: { schoolId, principalType: 'staff', principalId: userId, role: 'directeur' },
      body: { studentId, period: { startDate: '2026-03-01', endDate: '2026-03-31' } }
    };
    const res = response();

    await generateStudentBulletin(req, res, jest.fn());

    const gradeQuery = client.query.mock.calls.find(([sql]) => String(sql).includes('FROM public.school_grades g'));
    expect(gradeQuery[0]).toContain('e.is_published = TRUE');
    expect(gradeQuery[0]).toContain('COALESCE(g.is_approved, TRUE) = TRUE');
    expect(gradeQuery[0]).toContain('e.evaluation_date BETWEEN $3::date AND $4::date');
    expect(client.query.mock.calls.some(([sql]) => /^\s*UPDATE\s+public\.school_grades/i.test(String(sql)))).toBe(false);
    const insertCall = client.query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO public.school_bulletins'));
    const savedContent = JSON.parse(insertCall[1][5]);
    expect(savedContent.student.fullName).toBe('A Student');
    expect(savedContent.school.name).toBe('Actual School');
    expect(savedContent.grades.map((grade) => grade.normalizedPercent)).toEqual([75, 80]);
    expect(savedContent.gradeSummary).toMatchObject({
      evaluationCount: 2,
      validScoreCount: 2,
      totalScore: 55,
      totalMaxScore: 70,
      averagePercent: 78.57
    });
    expect(savedContent.attendance).toMatchObject({
      recordedCount: 3,
      present: 1,
      absent: 1,
      excused: 1,
      attendanceRatePercent: 50
    });
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({ id: bulletinId, status: 'draft' })
    }));
    expect(client.release).toHaveBeenCalled();
  });

  it('retries certificate references on uniqueness conflicts and returns a printable certificate record', async () => {
    const randomBytes = jest.spyOn(crypto, 'randomBytes')
      .mockReturnValueOnce(Buffer.from('000000000000000001', 'hex'))
      .mockReturnValueOnce(Buffer.from('000000000000000002', 'hex'));
    const student = { id: studentId, school_id: schoolId, school_name: 'Actual School', full_name: 'A Student' };
    const client = setupClient([
      { rows: [] }, // BEGIN
      { rows: [approvedSchool] },
      { rows: [student] },
      { rows: [] }, // config
      { rows: [] }, // reference collision
      { rows: [{
        id: 'certificate-id', verification_reference: 'SCH-000000000000000002',
        content: { school: { name: 'Actual School' }, student: { fullName: 'A Student' } }
      }] },
      { rows: [] } // COMMIT
    ]);
    const req = {
      userId,
      schoolSession: { schoolId, principalType: 'staff', principalId: userId, role: 'directeur' },
      body: { studentId, certificateType: 'enrollment', academicYear: '2025/2026' }
    };
    const res = response();

    await issueSchoolCertificate(req, res, jest.fn());

    const insertCalls = client.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO public.school_certificates'));
    expect(insertCalls).toHaveLength(2);
    expect(insertCalls[0][0]).toContain('ON CONFLICT (verification_reference) DO NOTHING');
    expect(insertCalls[0][1][6]).toBe('SCH-000000000000000001');
    expect(insertCalls[1][1][6]).toBe('SCH-000000000000000002');
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        verification_reference: 'SCH-000000000000000002',
        content: expect.objectContaining({
          school: expect.objectContaining({ name: 'Actual School' }),
          student: expect.objectContaining({ fullName: 'A Student' })
        })
      })
    }));
    randomBytes.mockRestore();
    expect(client.release).toHaveBeenCalled();
  });
});
