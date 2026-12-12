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

const config = require('../../config/config');
const { RtcTokenBuilder } = require('agora-token');
const { query } = require('../config/db');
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
      .mockResolvedValueOnce({ rows: [{ id: callId, created_at: '2025-01-01T00:00:00.000Z' }] });
    const req = { userId: callerId, body: { calleeId, callType: 'audio' } };
    const res = createResponse();

    await controller.createCall(req, res, jest.fn());

    expect(query).toHaveBeenCalledTimes(6);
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
    query.mockResolvedValueOnce({ rows: [{ channel_name: channelName }] });
    const res = createResponse();

    await controller.getCallToken({ userId: calleeId, params: { callId } }, res, jest.fn());

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('AND (caller_id = $2 OR callee_id = $2)'),
      [callId, calleeId, ['offered', 'connected']]
    );
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { appId: config.agora.appId, token: 'rtc-token', channelName },
    });
  });
});
