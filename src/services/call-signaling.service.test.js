jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../utils/logger', () => ({
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));
jest.mock('./notification.service', () => ({ sendNotification: jest.fn().mockResolvedValue(undefined) }));

const { query } = require('../config/db');
const notificationService = require('./notification.service');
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
        callee_push_token: 'ExponentPushToken[test]',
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
    expect(notificationService.sendNotification).toHaveBeenCalledWith(
      'ExponentPushToken[test]',
      expect.objectContaining({ channelId: 'calls', data: expect.objectContaining({ type: 'incoming_call', callId }) })
    );
  });

  it('retries delivery while the callee socket is authenticating', async () => {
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
        callee_push_token: null,
      }],
    });
    const socket = { id: 'caller-socket', emit: jest.fn() };
    const socketService = {
      connectedUsers: new Map([[socket.id, callerId]]),
      isUserOnline: jest.fn(() => true),
      emitToUser: jest.fn().mockReturnValueOnce(false).mockReturnValueOnce(true),
    };

    const offer = callSignalingService.handleOffer(socketService, socket, { callId });
    await jest.advanceTimersByTimeAsync(250);
    await offer;

    expect(socketService.isUserOnline).toHaveBeenCalledTimes(3);
    expect(socketService.emitToUser).toHaveBeenCalledWith(
      calleeId,
      'call:ring',
      expect.objectContaining({ callId, callType: 'video' })
    );
    expect(socket.emit).toHaveBeenCalledWith('call:calling', { callId });
  });

  it('sends an incoming-call push when the callee socket is offline', async () => {
    query.mockResolvedValueOnce({
      rows: [{
        id: callId,
        caller_id: callerId,
        callee_id: calleeId,
        call_type: 'audio',
        channel_name: 'call_test',
        status: 'offered',
        caller_name: 'Caller',
        caller_avatar: null,
        callee_push_token: 'ExponentPushToken[test]',
      }],
    });
    const socket = { id: 'caller-socket', emit: jest.fn() };
    const socketService = {
      connectedUsers: new Map([[socket.id, callerId]]),
      isUserOnline: jest.fn(() => false),
      emitToUser: jest.fn(),
    };

    await callSignalingService.handleOffer(socketService, socket, { callId });

    expect(notificationService.sendNotification).toHaveBeenCalledWith(
      'ExponentPushToken[test]',
      expect.objectContaining({
        title: 'Caller',
        body: 'Appel audio entrant',
        channelId: 'calls',
        ttl: 30,
        data: expect.objectContaining({
          type: 'incoming_call',
          callId,
          callType: 'audio',
          fromUserId: callerId,
          channelName: 'call_test',
        }),
      })
    );
    expect(socket.emit).toHaveBeenCalledWith('call:calling', { callId });
    expect(callSignalingService.timeouts.has(callId)).toBe(true);
  });

  it('reports the callee unavailable after the delivery window expires', async () => {
    const call = {
      id: callId,
      caller_id: callerId,
      callee_id: calleeId,
      call_type: 'video',
      channel_name: 'call_test',
      status: 'offered',
    };
    query
      .mockResolvedValueOnce({ rows: [call] })
      .mockResolvedValueOnce({ rows: [call] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ userId: callerId }, { userId: calleeId }] });
    const socket = { id: 'caller-socket', emit: jest.fn() };
    const socketService = {
      connectedUsers: new Map([[socket.id, callerId]]),
      isUserOnline: jest.fn(() => false),
      emitToUser: jest.fn(() => true),
      sendToUser: jest.fn(),
    };

    const offer = callSignalingService.handleOffer(socketService, socket, { callId });
    await jest.advanceTimersByTimeAsync(5000);
    await offer;

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'missed'"),
      [callId]
    );
    expect(socketService.sendToUser).toHaveBeenCalledWith(
      callerId,
      'call:callee_unavailable',
      { callId }
    );
    expect(socket.emit).not.toHaveBeenCalledWith('call:calling', expect.anything());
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

  it('ends a connected call when its last active participant disconnects', async () => {
    const endedCall = {
      id: callId,
      caller_id: callerId,
      callee_id: calleeId,
      status: 'hung_up',
      created_at: new Date('2025-01-01T10:00:00.000Z'),
    };
    const socketService = {
      sendToUser: jest.fn(),
      emitToUser: jest.fn(),
    };
    query
      .mockResolvedValueOnce({ rows: [{ id: callId, caller_id: callerId, callee_id: calleeId }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ userId: calleeId }] })
      .mockResolvedValueOnce({ rows: [endedCall] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ userId: callerId }, { userId: calleeId }] });

    await callSignalingService.handleUserDisconnected(socketService, callerId);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("cp.status = 'joined'"),
      [callerId]
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'hung_up'"),
      [callId]
    );
    expect(socketService.sendToUser).toHaveBeenCalledWith(
      calleeId,
      'call:hangup',
      { callId, by: callerId }
    );
    expect(socketService.emitToUser).toHaveBeenCalledWith(callerId, 'call:history_update', endedCall);
    expect(socketService.emitToUser).toHaveBeenCalledWith(calleeId, 'call:history_update', endedCall);
  });
});
