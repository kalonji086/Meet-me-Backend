jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../services/socket.service', () => ({
  broadcastSchool: jest.fn()
}));

const { query } = require('../config/db');
const socketService = require('../services/socket.service');
const controller = require('./schoolHomework.controller');

const schoolId = '11111111-1111-4111-8111-111111111111';
const teacherId = '22222222-2222-4222-8222-222222222222';
const studentId = '33333333-3333-4333-8333-333333333333';
const classId = '44444444-4444-4444-8444-444444444444';
const homeworkId = '55555555-5555-4555-8555-555555555555';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

beforeEach(async () => {
  jest.clearAllMocks();
  query.mockResolvedValue({ rows: [] });
  await controller.ensureHomeworkSchema();
  jest.clearAllMocks();
});

describe('school homework', () => {
  it('limits student homework to the student school and class', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: homeworkId, title: 'Exercise' }] });
    const res = response();

    await controller.listMyHomework({
      schoolSession: {
        schoolSession: true,
        principalType: 'student',
        principalId: studentId,
        schoolId,
        role: 'eleve'
      },
      query: {}
    }, res);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('student.class_id = h.class_id'),
      [schoolId, studentId]
    );
    expect(res.body.data).toEqual([{ id: homeworkId, title: 'Exercise' }]);
  });

  it('restricts parent homework to linked children, optionally one selected child', async () => {
    const parentId = '66666666-6666-4666-8666-666666666666';
    query.mockResolvedValueOnce({ rows: [] });
    const res = response();

    await controller.listMyHomework({
      schoolSession: {
        schoolSession: true,
        principalType: 'parent',
        principalId: parentId,
        schoolId,
        role: 'parent'
      },
      query: { studentId }
    }, res);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('linked.parent_id = $2'),
      [schoolId, parentId, studentId]
    );
    expect(res.body).toEqual({ success: true, data: [] });
  });

  it('does not publish assignments to a class the teacher is not assigned to', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = response();

    await controller.createHomework({
      schoolSession: {
        schoolSession: true,
        principalType: 'staff',
        principalId: teacherId,
        schoolId,
        role: 'enseignant'
      },
      body: { classId, title: 'Exercise', instructions: 'Complete page 5', dueDate: '2099-01-01' }
    }, res);

    expect(res.statusCode).toBe(403);
    expect(query).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO public.school_homework'),
      expect.anything()
    );
  });

  it('publishes a valid assignment and broadcasts its class update', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: classId, subject: 'Mathematics' }] })
      .mockResolvedValueOnce({ rows: [{
        id: homeworkId,
        school_id: schoolId,
        class_id: classId,
        subject: 'Mathematics',
        title: 'Fractions',
        instructions: 'Complete exercises 1-3',
        due_date: '2099-01-01'
      }] });
    const res = response();

    await controller.createHomework({
      schoolSession: {
        schoolSession: true,
        principalType: 'staff',
        principalId: teacherId,
        schoolId,
        role: 'professeur'
      },
      body: {
        classId,
        title: ' Fractions ',
        instructions: ' Complete exercises 1-3 ',
        dueDate: '2099-01-01'
      }
    }, res);

    expect(res.statusCode).toBe(201);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT INTO public.school_homework'), [
      schoolId, classId, teacherId, 'Mathematics', 'Fractions', 'Complete exercises 1-3', '2099-01-01'
    ]);
    expect(socketService.broadcastSchool).toHaveBeenCalledWith(schoolId, 'school:homework_updated', {
      homeworkId,
      classId,
      action: 'created'
    });
  });
});
