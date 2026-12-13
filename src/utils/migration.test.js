jest.mock('../config/db', () => ({ pool: { query: jest.fn() } }));
jest.mock('./logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const { pool } = require('../config/db');
const { ensureCallsSchema, ensureCallParticipantsSchema } = require('./migration');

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

  it('creates and backfills participant records for active calls', async () => {
    pool.query.mockResolvedValue({ rows: [{ calls_table: 'calls' }] });

    await ensureCallParticipantsSchema();

    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE IF NOT EXISTS public.call_participants'));
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("c.status IN ('offered', 'connected')"));
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('call_participants_uid_idx'));
  });
});
