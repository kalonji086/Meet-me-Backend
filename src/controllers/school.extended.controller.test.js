jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../utils/logger', () => ({}));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../services/socket.service', () => ({
  broadcastSchool: jest.fn()
}));
jest.mock('./school.controller', () => ({}));

const { query } = require('../config/db');
const socketService = require('../services/socket.service');
const controller = require('./school.extended.controller');

const schoolId = '11111111-1111-4111-8111-111111111111';
const teacherId = '22222222-2222-4222-8222-222222222222';
const evaluationId = '33333333-3333-4333-8333-333333333333';
const studentId = '44444444-4444-4444-8444-444444444444';
const classId = '55555555-5555-4555-8555-555555555555';
const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('teacher evaluation access', () => {
  it('limits teacher evaluations to classes assigned to that teacher', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: schoolId }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = response();

    await controller.getEvaluations({
      schoolSession: { schoolId, principalId: teacherId, role: 'enseignant' },
      query: {}
    }, res);

    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('staff_id = $2'), [schoolId, teacherId]);
    expect(res.body).toEqual({ success: true, data: [] });
  });

  it('requires a class when a teacher creates an evaluation', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: schoolId }] });
    const res = response();

    await controller.addEvaluation({
      schoolSession: { schoolId, principalId: teacherId, role: 'enseignant' },
      body: { title: 'Test', type: 'exam', evaluationDate: '2026-06-01' }
    }, res);

    expect(res.statusCode).toBe(403);
    expect(query).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO public.school_evaluations'),
      expect.anything()
    );
  });

  it('notifies parent dashboards when grades are published', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: schoolId }] })
      .mockResolvedValueOnce({ rows: [{ id: evaluationId, max_score: 20, class_id: classId }] })
      .mockResolvedValueOnce({ rows: [{ id: studentId }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'grade-id' }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = response();

    await controller.addEvaluationGrades({
      schoolSession: { schoolId, principalId: teacherId, role: 'directeur' },
      params: { evaluationId },
      body: { grades: [{ studentId, score: 18 }] }
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.published).toBe(true);
    expect(socketService.broadcastSchool).toHaveBeenCalledWith(
      schoolId,
      'school:portal_updated',
      expect.objectContaining({ type: 'grades', id: evaluationId, published: true })
    );
  });
});
