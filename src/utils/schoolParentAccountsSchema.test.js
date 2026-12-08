jest.mock('../config/db', () => ({
  pool: { connect: jest.fn() }
}));

const { pool } = require('../config/db');
const { ensureSchoolParentAccountStudentForeignKey } = require('./schoolParentAccountsSchema');

describe('school parent account schema', () => {
  it('serializes and safely repairs the nullable student foreign key', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [] }), release: jest.fn() };
    pool.connect.mockResolvedValue(client);

    await ensureSchoolParentAccountStudentForeignKey();

    expect(client.query.mock.calls.map(([sql]) => sql.trim().split(/\s+/)[0])).toEqual([
      'BEGIN',
      'SELECT',
      'DO',
      'COMMIT'
    ]);
    expect(client.query).toHaveBeenNthCalledWith(
      2,
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['school_parent_accounts_student_id_fkey']
    );
    expect(client.query.mock.calls[2][0]).toContain("confdeltype <> 'n'");
    expect(client.query.mock.calls[2][0]).toContain('ON DELETE SET NULL');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
