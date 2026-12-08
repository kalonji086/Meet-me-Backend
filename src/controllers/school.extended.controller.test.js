jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../utils/logger', () => ({}));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../services/socket.service', () => ({}));
jest.mock('./school.controller', () => ({}));

const { query } = require('../config/db');
const controller = require('./school.extended.controller');

const schoolId = '11111111-1111-4111-8111-111111111111';
const teacherId = '22222222-2222-4222-8222-222222222222';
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
});
