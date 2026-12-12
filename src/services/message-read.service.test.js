jest.mock('../config/db', () => ({ query: jest.fn() }));

const { query } = require('../config/db');
const { countUnreadMessages, markMessagesAsRead } = require('./message-read.service');

const chatId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const messageId = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('message read tracking', () => {
  it('counts only unread messages for the requested participant', async () => {
    query.mockResolvedValueOnce({ rows: [{ count: '4' }] });

    await expect(countUnreadMessages(userId)).resolves.toBe(4);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('mr.message_id = m.id AND mr.user_id = $1'),
      [userId]
    );
    expect(query.mock.calls[0][0]).toContain("m.status != 'read'");
  });

  it('records a private read without publishing a receipt or changing shared status', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ message_id: messageId }] })
      .mockResolvedValueOnce({ rows: [{ count: '2' }] });

    await expect(markMessagesAsRead(chatId, userId, false)).resolves.toEqual({
      newlyReadMessageIds: [],
      unreadCount: 2,
    });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][1]).toEqual([chatId, userId, false, null]);
    expect(query.mock.calls[0][0]).toContain('ON CONFLICT (message_id, user_id) DO NOTHING');
  });

  it('changes shared status only after every participant has a visible receipt', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ message_id: messageId }] })
      .mockResolvedValueOnce({ rows: [{ id: messageId, sender_id: userId, chat_id: chatId }] })
      .mockResolvedValueOnce({ rows: [{ count: '0' }] });

    const result = await markMessagesAsRead(chatId, userId, true, messageId);

    expect(result).toEqual({
      newlyReadMessageIds: [messageId],
      unreadCount: 0,
    });
    expect(query.mock.calls[1][0]).toContain('cp.user_id != m.sender_id');
    expect(query.mock.calls[1][0]).toContain('mr.is_visible = TRUE');
  });
});
