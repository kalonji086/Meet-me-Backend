jest.mock('../config/db', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../utils/logger', () => ({}));
jest.mock('../../config/config', () => ({ jwt: { secret: 'test-secret' } }));
jest.mock('../services/device-session.service', () => ({}));
jest.mock('../services/socket.service', () => ({
  broadcastSchool: jest.fn()
}));

const { query, pool } = require('../config/db');
const socketService = require('../services/socket.service');
const {
  ALLOWED_MODULES,
  GRACE_PERIOD_DAYS,
  replaceStaffModules,
  scheduleStaffTermination,
  confirmStaffDeletion,
  listPendingStaffTerminations,
  updateMyTaskStatus
} = require('./schoolAccess.controller');
const {
  authorizeDelegatedTask,
  requireSchoolModule
} = require('../middleware/auth.middleware');

const schoolId = 'c8307a17-b04d-4fed-95b4-9f125f08005f';
const staffId = '4c4fc61a-5969-45f2-8a08-11ced6e004fc';
const taskId = 'abff3343-1d92-4a97-a0d4-8bf5662c020a';
const promoterId = 'd591ec1d-e6cc-41ea-a6fa-303e0925310c';

const response = () => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
};

const transactionClient = (queryHandler) => {
  const client = { query: jest.fn(queryHandler), release: jest.fn() };
  pool.connect.mockResolvedValue(client);
  return client;
};

beforeEach(() => {
  jest.clearAllMocks();
  query.mockResolvedValue({ rows: [] });
});

