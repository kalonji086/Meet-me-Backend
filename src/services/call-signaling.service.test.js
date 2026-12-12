jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../utils/logger', () => ({
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));

const { query } = require('../config/db');
const callSignalingService = require('./call-signaling.service');

const callerId = '11111111-1111-4111-8111-111111111111';
const calleeId = '22222222-2222-4222-8222-222222222222';
const callId = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  callSignalingService.clearTimeout(callId);
});

afterEach(() => {
  callSignalingService.clearTimeout(callId);
  jest.useRealTimers();
});

describe('call signaling', () => {
  it('sends an incoming-call event only for a call owned by the authenticated caller', async () => {
    query.mockResolvedValueOnce({
      rows: [{
        id: callId,
        caller_id: callerId,
        callee_id: calleeId,
        call_type: 'video',
        channel_name: 'call_test',
        status: 'offered',
        caller_name: 'Caller',
        caller_avatar: null,
      }],
    });
    const socket = { id: 'caller-socket', emit: jest.fn() };
    const socketService = {
      connectedUsers: new Map([[socket.id, callerId]]),
      isUserOnline: jest.fn(() => true),
      emitToUser: jest.fn(() => true),
    };

    await callSignalingService.handleOffer(socketService, socket, { callId });

    expect(query).toHaveBeenCalledWith(expect.stringContaining('c.caller_id = $2'), [callId, callerId]);
    expect(socketService.emitToUser).toHaveBeenCalledWith(calleeId, 'call:ring', expect.objectContaining({
      callId,
      callType: 'video',
      fromUserId: callerId,
      channelName: 'call_test',
    }));
    expect(socket.emit).toHaveBeenCalledWith('call:calling', { callId });
  });

  it('does not send an incoming-call event when the authenticated socket does not own the call', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const socket = { id: 'other-socket', emit: jest.fn() };
    const socketService = {
      connectedUsers: new Map([[socket.id, '44444444-4444-4444-8444-444444444444']]),
      isUserOnline: jest.fn(),
      emitToUser: jest.fn(),
    };

    await callSignalingService.handleOffer(socketService, socket, { callId });

    expect(socketService.emitToUser).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('call:error', { callId, error: 'Appel introuvable ou expiré.' });
  });
});
