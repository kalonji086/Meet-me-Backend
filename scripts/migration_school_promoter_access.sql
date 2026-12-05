-- School Promoter Access. Runs after the existing school migrations.

ALTER TABLE public.school_account_requests
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.school_account_requests
  ADD COLUMN IF NOT EXISTS termination_requested_at TIMESTAMPTZ;
ALTER TABLE public.school_account_requests
  ADD COLUMN IF NOT EXISTS termination_scheduled_at TIMESTAMPTZ;
ALTER TABLE public.school_account_requests
  ADD COLUMN IF NOT EXISTS termination_cancelled_at TIMESTAMPTZ;
ALTER TABLE public.school_account_requests
  ADD COLUMN IF NOT EXISTS termination_confirmed_at TIMESTAMPTZ;

UPDATE public.school_account_requests SET is_active = TRUE WHERE is_active IS NULL;
ALTER TABLE public.school_account_requests
  ALTER COLUMN is_active SET DEFAULT TRUE,
  ALTER COLUMN is_active SET NOT NULL;

CREATE TABLE IF NOT EXISTS public.school_staff_module_assignments (
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  staff_id UUID NOT NULL REFERENCES public.school_account_requests(id) ON DELETE CASCADE,
  modules TEXT[] NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (school_id, staff_id)
);

CREATE TABLE IF NOT EXISTS public.school_task_delegations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  assigned_staff_id UUID,
  created_by UUID NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled')),
  due_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.school_access_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL,
  staff_id UUID NOT NULL,
  actor_id UUID,
  action_type TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_school_task_delegations_school
  ON public.school_task_delegations (school_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_school_task_delegations_assignee
  ON public.school_task_delegations (school_id, assigned_staff_id, status);
CREATE INDEX IF NOT EXISTS idx_school_access_audit_staff
  ON public.school_access_audit (staff_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_school_access_audit_termination_confirmed
  ON public.school_access_audit (staff_id)
  WHERE action_type = 'termination_confirmed';
