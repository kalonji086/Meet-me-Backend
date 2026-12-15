jest.mock('../config/db', () => ({ query: jest.fn(), pool: {} }));
jest.mock('../middleware/error.middleware', () => ({ asyncHandler: handler => handler }));
jest.mock('../services/socket.service', () => ({
  broadcast: jest.fn(),
  emitToUser: jest.fn(),
}));
jest.mock('../services/mail.service', () => ({}));
jest.mock('../utils/logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
jest.mock('./employer.controller', () => ({}));
jest.mock('../services/device-session.service', () => ({}));

const { query } = require('../config/db');
const socketService = require('../services/socket.service');
const { handleVerification } = require('./admin.controller');

const userId = 'user-123';
const requestId = 'verification-123';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

describe('handleVerification', () => {
  beforeEach(() => {
    query.mockReset();
    socketService.broadcast.mockReset();
    socketService.emitToUser.mockReset();
  });

  it('requires a rejection reason and rejects invalid decisions without database writes', async () => {
    const res = response();

    await handleVerification({ params: { id: requestId }, body: { status: 'rejected' } }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain('motif');
    expect(query).not.toHaveBeenCalled();

    const invalidResponse = response();
    await handleVerification({ params: { id: requestId }, body: { status: 'pending' } }, invalidResponse);
    expect(invalidResponse.statusCode).toBe(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('stores the rejection reason and notifies the user and admin dashboard in real time', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ user_id: userId }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{}] });
    const res = response();

    await handleVerification({
      params: { id: requestId },
      body: { status: 'rejected', admin_notes: 'Le document est illisible.' },
      user: { id: 'admin-1', full_name: 'Admin' },
    }, res);

    expect(res.body).toEqual({
      success: true,
      message: 'Demande désapprouvée. Le motif a été envoyé à l’utilisateur.',
    });
    expect(query.mock.calls[1][1]).toEqual(['rejected', 'Le document est illisible.', requestId]);
    expect(query.mock.calls[2][1]).toEqual([false, userId]);
    expect(socketService.emitToUser).toHaveBeenCalledWith(userId, 'verification_status_changed', {
      requestId,
      status: 'rejected',
      isVerified: false,
      adminNotes: 'Le document est illisible.',
    });
    expect(socketService.broadcast).toHaveBeenCalledWith('admin:user_verification_updated', expect.objectContaining({
      userId,
      requestId,
      status: 'rejected',
    }));
  });

  it('grants the badge and notifies the user immediately when approved', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ user_id: userId }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{}] });
    const res = response();

    await handleVerification({
      params: { id: requestId },
      body: { status: 'approved' },
      user: { id: 'admin-1' },
    }, res);

    expect(query.mock.calls[1][1]).toEqual(['approved', null, requestId]);
    expect(query.mock.calls[2][1]).toEqual([true, userId]);
    expect(socketService.emitToUser).toHaveBeenCalledWith(userId, 'verification_status_changed', {
      requestId,
      status: 'approved',
      isVerified: true,
      adminNotes: null,
    });
    expect(res.body.message).toBe('Badge de vérification accordé.');
  });
});
