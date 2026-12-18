jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../config/db', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));
jest.mock('./mail.service', () => ({}));
jest.mock('./socket.service', () => ({
  broadcast: jest.fn(),
  sendToUser: jest.fn()
}));
jest.mock('./notification.service', () => ({ sendNotification: jest.fn() }));
jest.mock('./message-read.service', () => ({ countUnreadMessages: jest.fn() }));
jest.mock('../utils/logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const { query, pool } = require('../config/db');
const cron = require('node-cron');
const socketService = require('./socket.service');
const notificationService = require('./notification.service');
const { countUnreadMessages } = require('./message-read.service');
const automationService = require('./automation.service');

const scheduledMessageId = '11111111-1111-4111-8111-111111111111';
const chatId = '22222222-2222-4222-8222-222222222222';
const senderId = '33333333-3333-4333-8333-333333333333';
const recipientId = '44444444-4444-4444-8444-444444444444';
const messageId = '55555555-5555-4555-8555-555555555555';

beforeEach(() => {
  jest.clearAllMocks();
  automationService.isInitialized = false;
  countUnreadMessages.mockResolvedValue(0);
});

describe('scheduled message delivery', () => {
  it('starts polling and immediately processes messages that became due while the server was unavailable', async () => {
    query.mockResolvedValue({ rows: [] });

    automationService.initialize();
    await new Promise((resolve) => setImmediate(resolve));

    expect(cron.schedule).toHaveBeenCalledWith('* * * * *', expect.any(Function));
    expect(query.mock.calls.some(([sql]) => sql.includes("scheduled_at <= NOW()"))).toBe(true);
  });

  it('persists due messages once and emits the existing chat event', async () => {
    const scheduled = {
      id: scheduledMessageId,
      chat_id: chatId,
      sender_id: senderId,
      content: 'À bientôt',
      metadata: { reply_to: { id: 'prior-message' } }
    };
    const message = {
      id: messageId,
      chat_id: chatId,
      sender_id: senderId,
      content: scheduled.content,
      type: 'text',
      status: 'sent',
      metadata: { scheduled_message_id: scheduledMessageId }
    };
    const client = {
      query: jest.fn(async (sql) => {
        if (sql.includes('SELECT id, chat_id, sender_id, content, metadata')) return { rows: [scheduled] };
        if (sql.includes('SELECT 1 FROM public.chat_participants')) return { rows: [{ '?column?': 1 }] };
        if (sql.includes('INSERT INTO public.messages')) return { rows: [message] };
        return { rows: [] };
      }),
      release: jest.fn()
    };
    pool.connect.mockResolvedValueOnce(client);
    query.mockImplementation(async (sql) => {
      if (sql.includes('WITH due AS')) return { rows: [{ id: scheduledMessageId }] };
      if (sql.includes('FROM public.chat_participants')) {
        return { rows: [
          { id: senderId, push_token: null },
          { id: recipientId, push_token: 'ExponentPushToken[test]' }
        ] };
      }
      if (sql.includes('SELECT full_name, avatar_url FROM public.profiles')) {
        return { rows: [{ full_name: 'Sender', avatar_url: 'avatar.png' }] };
      }
      return { rows: [] };
    });
    countUnreadMessages.mockResolvedValue(3);

    await automationService.processScheduledMessages();

    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalled();
    expect(socketService.sendToUser).toHaveBeenCalledWith(
      recipientId,
      'new_message',
      expect.objectContaining({
        id: messageId,
        chat_id: chatId,
        sender_name: 'Sender',
        unread_count: 3,
      })
    );
    expect(notificationService.sendNotification).toHaveBeenCalledWith(
      'ExponentPushToken[test]',
      expect.objectContaining({
        body: 'À bientôt',
        badge: 3,
        data: { chatId, type: 'new_message', badge: '3' }
      })
    );
  });

  it('does not open a delivery transaction when no messages are due', async () => {
    query.mockResolvedValue({ rows: [] });

    await automationService.processScheduledMessages();

    expect(pool.connect).not.toHaveBeenCalled();
    expect(socketService.sendToUser).not.toHaveBeenCalled();
  });
});
