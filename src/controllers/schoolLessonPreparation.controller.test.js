jest.mock('../config/db', () => ({
  pool: {
    connect: jest.fn(),
    query: jest.fn()
  }
}));

const { pool } = require('../config/db');
const controller = require('./schoolLessonPreparation.controller');

const schoolId = 'c8307a17-b04d-4fed-95b4-9f125f08005f';
const teacherId = '4c4fc61a-5969-45f2-8a08-11ced6e004fc';
const otherTeacherId = '7c4fc61a-5969-45f2-8a08-11ced6e004fc';
const preparationId = 'a8307a17-b04d-4fed-95b4-9f125f08005f';
const scheduleId = 'b8307a17-b04d-4fed-95b4-9f125f08005f';
const classId = 'd8307a17-b04d-4fed-95b4-9f125f08005f';
const directorId = 'e8307a17-b04d-4fed-95b4-9f125f08005f';

const response = () => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
};

const session = (role, principalId) => ({
  schoolSession: true,
  principalType: 'staff',
  schoolId,
  principalId,
  role
});

const tomorrow = () => {
  const date = new Date(Date.now() + 86400000);
  return {
    scheduledDate: date.toISOString().slice(0, 10),
    dayOfWeek: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][date.getUTCDay()]
  };
};

const draftBody = () => ({
  scheduleId,
  ...tomorrow(),
  learningObjectives: ['Identify key concepts'],
  materials: ['Textbook'],
  lessonSteps: ['Introduction', 'Practice'],
  assessment: { type: 'exit_ticket' },
  homework: []
});

const clientForState = (state, assignedTeacherId = teacherId) => {
  const client = {
    release: jest.fn(),
    query: jest.fn(async (sql, params = []) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('SELECT sch.id, sch.school_id')) {
        return {
          rows: [{
            id: scheduleId,
            school_id: schoolId,
            class_id: classId,
            subject: 'Mathematics',
            day_of_week: tomorrow().dayOfWeek,
            class_name: 'Grade 7',
            staff_id: assignedTeacherId,
            teacher_id: null
          }]
        };
      }
      if (sql.includes('INSERT INTO public.school_lesson_preparations')) {
        state.preparation = {
          id: preparationId,
          school_id: params[0],
          class_id: params[1],
          schedule_id: params[2],
          author_id: params[3],
          scheduled_date: params[4],
          subject: params[5],
          learning_objectives: JSON.parse(params[6]),
          materials: JSON.parse(params[7]),
          lesson_steps: JSON.parse(params[8]),
          assessment: JSON.parse(params[9]),
          homework: JSON.parse(params[10]),
          status: 'draft'
        };
        return { rows: [state.preparation] };
      }
      if (sql.includes('SELECT * FROM public.school_lesson_preparations')) {
        return { rows: state.preparation ? [state.preparation] : [] };
      }
      if (sql.includes("SET status = 'submitted'")) {
        state.preparation.status = 'submitted';
        return { rows: [state.preparation] };
      }
      if (sql.includes('SET status = $1')) {
        state.preparation.status = params[0];
        return { rows: [state.preparation] };
      }
      if (sql.includes('UPDATE public.school_lesson_preparations')) {
        const setters = [...sql.matchAll(/([a-z_]+) = \$(\d+)::jsonb/g)];
        for (const [, column, index] of setters) {
          state.preparation[column] = JSON.parse(params[Number(index) - 1]);
        }
        return { rows: [state.preparation] };
      }
      if (sql.includes('INSERT INTO public.school_lesson_preparation_events')) {
        state.events.push({ action: params[4], note: params[5], snapshot: JSON.parse(params[6]) });
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in test: ${sql}`);
    })
  };
  pool.connect.mockResolvedValue(client);
  return client;
};

describe('school lesson preparation controller', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('prevents a teacher from creating a preparation for another teacher’s class', async () => {
    const state = { events: [] };
    const client = clientForState(state, otherTeacherId);
    const res = response();

    await controller.createPreparation({
      schoolSession: session('enseignant', teacherId),
      body: draftBody()
    }, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
    expect(client.query).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO public.school_lesson_preparations'),
      expect.anything()
    );
  });

  it('supports draft submission, correction, resubmission, and approval with history events', async () => {
    const state = { events: [] };
    clientForState(state);

    const created = response();
    await controller.createPreparation({
      schoolSession: session('professeur', teacherId),
      body: draftBody()
    }, created);
    expect(created.status).toHaveBeenCalledWith(201);
    expect(created.json.mock.calls[0][0].preparation.status).toBe('draft');

    const submitted = response();
    await controller.submitPreparation({
      schoolSession: session('professeur', teacherId),
      params: { preparationId }
    }, submitted);
    expect(submitted.json.mock.calls[0][0].preparation.status).toBe('submitted');

    const corrected = response();
    await controller.reviewPreparation({
      schoolSession: session('directeur', directorId),
      params: { preparationId },
      body: { action: 'request_corrections', note: 'Add a guided exercise.' }
    }, corrected);
    expect(corrected.json.mock.calls[0][0].preparation.status).toBe('corrections_requested');

    const revised = response();
    await controller.updateDraft({
      schoolSession: session('professeur', teacherId),
      params: { preparationId },
      body: { homework: ['Complete exercise 4'] }
    }, revised);
    expect(revised.json.mock.calls[0][0].preparation.homework).toEqual(['Complete exercise 4']);

    const resubmitted = response();
    await controller.submitPreparation({
      schoolSession: session('professeur', teacherId),
      params: { preparationId }
    }, resubmitted);
    expect(resubmitted.json.mock.calls[0][0].preparation.status).toBe('submitted');

    const approved = response();
    await controller.reviewPreparation({
      schoolSession: session('prefet', directorId),
      params: { preparationId },
      body: { action: 'approve', note: 'Ready for class.' }
    }, approved);
    expect(approved.json.mock.calls[0][0].preparation.status).toBe('approved');
    expect(state.events.map((event) => event.action)).toEqual([
      'created',
      'submitted',
      'corrections_requested',
      'draft_saved',
      'submitted',
      'approved'
    ]);
    expect(state.events[2].note).toBe('Add a guided exercise.');
  });

  it('hides another teacher’s preparation from detail access', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    const res = response();

    await controller.getPreparation({
      schoolSession: session('enseignant', teacherId),
      params: { preparationId }
    }, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});
