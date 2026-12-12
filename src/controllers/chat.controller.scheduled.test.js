jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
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
const controller = require('./chat.controller');

const chatId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const scheduledMessageId = '33333333-3333-4333-8333-333333333333';

const response = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('scheduled chat messages', () => {
  it('stores a valid future message with its metadata', async () => {
    const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const metadata = { reply_to: { id: 'existing-message' } };
    query.mockResolvedValueOnce({
      rows: [{
        id: scheduledMessageId,
        chat_id: chatId,
        sender_id: userId,
        content: '  Bonjour  '.trim(),
        scheduled_at: scheduledAt,
        metadata
      }]
    });
    const res = response();

    await controller.scheduleMessage({
      userId,
      body: { chat: chatId, content: '  Bonjour  ', scheduledAt, metadata }
    }, res);

    expect(res.statusCode).toBe(201);
    expect(res.body.data).toEqual(expect.objectContaining({
      id: scheduledMessageId,
      content: 'Bonjour',
      status: 'scheduled',
      type: 'text',
      created_at: scheduledAt
    }));
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO public.scheduled_messages'),
      [chatId, userId, 'Bonjour', scheduledAt, JSON.stringify(metadata)]
    );
  });

  it('rejects a scheduled time in the past', async () => {
    const res = response();

    await controller.scheduleMessage({
      userId,
      body: { chat: chatId, content: 'Trop tard', scheduledAt: new Date(Date.now() - 1000).toISOString() }
    }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('only adds the current sender’s scheduled messages to the chat history', async () => {
    const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: scheduledMessageId,
          chat_id: chatId,
          sender_id: userId,
          content: 'À envoyer plus tard',
          type: 'text',
          status: 'scheduled',
          scheduled_at: scheduledAt,
          created_at: scheduledAt,
          metadata: {}
        }]
      });
    const res = response();

    await controller.getMessages({
      userId,
      params: { chatId },
      query: { page: '1', limit: '50' }
    }, res);

    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].status).toBe('scheduled');
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('s.sender_id = $2'),
      [chatId, userId]
    );
  });

  it('only cancels a message that is still scheduled for its sender', async () => {
    query.mockResolvedValueOnce({ rows: [{ id: scheduledMessageId }] });
    const res = response();

    await controller.cancelScheduledMessage({
      userId,
      params: { scheduledMessageId }
    }, res);

    expect(res.body).toEqual({ success: true, data: { id: scheduledMessageId } });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("status IN ('scheduled', 'failed')"),
      [scheduledMessageId, userId]
    );
  });
});
