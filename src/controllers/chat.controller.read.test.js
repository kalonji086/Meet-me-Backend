jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../services/message-read.service', () => ({
  countUnreadMessages: jest.fn(),
  markMessagesAsRead: jest.fn()
}));
jest.mock('../services/notification.service', () => ({ sendNotification: jest.fn() }));
jest.mock('../services/translation.service', () => ({}));
jest.mock('../services/socket.service', () => ({
  broadcast: jest.fn(),
  sendToUser: jest.fn(),
  sendToChat: jest.fn()
}));
jest.mock('../services/storage.service', () => ({}));
jest.mock('../utils/logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const { query } = require('../config/db');
const { markMessagesAsRead } = require('../services/message-read.service');
const socketService = require('../services/socket.service');
const controller = require('./chat.controller');

const chatId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('marking chat messages as read', () => {
  it('clears the user unread count even when read receipts are disabled', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ privacy_settings: { read_receipts: false } }] })
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
    markMessagesAsRead.mockResolvedValueOnce({ newlyReadMessageIds: [], unreadCount: 2 });
    const res = response();

    await controller.markAsRead({ params: { chatId }, userId }, res);

    expect(markMessagesAsRead).toHaveBeenCalledWith(chatId, userId, false);
    expect(res.body.data.unread_count).toBe(2);
    expect(res.body.message).toContain('confirmation masquée');
    expect(socketService.sendToUser).toHaveBeenCalledWith(userId, 'unread_count_updated', { unreadCount: 2 });
    expect(socketService.sendToUser).not.toHaveBeenCalledWith(
      expect.anything(),
      'message_read',
      expect.anything()
    );
  });

  it('does not mark messages read for a user outside the conversation', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ privacy_settings: {} }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = response();

    await controller.markAsRead({ params: { chatId }, userId }, res);

    expect(res.statusCode).toBe(403);
    expect(markMessagesAsRead).not.toHaveBeenCalled();
    expect(socketService.sendToUser).not.toHaveBeenCalled();
  });
});