describe('school promoter access', () => {
  it('lists pending staff terminations only for a Platform Admin', async () => {
    const forbiddenResponse = response();
    await listPendingStaffTerminations(
      { user: { is_global_admin: false } },
      forbiddenResponse
    );
    expect(forbiddenResponse.status).toHaveBeenCalledWith(403);
    expect(query).not.toHaveBeenCalled();

    const termination = { id: staffId, school_name: 'School', can_confirm: false };
    query.mockResolvedValueOnce({ rows: [termination] });
    const adminResponse = response();
    await listPendingStaffTerminations(
      { user: { is_global_admin: true } },
      adminResponse
    );
    expect(query).toHaveBeenCalledWith(expect.stringContaining('termination_scheduled_at <= NOW()'));
    expect(adminResponse.json).toHaveBeenCalledWith({ success: true, data: [termination] });
  });

  it('immediately revokes a staff account and schedules exactly 30 days of grace', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: schoolId, status: 'approuve' }] });
    const client = transactionClient((sql) => {
      if (sql.includes('SELECT id, full_name, role')) {
        return Promise.resolve({
          rows: [{
            id: staffId, full_name: 'Teacher', role: 'enseignant', status: 'approuve',
            is_active: true, termination_scheduled_at: null
          }]
        });
      }
      if (sql.includes('UPDATE public.school_account_requests')) {
        return Promise.resolve({
          rows: [{
            id: staffId, full_name: 'Teacher', role: 'enseignant', is_active: false,
            termination_requested_at: '2026-01-01T12:00:00Z',
            termination_scheduled_at: '2026-01-31T12:00:00Z'
          }]
        });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = response();

    await scheduleStaffTermination(
      { userId: promoterId, params: { staffId } },
      res,
      jest.fn()
    );

    expect(GRACE_PERIOD_DAYS).toBe(30);
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("NOW() + ($3 * INTERVAL '1 day')"),
      [staffId, schoolId, 30]
    );
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({ is_active: false }),
      alreadyScheduled: false
    }));
  });

  it('refuses Platform Admin confirmation before the 30-day date and does not delete', async () => {
    const client = transactionClient((sql) => {
      if (sql.includes('SELECT id, school_id, full_name')) {
        return Promise.resolve({
          rows: [{
            id: staffId, school_id: schoolId, full_name: 'Teacher', role: 'enseignant',
            termination_scheduled_at: '2099-01-31T12:00:00Z', is_active: false
          }]
        });
      }
      if (sql.includes('termination_scheduled_at <= NOW()')) {
        return Promise.resolve({ rows: [{ is_due: false }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = response();

    await confirmStaffDeletion(
      { user: { is_global_admin: true }, userId: promoterId, params: { staffId } },
      res,
      jest.fn()
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: false,
      error: expect.stringContaining('30 jours')
    }));
    expect(client.query.mock.calls.some(([sql]) => String(sql).startsWith('DELETE FROM'))).toBe(false);
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });

  it('only lets a Platform Admin confirm and returns an audit for a prior deletion', async () => {
    const res = response();
    await confirmStaffDeletion(
      { user: { is_global_admin: false, is_delegated: true }, userId: promoterId, params: { staffId } },
      res,
      jest.fn()
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(pool.connect).not.toHaveBeenCalled();

    transactionClient((sql) => {
      if (sql.includes('SELECT id, school_id, full_name')) return Promise.resolve({ rows: [] });
      if (sql.includes('SELECT school_id, staff_id, details')) {
        return Promise.resolve({ rows: [{ school_id: schoolId, staff_id: staffId, details: {}, created_at: '2026-01-31' }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const adminResponse = response();

    await confirmStaffDeletion(
      { user: { is_global_admin: true }, userId: promoterId, params: { staffId } },
      adminResponse,
      jest.fn()
    );

    expect(adminResponse.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      alreadyConfirmed: true
    }));
  });

  it('anonymizes a terminated account after 30 days while preserving referenced school records', async () => {
    const client = transactionClient((sql) => {
      if (sql.includes('SELECT id, school_id, full_name')) {
        return Promise.resolve({
          rows: [{
            id: staffId, school_id: schoolId, full_name: 'Teacher',
            email: 'teacher@example.test', role: 'enseignant',
            termination_scheduled_at: '2026-01-31T12:00:00Z',
            termination_confirmed_at: null,
            is_active: false
          }]
        });
      }
      if (sql.includes('termination_scheduled_at <= NOW()')) {
        return Promise.resolve({ rows: [{ is_due: true }] });
      }
      return Promise.resolve({ rows: [] });
    });
    const res = response();

    await confirmStaffDeletion(
      { user: { is_global_admin: true }, userId: promoterId, params: { staffId } },
      res,
      jest.fn()
    );

    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("status = 'supprime'"), [staffId, schoolId]);
    expect(client.query.mock.calls.some(([sql]) => String(sql).startsWith('DELETE FROM'))).toBe(false);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      message: expect.stringContaining('30 jours')
    }));
  });

  it('allows assigned staff to update only delegated task progress', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: taskId, status: 'in_progress' }] });
    const res = response();

    await updateMyTaskStatus({
      schoolSession: { principalId: staffId, schoolId },
      delegatedSchoolTask: { id: taskId, status: 'pending' },
      body: { status: 'completed' }
    }, res);

    expect(query).toHaveBeenCalledWith(expect.stringContaining('assigned_staff_id = $3'), [
      taskId, schoolId, staffId, 'completed'
    ]);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('replaces modules only for a staff account in the promoter school', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: schoolId, status: 'approuve' }] })
      .mockResolvedValueOnce({ rows: [{ id: staffId }] })
      .mockResolvedValueOnce({ rows: [{ school_id: schoolId, staff_id: staffId, modules: ['attendance'] }] });
    const res = response();

    await replaceStaffModules(
      { userId: promoterId, params: { staffId }, body: { modules: ['attendance'] } },
      res,
      jest.fn()
    );

    expect(query).toHaveBeenNthCalledWith(3, expect.stringContaining('ON CONFLICT (school_id, staff_id)'), [
      schoolId, staffId, ['attendance']
    ]);
    expect(ALLOWED_MODULES).toContain('attendance');
    expect(ALLOWED_MODULES).toContain('library');
    expect(ALLOWED_MODULES).toContain('homework');
    expect(ALLOWED_MODULES).toContain('regulation');
    expect(socketService.broadcastSchool).toHaveBeenCalledWith(schoolId, 'school:modules_updated', expect.objectContaining({
      staffId,
      modules: ['attendance']
    }));
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });

  it('does not assign modules to an account outside the promoter school', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: schoolId, status: 'approuve' }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = response();

    await replaceStaffModules(
      { userId: promoterId, params: { staffId }, body: { modules: ['fees'] } },
      res,
      jest.fn()
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('authorizes only an active school staff member for their own delegated task', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: taskId, assigned_staff_id: staffId }] });
    const req = {
      params: { taskId },
      schoolSession: { principalType: 'staff', principalId: staffId, schoolId, role: 'enseignant' }
    };
    const res = response();
    const next = jest.fn();

    await authorizeDelegatedTask(req, res, next);

    expect(query).toHaveBeenCalledWith(expect.stringContaining('t.assigned_staff_id = $3'), [taskId, schoolId, staffId]);
    expect(req.delegatedSchoolTask).toEqual(expect.objectContaining({ id: taskId }));
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not authorize a normal account to use delegated-task access', async () => {
    const req = { params: { taskId }, userId: promoterId };
    const res = response();
    const next = jest.fn();

    await authorizeDelegatedTask(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(query).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('keeps existing staff role permissions when no module assignment exists', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const req = {
      schoolRoleAuthorized: true,
      schoolSession: { principalType: 'staff', principalId: staffId, schoolId, role: 'professeur' }
    };
    const res = response();
    const next = jest.fn();

    await requireSchoolModule('evaluations')(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('requires both role authorization and explicit module membership once customized', async () => {
    const middleware = requireSchoolModule('fees');
    const req = {
      schoolRoleAuthorized: true,
      schoolSession: { principalType: 'staff', principalId: staffId, schoolId, role: 'directeur' }
    };
    const res = response();
    const next = jest.fn();
    query.mockResolvedValueOnce({ rows: [{ modules: ['attendance'] }] });

    await middleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();

    const noRoleCheckReq = {
      schoolSession: { principalType: 'staff', principalId: staffId, schoolId, role: 'directeur' }
    };
    await middleware(noRoleCheckReq, response(), jest.fn());
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('does not pass an ordinary authenticated user without an owned school', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const res = response();
    const next = jest.fn();

    await requireSchoolModule('students')({ userId: promoterId }, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('preserves access for an authenticated school owner', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: schoolId }] });
    const next = jest.fn();

    await requireSchoolModule('students')({ userId: promoterId }, response(), next);

    expect(query).toHaveBeenCalledWith(expect.stringContaining('WHERE user_id = $1 AND LOWER(status)'), [promoterId]);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
