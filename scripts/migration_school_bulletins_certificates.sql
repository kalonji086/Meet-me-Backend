-- Country/program settings stay school-specific. Defaults are neutral,
-- editable presentation defaults and do not claim to represent local standards.
CREATE TABLE IF NOT EXISTS public.school_bulletin_configs (
  school_id UUID PRIMARY KEY REFERENCES public.school_requests(id) ON DELETE CASCADE,
  country_code TEXT,
  country_name TEXT,
  program_name TEXT,
  curriculum_name TEXT,
  academic_year TEXT,
  grade_scale JSONB NOT NULL DEFAULT '{"minimum":0,"maximum":100,"label":"Score"}'::jsonb,
  labels JSONB NOT NULL DEFAULT
    '{"student":"Student","school":"School","academicYear":"Academic year","period":"Period","course":"Course","assessment":"Assessment","score":"Score","average":"Average (%)","attendance":"Attendance","present":"Present","absent":"Absent","excused":"Excused","late":"Late"}'::jsonb,
  template JSONB NOT NULL DEFAULT
    '{"type":"neutral","title":"Student learning record","subtitle":"","footer":""}'::jsonb,
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.school_bulletins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  student_id UUID NOT NULL REFERENCES public.school_students(id) ON DELETE CASCADE,
  academic_year TEXT NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  content JSONB NOT NULL,
  generated_by UUID,
  published_by UUID,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT school_bulletins_period_check CHECK (period_start <= period_end)
);

CREATE UNIQUE INDEX IF NOT EXISTS school_bulletins_school_student_period_unique_idx
  ON public.school_bulletins (school_id, student_id, academic_year, period_start, period_end);
CREATE INDEX IF NOT EXISTS school_bulletins_published_student_idx
  ON public.school_bulletins (school_id, student_id, published_at DESC)
  WHERE status = 'published';

CREATE TABLE IF NOT EXISTS public.school_certificates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  student_id UUID NOT NULL REFERENCES public.school_students(id) ON DELETE CASCADE,
  certificate_type TEXT NOT NULL,
  title TEXT NOT NULL,
  academic_year TEXT,
  issued_at DATE NOT NULL DEFAULT CURRENT_DATE,
  verification_reference TEXT NOT NULL,
  content JSONB NOT NULL,
  issued_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT school_certificates_verification_reference_unique UNIQUE (verification_reference)
);

CREATE INDEX IF NOT EXISTS school_certificates_school_student_idx
  ON public.school_certificates (school_id, student_id, issued_at DESC);
