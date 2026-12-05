CREATE TABLE IF NOT EXISTS public.school_canteen_menu (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  category TEXT,
  price NUMERIC(14, 4) NOT NULL CHECK (price >= 0),
  currency_code CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency_code ~ '^[A-Z]{3}$'),
  available_on DATE,
  stock_quantity INTEGER CHECK (stock_quantity IS NULL OR stock_quantity >= 0),
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID,
  created_by_type TEXT CHECK (created_by_type IS NULL OR created_by_type IN ('promoter', 'staff')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS school_canteen_menu_published_idx
  ON public.school_canteen_menu (school_id, is_published, available_on);

CREATE TABLE IF NOT EXISTS public.school_canteen_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  student_id UUID NOT NULL REFERENCES public.school_students(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'completed', 'rejected', 'cancelled')),
  total_amount NUMERIC(14, 4) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  currency_code CHAR(3) NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS school_canteen_orders_school_created_idx
  ON public.school_canteen_orders (school_id, created_at DESC);
CREATE INDEX IF NOT EXISTS school_canteen_orders_student_idx
  ON public.school_canteen_orders (student_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.school_canteen_order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.school_canteen_orders(id) ON DELETE CASCADE,
  menu_item_id UUID NOT NULL REFERENCES public.school_canteen_menu(id) ON DELETE RESTRICT,
  item_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(14, 4) NOT NULL CHECK (unit_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, menu_item_id)
);

CREATE INDEX IF NOT EXISTS school_canteen_order_items_menu_idx
  ON public.school_canteen_order_items (menu_item_id);

CREATE TABLE IF NOT EXISTS public.school_transport_services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  service_name TEXT NOT NULL,
  route_name TEXT NOT NULL,
  description TEXT,
  vehicle_name TEXT,
  departure_time TEXT,
  fare_amount NUMERIC(14, 4) NOT NULL DEFAULT 0 CHECK (fare_amount >= 0),
  currency_code CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency_code ~ '^[A-Z]{3}$'),
  capacity INTEGER NOT NULL CHECK (capacity > 0),
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID,
  created_by_type TEXT CHECK (created_by_type IS NULL OR created_by_type IN ('promoter', 'staff')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS school_transport_services_available_idx
  ON public.school_transport_services (school_id, is_available, route_name);

CREATE TABLE IF NOT EXISTS public.school_transport_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  student_id UUID NOT NULL REFERENCES public.school_students(id) ON DELETE CASCADE,
  service_id UUID NOT NULL REFERENCES public.school_transport_services(id) ON DELETE RESTRICT,
  total_amount NUMERIC(14, 4) NOT NULL CHECK (total_amount >= 0),
  currency_code CHAR(3) NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS school_transport_requests_school_created_idx
  ON public.school_transport_requests (school_id, created_at DESC);
CREATE INDEX IF NOT EXISTS school_transport_requests_service_status_idx
  ON public.school_transport_requests (service_id, status);
CREATE INDEX IF NOT EXISTS school_transport_requests_student_idx
  ON public.school_transport_requests (student_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.school_canteen_transport_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES public.school_requests(id) ON DELETE CASCADE,
  student_id UUID NOT NULL REFERENCES public.school_students(id) ON DELETE CASCADE,
  order_id UUID REFERENCES public.school_canteen_orders(id) ON DELETE CASCADE,
  transport_request_id UUID REFERENCES public.school_transport_requests(id) ON DELETE CASCADE,
  declared_amount NUMERIC(14, 4) NOT NULL CHECK (declared_amount > 0),
  currency_code CHAR(3) NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  transaction_reference TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'rejected')),
  submitted_by UUID NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by UUID,
  reviewed_by_type TEXT CHECK (reviewed_by_type IS NULL OR reviewed_by_type IN ('promoter', 'staff')),
  reviewed_at TIMESTAMPTZ,
  receipt_number TEXT UNIQUE,
  decision_note TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((order_id IS NOT NULL AND transport_request_id IS NULL) OR
         (order_id IS NULL AND transport_request_id IS NOT NULL)),
  CHECK ((status = 'accepted' AND reviewed_by IS NOT NULL AND reviewed_by_type IS NOT NULL AND reviewed_at IS NOT NULL AND receipt_number IS NOT NULL) OR
         (status <> 'accepted' AND receipt_number IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS school_canteen_transport_payment_reference_idx
  ON public.school_canteen_transport_payments (LOWER(transaction_reference));
CREATE INDEX IF NOT EXISTS school_canteen_transport_payments_school_status_idx
  ON public.school_canteen_transport_payments (school_id, status, submitted_at DESC);
CREATE INDEX IF NOT EXISTS school_canteen_transport_payments_order_idx
  ON public.school_canteen_transport_payments (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS school_canteen_transport_payments_request_idx
  ON public.school_canteen_transport_payments (transport_request_id) WHERE transport_request_id IS NOT NULL;
