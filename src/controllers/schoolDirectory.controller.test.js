jest.mock('axios', () => ({
  get: jest.fn(),
  post: jest.fn()
}));
jest.mock('../config/db', () => ({
  pool: { connect: jest.fn() },
  query: jest.fn()
}));
jest.mock('../middleware/error.middleware', () => ({
  asyncHandler: (handler) => handler
}));
jest.mock('../utils/logger', () => ({
  warn: jest.fn(),
  error: jest.fn()
}));
jest.mock('../services/notification.service', () => ({}));
jest.mock('../services/socket.service', () => ({}));

const axios = require('axios');
const { query } = require('../config/db');
const { searchSchools } = require('./schoolDirectory.controller');

const response = () => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
};

describe('school directory local fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns approved Acemia schools when map providers are unavailable', async () => {
    axios.get.mockRejectedValue(new Error('Map provider unavailable'));
    query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{
          id: '10c12e51-225e-4e31-b72b-0b6434b4d2a4',
          school_name: 'École Exemple',
          school_type: 'Secondaire',
          school_address: 'Kasangulu, RDC',
          school_phone: '+243 000 000 000',
          directory_city: null,
          directory_country: null
        }]
      });
    const res = response();

    await searchSchools({ query: { location: 'Kasangulu' } }, res);

    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('FROM public.school_requests sr'),
      ['Kasangulu', 80]
    );
    expect(query.mock.calls[1][0]).toContain("'approved'");
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: expect.objectContaining({
        schools: [expect.objectContaining({
          id: 'registered/10c12e51-225e-4e31-b72b-0b6434b4d2a4',
          name: 'École Exemple',
          source: 'Acemia',
          isRegistered: true
        })]
      })
    });
  });
});
