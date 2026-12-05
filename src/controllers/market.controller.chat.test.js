jest.mock('../config/db', () => ({ query: jest.fn() }));
jest.mock('../middleware/error.middleware', () => ({ asyncHandler: handler => handler }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/socket.service', () => ({ sendToUser: jest.fn() }));

const { query } = require('../config/db');
const socketService = require('../services/socket.service');
const marketController = require('./market.controller');

const invoke = async (handler, req) => {
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  await handler(req, res);
  return res;
};

describe('Market conversation messages', () => {
  beforeEach(() => {
    query.mockReset();
    socketService.sendToUser.mockReset();
  });

  it('stores media metadata and notifies the other conversation participant', async () => {
    const storedMessage = {
      id: 'message-1',
      conversation_id: 'conversation-1',
      sender_id: 'customer-1',
      content: 'photo.jpg',
      type: 'image',
      file_url: 'https://storage.example/photo.jpg',
      file_name: 'photo.jpg',
      likes: [],
    };
    query
      .mockResolvedValueOnce({ rows: [{ id: 'conversation-1', customer_id: 'customer-1', user_id: 'business-owner-1' }] })
      .mockResolvedValueOnce({ rows: [storedMessage] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ full_name: 'Client', avatar_url: null }] });

    const response = await invoke(marketController.sendMarketMessage, {
      userId: 'customer-1',
      params: { conversationId: 'conversation-1' },
      body: {
        content: 'photo.jpg',
        type: 'image',
        file_url: 'https://storage.example/photo.jpg',
        file_name: 'photo.jpg',
        file_size: 1200,
        mime_type: 'image/jpeg',
        metadata: { width: 640 },
      },
    });

    expect(response.statusCode).toBe(201);
    expect(query.mock.calls[1][0]).toContain('file_url, file_name, file_size, mime_type, metadata');
    expect(query.mock.calls[1][1]).toEqual([
      'conversation-1',
      'customer-1',
      'photo.jpg',
      'image',
      'https://storage.example/photo.jpg',
      'photo.jpg',
      1200,
      'image/jpeg',
      JSON.stringify({ width: 640 }),
    ]);
    expect(socketService.sendToUser).toHaveBeenCalledWith(
      'business-owner-1',
      'market:new_message',
      expect.objectContaining({ conversationId: 'conversation-1' }),
    );
    expect(response.body.data.full_name).toBe('Client');
  });

  it('rejects a media message without its uploaded file before querying the database', async () => {
    const response = await invoke(marketController.sendMarketMessage, {
      userId: 'customer-1',
      params: { conversationId: 'conversation-1' },
      body: { content: 'Photo', type: 'image' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.body.success).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('persists and broadcasts a message like to the other participant', async () => {
    query
      .mockResolvedValueOnce({ rows: [{ likes: ['customer-1', 'business-owner-1'] }] })
      .mockResolvedValueOnce({ rows: [{ customer_id: 'customer-1', user_id: 'business-owner-1' }] });

    const response = await invoke(marketController.toggleMarketMessageLike, {
      userId: 'customer-1',
      params: { conversationId: 'conversation-1', messageId: 'message-1' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body.data.likes).toEqual(['customer-1', 'business-owner-1']);
    expect(socketService.sendToUser).toHaveBeenCalledWith(
      'business-owner-1',
      'market:message_reaction',
      { conversationId: 'conversation-1', messageId: 'message-1', likes: ['customer-1', 'business-owner-1'] },
    );
  });
});
