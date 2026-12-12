jest.mock('../config/db', () => ({ pool: { query: jest.fn() } }));
jest.mock('./logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const { pool } = require('../config/db');
const { ensureCallsSchema } = require('./migration');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('calls schema migration', () => {
  it('adds call lifecycle columns when the calls table already exists', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ calls_table: 'calls' }] })
      .mockResolvedValueOnce({ rows: [] });

    await ensureCallsSchema();

    expect(pool.query).toHaveBeenNthCalledWith(2, expect.stringContaining('ADD COLUMN IF NOT EXISTS ended_at'));
  });

  it('does not alter a database where the calls table has not been created yet', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ calls_table: null }] });

    await ensureCallsSchema();

    expect(pool.query).toHaveBeenCalledTimes(1);
  });
});
