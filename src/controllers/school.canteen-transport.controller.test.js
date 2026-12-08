jest.mock('../config/db', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() },
}));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler,
}));
jest.mock('../services/socket.service', () => ({
  broadcastSchool: jest.fn(),
}));

const { query, pool } = require('../config/db');
const socketService = require('../services/socket.service');
const controller = require('./school.canteen-transport.controller');

const schoolId = '11111111-1111-4111-8111-111111111111';
const parentId = '22222222-2222-4222-8222-222222222222';
const studentId = '33333333-3333-4333-8333-333333333333';
const orderId = '44444444-4444-4444-8444-444444444444';
const paymentId = '55555555-5555-4555-8555-555555555555';
const promoterId = '66666666-6666-4666-8666-666666666666';
const menuItemId = '77777777-7777-4777-8777-777777777777';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});
const parentRequest = (overrides = {}) => ({
  schoolSession: {
    schoolSession: true,
    principalType: 'parent',
    principalId: parentId,
    schoolId,
    role: 'parent',
  },
  params: {},
  body: {},
  ...overrides,
});
const transactionClient = (queryHandler) => {
  const client = {
    query: jest.fn(queryHandler),
    release: jest.fn(),
  };
  pool.connect.mockResolvedValue(client);
  return client;
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('school canteen and transport controller', () => {
  it('scopes published menu reads to the authenticated parent school', async () => {
    query.mockResolvedValueOnce({ rows: [{ school_id: schoolId, parent_id: parentId, student_id: studentId }] });
    query.mockResolvedValueOnce({ rows: [{ id: 'meal' }] });
    const res = response();

    await controller.getPublishedMeals(parentRequest(), res);

    expect(res.statusCode).toBe(200);
    expect(query.mock.calls[0][1]).toEqual([schoolId, parentId, null]);
    expect(query.mock.calls[1][1]).toEqual([schoolId]);
    expect(res.body.data).toEqual([{ id: 'meal' }]);
  });

  it('notifies the school room when a menu item is published', async () => {
    query.mockResolvedValueOnce({ rows: [{ school_id: schoolId }] });
    query.mockResolvedValueOnce({ rows: [{ id: menuItemId, is_published: true }] });
    const res = response();

    await controller.publishMenuItem({
      userId: promoterId,
      params: { menuItemId },
      body: { isPublished: true },
    }, res);

    expect(res.statusCode).toBe(200);
    expect(socketService.broadcastSchool).toHaveBeenCalledWith(
      schoolId,
      'school:content_updated',
      expect.objectContaining({ type: 'canteen_menu', id: menuItemId, published: true, updatedAt: expect.any(String) })
    );
  });

  it('rejects transport requests at capacity without trusting a client child id', async () => {
    query.mockResolvedValueOnce({ rows: [{ school_id: schoolId, parent_id: parentId, student_id: studentId }] });
    const client = transactionClient((sql) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === 'COMMIT') return Promise.resolve({ rows: [] });
      if (sql.includes('SELECT id, fare_amount')) {
        return Promise.resolve({ rows: [{ id: orderId, fare_amount: '12.00', currency_code: 'USD', capacity: 1 }] });
      }
      if (sql.includes('SELECT COUNT(*)::int AS count')) return Promise.resolve({ rows: [{ count: 1 }] });
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const res = response();

    await controller.createTransportRequest(parentRequest({
      body: { serviceId: orderId, studentId: '77777777-7777-4777-8777-777777777777' },
    }), res);

    expect(res.statusCode).toBe(409);
    expect(res.body.error).toMatch(/Aucune place/);
    expect(client.query).not.toHaveBeenCalledWith(expect.stringContaining('INSERT INTO public.school_transport_requests'), expect.anything());
    expect(client.release).toHaveBeenCalled();
  });

  it('returns a conflict when the parent reuses a transaction reference', async () => {
    query.mockResolvedValueOnce({ rows: [{ school_id: schoolId, parent_id: parentId, student_id: studentId }] });
    const client = transactionClient((sql) => {
      if (sql === 'BEGIN' || sql === 'ROLLBACK') return Promise.resolve({ rows: [] });
      if (sql.includes('SELECT id, total_amount, currency_code')) {
        return Promise.resolve({ rows: [{ id: orderId, total_amount: '25.00', currency_code: 'USD' }] });
      }
      if (sql.includes('SELECT COALESCE(SUM(declared_amount)')) return Promise.resolve({ rows: [{ within_total: true }] });
      if (sql.includes('INSERT INTO public.school_canteen_transport_payments')) {
        return Promise.reject(Object.assign(new Error('duplicate reference'), { code: '23505' }));
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const res = response();

    await controller.submitOrderPayment(parentRequest({
      params: { orderId },
      body: { amount: '10.00', transactionReference: 'TX-123' },
    }), res);

    expect(res.statusCode).toBe(409);
    expect(res.body.error).toMatch(/déjà été déclarée/);
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalled();
  });

  it('issues an auditable receipt only after staff accepts a payment declaration', async () => {
    query.mockResolvedValueOnce({ rows: [{ school_id: schoolId }] });
    const client = transactionClient((sql) => {
      if (sql === 'BEGIN' || sql === 'COMMIT') return Promise.resolve({ rows: [] });
      if (sql.includes('SELECT p.*, o.total_amount')) {
        return Promise.resolve({
          rows: [{
            id: paymentId,
            status: 'pending',
            order_id: orderId,
            transport_request_id: null,
            declared_amount: '25.00',
          }],
        });
      }
      if (sql.includes('SELECT id, total_amount, status FROM public.school_canteen_orders')) {
        return Promise.resolve({ rows: [{ id: orderId, total_amount: '25.00', status: 'pending' }] });
      }
      if (sql.includes('SELECT COALESCE(SUM(declared_amount)')) return Promise.resolve({ rows: [{ total: '0' }] });
      if (sql.includes('SELECT $1::numeric + $2::numeric')) return Promise.resolve({ rows: [{ within_total: true }] });
      if (sql.includes('UPDATE public.school_canteen_transport_payments')) {
        return Promise.resolve({
          rows: [{
            id: paymentId,
            status: 'accepted',
            reviewed_by: promoterId,
            reviewed_at: new Date().toISOString(),
            receipt_number: 'SM-20261205-ABC123',
          }],
        });
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const res = response();

    await controller.reviewPaymentDeclaration({
      userId: promoterId,
      params: { paymentId },
      body: { decision: 'accepted' },
    }, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.data.receipt_number).toMatch(/^SM-/);
    expect(res.body.data.reviewed_by).toBe(promoterId);
    expect(client.query.mock.calls.some(([sql, params]) => (
      sql.includes('reviewed_by_type') && params.includes('promoter')
    ))).toBe(true);
    expect(res.body.message).not.toMatch(/settled|paid|payment complete/i);
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });

  it('does not allow a teacher session to manage school menu data', async () => {
    const res = response();

    await controller.createMenuItem({
      schoolSession: {
        schoolSession: true,
        principalType: 'staff',
        principalId: parentId,
        schoolId,
        role: 'enseignant',
      },
      body: { name: 'Meal', price: 4 },
    }, res);

    expect(res.statusCode).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });
});
