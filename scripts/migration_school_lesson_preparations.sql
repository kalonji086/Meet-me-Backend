ALTER TABLE public.school_schedules
  ADD COLUMN IF NOT EXISTS teacher_id UUID
  REFERENCES public.school_account_requests(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS school_schedules_teacher_assignment_idx
  ON public.school_schedules (school_id, teacher_id)
  WHERE teacher_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.school_lesson_preparations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  class_id UUID NOT NULL REFERENCES public.school_classes(id) ON DELETE CASCADE,
  schedule_id UUID NOT NULL REFERENCES public.school_schedules(id) ON DELETE CASCADE,
  author_id UUID NOT NULL REFERENCES public.school_account_requests(id) ON DELETE RESTRICT,
  revision_of_id UUID REFERENCES public.school_lesson_preparations(id) ON DELETE RESTRICT,
  scheduled_date DATE NOT NULL,
  subject TEXT NOT NULL,
  learning_objectives JSONB NOT NULL,
  materials JSONB NOT NULL DEFAULT '[]'::jsonb,
  lesson_steps JSONB NOT NULL,
  assessment JSONB NOT NULL,
  homework JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted', 'corrections_requested', 'approved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_at TIMESTAMPTZ,
  reviewed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS school_lesson_preparations_author_idx
  ON public.school_lesson_preparations (school_id, author_id, scheduled_date DESC);
CREATE INDEX IF NOT EXISTS school_lesson_preparations_review_idx
  ON public.school_lesson_preparations (school_id, status, submitted_at ASC)
  WHERE status = 'submitted';

CREATE TABLE IF NOT EXISTS public.school_lesson_preparation_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  preparation_id UUID NOT NULL REFERENCES public.school_lesson_preparations(id) ON DELETE CASCADE,
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES public.school_account_requests(id) ON DELETE RESTRICT,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('directeur', 'prefet', 'enseignant', 'professeur')),
  action TEXT NOT NULL CHECK (action IN (
    'created', 'revision_created', 'draft_saved', 'submitted', 'approved', 'corrections_requested'
  )),
  note TEXT,
  snapshot JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS school_lesson_preparation_events_history_idx
  ON public.school_lesson_preparation_events (preparation_id, created_at ASC);

CREATE OR REPLACE FUNCTION public.prevent_school_lesson_preparation_event_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Lesson preparation history events are immutable';
END;
$$;

DROP TRIGGER IF EXISTS school_lesson_preparation_events_immutable
  ON public.school_lesson_preparation_events;
CREATE TRIGGER school_lesson_preparation_events_immutable
  BEFORE UPDATE OR DELETE ON public.school_lesson_preparation_events
  FOR EACH ROW EXECUTE FUNCTION public.prevent_school_lesson_preparation_event_mutation();

CREATE OR REPLACE FUNCTION public.prevent_approved_lesson_preparation_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'approved' THEN
    RAISE EXCEPTION 'Approved lesson preparations are immutable; create a revision';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS school_lesson_preparations_approved_immutable
  ON public.school_lesson_preparations;
CREATE TRIGGER school_lesson_preparations_approved_immutable
  BEFORE UPDATE ON public.school_lesson_preparations
  FOR EACH ROW EXECUTE FUNCTION public.prevent_approved_lesson_preparation_mutation();
