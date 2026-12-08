jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../utils/logger', () => ({
  socket: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
}));
jest.mock('../../config/config', () => ({ jwt: { secret: 'test-secret' } }));
jest.mock('jsonwebtoken', () => ({ verify: jest.fn() }));
jest.mock('./notification.service', () => ({}));
jest.mock('./device-session.service', () => ({}));
jest.mock('../utils/schoolParentLinks', () => ({ ensureSchoolParentLinks: jest.fn() }));

const { query } = require('../config/db');
const socketService = require('./socket.service');

const schoolId = '11111111-1111-4111-8111-111111111111';
const groupId = '22222222-2222-4222-8222-222222222222';
const studentId = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  jest.clearAllMocks();
  socketService.io = null;
});

describe('school group socket access', () => {
  it('does not join a group unless the principal is an explicit member', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: groupId }] });
    query.mockResolvedValueOnce({ rows: [] });
    const socket = {
      data: { schoolPrincipal: { schoolId, principalType: 'student', principalId: studentId } },
      emit: jest.fn(),
      join: jest.fn(),
    };

    await socketService.handleSchoolGroupJoin(socket, { groupId });

    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith(
      'school:error',
      expect.objectContaining({ groupId, error: expect.stringMatching(/Accès refusé/) })
    );
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('FROM public.school_communication_group_members'),
      [groupId, 'student', studentId]
    );
  });

  it('removes all active sockets belonging to a removed member', async () => {
    const removedSocket = {
      data: { schoolPrincipal: { principalType: 'student', principalId: studentId } },
      emit: jest.fn(),
      leave: jest.fn().mockResolvedValue(undefined),
    };
    const otherSocket = {
      data: { schoolPrincipal: { principalType: 'student', principalId: '44444444-4444-4444-8444-444444444444' } },
      emit: jest.fn(),
      leave: jest.fn().mockResolvedValue(undefined),
    };
    const fetchSockets = jest.fn().mockResolvedValue([removedSocket, otherSocket]);
    socketService.io = { in: jest.fn().mockReturnValue({ fetchSockets }) };

    await socketService.revokeSchoolGroupMember(groupId, 'student', studentId);

    expect(socketService.io.in).toHaveBeenCalledWith(`school:group:${groupId}`);
    expect(removedSocket.emit).toHaveBeenCalledWith(
      'school:group_access_revoked',
      { groupId, reason: 'membership_removed' }
    );
    expect(removedSocket.leave).toHaveBeenCalledWith(`school:group:${groupId}`);
    expect(otherSocket.emit).not.toHaveBeenCalled();
    expect(otherSocket.leave).not.toHaveBeenCalled();
  });
});
