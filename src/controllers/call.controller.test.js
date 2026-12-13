jest.mock('../../config/config', () => ({
  agora: { appId: 'test-app-id', appCertificate: 'test-app-certificate' },
}));
jest.mock('agora-token', () => ({
  RtcRole: { PUBLISHER: 1 },
  RtcTokenBuilder: { buildTokenWithUid: jest.fn(() => 'rtc-token') },
}));
jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler,
}));
jest.mock('../services/notification.service', () => ({ sendNotification: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/socket.service', () => ({
  isUserOnline: jest.fn(() => true),
  sendToUser: jest.fn(),
}));

const config = require('../../config/config');
const { RtcTokenBuilder } = require('agora-token');
const { query } = require('../config/db');
const notificationService = require('../services/notification.service');
const socketService = require('../services/socket.service');
const controller = require('./call.controller');

const callerId = '11111111-1111-4111-8111-111111111111';
const calleeId = '22222222-2222-4222-8222-222222222222';
const callId = '33333333-3333-4333-8333-333333333333';
const channelName = 'call_test';

const createResponse = () => {
  const res = {
    status: jest.fn(),
    json: jest.fn(),
  };
  res.status.mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('call controller', () => {
  it('creates an audio call only after validating the private chat and returns an Agora token', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ has_private_chat: true, is_blocked: false }] })
      .mockResolvedValueOnce({ rows: [{ id: calleeId, full_name: 'Recipient', avatar_url: null }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: callId, created_at: '2025-01-01T00:00:00.000Z' }] })
      .mockResolvedValueOnce({ rows: [] });
    const req = { userId: callerId, body: { calleeId, callType: 'audio' } };
    const res = createResponse();

    await controller.createCall(req, res, jest.fn());

    expect(query).toHaveBeenCalledTimes(7);
    expect(RtcTokenBuilder.buildTokenWithUid).toHaveBeenCalledWith(
      config.agora.appId,
      config.agora.appCertificate,
      expect.stringMatching(/^call_/),
      0,
      1,
      expect.any(Number),
      expect.any(Number)
    );
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        callId,
        callType: 'audio',
        appId: config.agora.appId,
        token: 'rtc-token',
        agoraUid: 0,
        peerId: calleeId,
      }),
    }));
  });

  it('rejects calls when the users do not have an allowed private chat', async () => {
    query.mockResolvedValueOnce({ rows: [{ has_private_chat: false, is_blocked: false }] });
    const res = createResponse();

    await controller.createCall({ userId: callerId, body: { calleeId } }, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(query).toHaveBeenCalledTimes(1);
    expect(RtcTokenBuilder.buildTokenWithUid).not.toHaveBeenCalled();
  });

  it('returns a token only for an active call participant', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ channel_name: channelName, agora_uid: null }] })
      .mockResolvedValueOnce({ rows: [{ userId: calleeId, uid: null, status: 'joined' }] });
    const res = createResponse();

    await controller.getCallToken({ userId: calleeId, params: { callId } }, res, jest.fn());

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('cp.user_id = $2'),
      [callId, calleeId, ['offered', 'connected']]
    );
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        appId: config.agora.appId,
        token: 'rtc-token',
        channelName,
        agoraUid: 0,
        participants: [{ userId: calleeId, uid: null, status: 'joined' }],
      },
    });
  });

  it('invites a chat contact to an active call and notifies all joined participants', async () => {
    const inviteeId = '44444444-4444-4444-8444-444444444444';
    query
      .mockResolvedValueOnce({ rows: [{ call_type: 'audio', channel_name: channelName, inviter_status: 'joined' }] })
      .mockResolvedValueOnce({ rows: [{ has_private_chat: true, is_blocked: false }] })
      .mockResolvedValueOnce({ rows: [{ id: inviteeId, full_name: 'Invitee', avatar_url: null, push_token: 'ExponentPushToken[test]' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ user_id: inviteeId, agora_uid: null }] })
      .mockResolvedValueOnce({ rows: [{ full_name: 'Caller', avatar_url: null }] })
      .mockResolvedValueOnce({ rows: [
        { userId: callerId, uid: null, status: 'joined' },
        { userId: calleeId, uid: null, status: 'joined' },
        { userId: inviteeId, uid: null, status: 'invited' },
      ] });
    const res = createResponse();

    await controller.inviteParticipant({
      userId: callerId,
      params: { callId },
      body: { participantId: inviteeId },
    }, res);

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { participant: expect.objectContaining({ userId: inviteeId, status: 'invited' }) },
    });
    expect(socketService.sendToUser).toHaveBeenCalledWith(
      inviteeId,
      'call:ring',
      expect.objectContaining({ callId, fromUserId: callerId })
    );
    expect(notificationService.sendNotification).toHaveBeenCalledWith(
      'ExponentPushToken[test]',
      expect.objectContaining({
        channelId: 'calls',
        ttl: 30,
        data: expect.objectContaining({ type: 'incoming_call', callId }),
      })
    );
    expect(socketService.sendToUser).toHaveBeenCalledWith(
      callerId,
      'call:participants_updated',
      expect.objectContaining({ callId })
    );
  });

  it('returns the complete call history for a valid private conversation peer', async () => {
    const missedCall = { id: callId, caller_id: callerId, callee_id: calleeId, status: 'missed' };
    query.mockResolvedValueOnce({ rows: [missedCall] });
    const res = createResponse();

    await controller.getCallHistory({
      userId: callerId,
      query: { peerId: calleeId },
    }, res);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('(c.caller_id = $1 AND c.callee_id = $2)'),
      [callerId, calleeId]
    );
    expect(res.json).toHaveBeenCalledWith({ success: true, data: [missedCall] });
  });

  it('rejects malformed peer ids when filtering call history', async () => {
    const res = createResponse();

    await controller.getCallHistory({
      userId: callerId,
      query: { peerId: 'not-a-uuid' },
    }, res);

    expect(query).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  });
});
