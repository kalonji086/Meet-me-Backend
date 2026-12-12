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

    await notificationService.sendNotification('ExponentPushToken[test]', {
      title: 'Message',
      body: 'A new message',
      badge: 4,
    });

    messages = mockExpo.chunkPushNotifications.mock.calls[1][0];
    expect(messages[0].badge).toBe(4);
  });
});
