jest.mock('expo-server-sdk', () => {
  const mockExpo = {
    chunkPushNotifications: jest.fn((messages) => [messages]),
    sendPushNotificationsAsync: jest.fn().mockResolvedValue([]),
  };
  return {
    Expo: Object.assign(jest.fn(() => mockExpo), {
      isExpoPushToken: jest.fn(() => true),
    }),
    mockExpo,
  };
});
jest.mock('../utils/logger', () => ({ error: jest.fn(), info: jest.fn() }));

const { mockExpo } = require('expo-server-sdk');
const notificationService = require('./notification.service');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('notification badge payload', () => {
  it('only overrides the existing icon badge when a count is provided', async () => {
    await notificationService.sendNotification('ExponentPushToken[test]', {
      title: 'Update',
      body: 'A notification',
    });

    let messages = mockExpo.chunkPushNotifications.mock.calls[0][0];
    expect(messages[0]).not.toHaveProperty('badge');
    expect(messages[0].channelId).toBe('messages');

    await notificationService.sendNotification('ExponentPushToken[test]', {
      title: 'Message',
      body: 'A new message',
      badge: 4,
      data: { chatId: 'chat-id', type: 'new_message', badge: '4' },
    });

    messages = mockExpo.chunkPushNotifications.mock.calls[1][0];
    expect(messages[0].badge).toBe(4);
    expect(messages[0].data).toEqual({ chatId: 'chat-id', type: 'new_message', badge: '4' });
  });

  it('uses the calls notification channel and expiry for incoming call pushes', async () => {
    await notificationService.sendNotification('ExponentPushToken[test]', {
      title: 'Caller',
      body: 'Appel audio entrant',
      channelId: 'calls',
      ttl: 30,
      data: { type: 'incoming_call', callId: 'call-id' },
    });

    const messages = mockExpo.chunkPushNotifications.mock.calls[0][0];
    expect(messages[0]).toMatchObject({
      channelId: 'calls',
      ttl: 30,
      data: { type: 'incoming_call', callId: 'call-id' },
    });
  });
});
