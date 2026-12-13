jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../services/notification.service', () => ({}));
jest.mock('../services/translation.service', () => ({}));
jest.mock('../services/socket.service', () => ({
  isUserOnline: jest.fn(),
  broadcast: jest.fn(),
  sendToUser: jest.fn(),
  sendToChat: jest.fn()
}));
jest.mock('../services/storage.service', () => ({}));
jest.mock('../utils/logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const { query } = require('../config/db');
const socketService = require('../services/socket.service');
const controller = require('./chat.controller');

const userId = '11111111-1111-4111-8111-111111111111';
const peerId = '22222222-2222-4222-8222-222222222222';
const chatId = '33333333-3333-4333-8333-333333333333';
const response = () => ({ json: jest.fn() });

beforeEach(() => {
  jest.clearAllMocks();
});

describe('chat presence', () => {
  it('uses active sockets for private chat presence while respecting last-seen privacy', async () => {
    query.mockResolvedValueOnce({
      rows: [
        {
          id: chatId,
          other_user: { id: peerId, status: 'offline', presence_visible: true }
        },
        {
          id: '44444444-4444-4444-8444-444444444444',
          other_user: { id: '55555555-5555-4555-8555-555555555555', status: 'online', presence_visible: false }
        }
      ]
    });
    socketService.isUserOnline.mockReturnValue(true);
    const res = response();

    await controller.getChats({ userId, query: {} }, res);

    expect(socketService.isUserOnline).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: [
        expect.objectContaining({
          other_user: expect.objectContaining({ id: peerId, is_online: true, status: 'online' })
        }),
        expect.objectContaining({
          other_user: expect.objectContaining({
            id: '55555555-5555-4555-8555-555555555555',
            is_online: false,
            status: 'offline'
          })
        })
      ]
    });
  });

  it('returns real-time presence for chat participants', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ id: chatId, type: 'private' }] })
      .mockResolvedValueOnce({
        rows: [{
          id: peerId,
          status: 'offline',
          presence_visible: true,
          last_seen: null
        }]
      });
    socketService.isUserOnline.mockReturnValue(true);
    const res = response();

    await controller.getChatDetails({ params: { chatId }, userId }, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: expect.objectContaining({
        participants: [
          expect.objectContaining({ id: peerId, is_online: true, status: 'online' })
        ]
      })
    });
  });
});
