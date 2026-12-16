jest.mock('../config/db', () => ({ query: jest.fn(), pool: {} }));
jest.mock('../middleware/error.middleware', () => ({ asyncHandler: handler => handler }));
jest.mock('../services/socket.service', () => ({ broadcast: jest.fn(), emitToUser: jest.fn() }));
jest.mock('../services/mail.service', () => ({}));
jest.mock('../utils/logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
jest.mock('./employer.controller', () => ({}));
jest.mock('../services/device-session.service', () => ({}));

const {
  getLatestAppVersion,
  isVersionGreaterOrEqual,
} = require('./admin.controller');

describe('app version reporting', () => {
  it('uses the highest reported version instead of a stale server value', () => {
    expect(getLatestAppVersion(['93.0.0', '8.0.2', '96.0.0'])).toBe('96.0.0');
    expect(getLatestAppVersion(['96.0.0', '97.0.0'])).toBe('97.0.0');
  });

  it('compares numeric version segments and rejects malformed versions', () => {
    expect(isVersionGreaterOrEqual('96.0.0', '93.0.0')).toBe(true);
    expect(isVersionGreaterOrEqual('96.0.0', '96.0.0')).toBe(true);
    expect(isVersionGreaterOrEqual('96.0.0', '97.0.0')).toBe(false);
    expect(isVersionGreaterOrEqual('96.invalid.0', '93.0.0')).toBe(false);
  });
});
