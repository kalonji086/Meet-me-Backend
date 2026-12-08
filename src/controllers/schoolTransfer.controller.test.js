jest.mock('../config/db', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../utils/schoolParentLinks', () => ({
  ensureSchoolParentLinks: jest.fn()
}));
jest.mock('../utils/schoolParentAccountsSchema', () => ({
  ensureSchoolParentAccountStudentForeignKey: jest.fn().mockResolvedValue(undefined)
}));
jest.mock('../services/socket.service', () => ({
  broadcastSchool: jest.fn(),
  sendToUser: jest.fn()
}));

const { query, pool } = require('../config/db');
const controller = require('./schoolTransfer.controller');

const schoolId = '11111111-1111-4111-8111-111111111111';
const staffId = '22222222-2222-4222-8222-222222222222';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

beforeEach(() => {
  jest.clearAllMocks();
  query.mockImplementation((sql) => Promise.resolve({
    rows: sql.includes('SELECT user_id FROM public.school_requests')
      ? [{ user_id: '33333333-3333-4333-8333-333333333333' }]
      : []
  }));
});

describe('school transfer approval', () => {
  it('only allows the source-school promoter to review a transfer', async () => {
    const res = response();

    await controller.reviewTransferRequest({
      schoolSession: {
        schoolSession: true,
        principalType: 'staff',
        principalId: staffId,
        schoolId,
        role: 'directeur'
      },
      params: { transferId: '44444444-4444-4444-8444-444444444444' },
      body: { decision: 'approved' }
    }, res);

    expect(res.statusCode).toBe(403);
    expect(res.body.error).toMatch(/seul le promoteur/i);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});
