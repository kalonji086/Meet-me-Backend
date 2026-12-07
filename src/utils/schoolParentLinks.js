const { query } = require('../config/db');

let ensured = false;

const ensureSchoolParentLinks = async () => {
  if (ensured) return;
  await query(`
    CREATE TABLE IF NOT EXISTS public.school_parent_students (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
      parent_id UUID NOT NULL REFERENCES public.school_parent_accounts(id) ON DELETE CASCADE,
      student_id UUID NOT NULL REFERENCES public.school_students(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (parent_id, student_id)
    )
  `);
  await query(`
    INSERT INTO public.school_parent_students (school_id, parent_id, student_id)
    SELECT school_id, id, student_id
    FROM public.school_parent_accounts
    WHERE student_id IS NOT NULL
    ON CONFLICT (parent_id, student_id) DO NOTHING
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_school_parent_students_parent
    ON public.school_parent_students (school_id, parent_id, student_id)
  `);
  ensured = true;
};

module.exports = { ensureSchoolParentLinks };
