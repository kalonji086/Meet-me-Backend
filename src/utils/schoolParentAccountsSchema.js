const { pool } = require('../config/db');

const ensureSchoolParentAccountStudentForeignKey = async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['school_parent_accounts_student_id_fkey']
    );
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conname = 'school_parent_accounts_student_id_fkey'
            AND conrelid = 'public.school_parent_accounts'::regclass
            AND (confrelid <> 'public.school_students'::regclass OR confdeltype <> 'n')
        ) THEN
          ALTER TABLE public.school_parent_accounts
            DROP CONSTRAINT school_parent_accounts_student_id_fkey;
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint
          WHERE conname = 'school_parent_accounts_student_id_fkey'
            AND conrelid = 'public.school_parent_accounts'::regclass
        ) THEN
          ALTER TABLE public.school_parent_accounts
            ADD CONSTRAINT school_parent_accounts_student_id_fkey
            FOREIGN KEY (student_id) REFERENCES public.school_students(id) ON DELETE SET NULL;
        END IF;
      END;
      $$
    `);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};

module.exports = { ensureSchoolParentAccountStudentForeignKey };
