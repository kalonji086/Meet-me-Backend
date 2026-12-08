const crypto = require('crypto');
const { query, pool } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');
const socketService = require('../services/socket.service');
const broadcastPortalUpdate = (schoolId, type, details = {}) => {
  socketService.broadcastSchool(schoolId, 'school:portal_updated', {
    type,
    ...details,
    updatedAt: new Date().toISOString()
  });
};

const APPROVED_SCHOOL_STATUSES = ['approuve', 'approuvé'];
const MANAGER_ROLES = new Set(['promoter', 'directeur', 'prefet']);
const ORDER_STATUSES = new Set(['pending', 'accepted', 'preparing', 'ready', 'completed', 'rejected', 'cancelled']);
const REQUEST_STATUSES = new Set(['pending', 'accepted', 'rejected', 'cancelled']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONEY_PATTERN = /^\d{1,10}(?:\.\d{1,4})?$/;

const responseError = (res, status, error) => res.status(status).json({ success: false, error });
const isUuid = (value) => typeof value === 'string' && UUID_PATTERN.test(value);
const isMoney = (value, { allowZero = false } = {}) => (
  (typeof value === 'number' || typeof value === 'string') &&
  MONEY_PATTERN.test(String(value)) &&
  Number.isFinite(Number(value)) &&
  (allowZero || Number(value) > 0)
);
const resolveActor = async (req) => {
  const session = req.schoolSession;
  if (session?.schoolSession && session.principalType === 'parent' && session.role === 'parent') {
    if (!isUuid(session.schoolId) || !isUuid(session.principalId)) return null;
    const requestedStudentId = req.query?.studentId || req.body?.studentId || null;
    if (requestedStudentId && !isUuid(requestedStudentId)) return null;
    const result = await query(
      `SELECT sr.id AS school_id, pa.id AS parent_id, s.id AS student_id, s.full_name AS student_name
       FROM public.school_requests sr
       JOIN public.school_parent_accounts pa
         ON pa.school_id = sr.id AND pa.id = $2 AND pa.is_active = TRUE
       JOIN public.school_parent_students ps
         ON ps.school_id = sr.id AND ps.parent_id = pa.id
       JOIN public.school_students s
         ON s.school_id = sr.id AND s.id = ps.student_id AND COALESCE(s.is_active, TRUE) = TRUE
       WHERE sr.id = $1 AND LOWER(sr.status) IN ('approuve', 'approuvé')
         AND ($3::uuid IS NULL OR s.id = $3::uuid)
       ORDER BY CASE WHEN s.id = pa.student_id THEN 0 ELSE 1 END
       LIMIT 1`,
      [session.schoolId, session.principalId, requestedStudentId]
    );
    if (!result.rows[0]) return null;
    return { type: 'parent', role: 'parent', schoolId: result.rows[0].school_id, studentId: result.rows[0].student_id, principalId: result.rows[0].parent_id };
  }

  if (session?.schoolSession && session.principalType === 'staff') {
    const role = String(session.role || '').trim().toLowerCase();
    if (!MANAGER_ROLES.has(role) || !isUuid(session.schoolId) || !isUuid(session.principalId)) return null;
    const result = await query(
      `SELECT sr.id AS school_id, sar.id AS staff_id
       FROM public.school_requests sr
       JOIN public.school_account_requests sar ON sar.school_id = sr.id
       WHERE sr.id = $1 AND sar.id = $2 AND sar.role = $3
         AND LOWER(sar.status) IN ('approuve', 'approuvé')
         AND LOWER(sr.status) IN ('approuve', 'approuvé')`,
      [session.schoolId, session.principalId, role]
    );
    if (!result.rows[0]) return null;
    return { type: 'staff', role, schoolId: result.rows[0].school_id, principalId: result.rows[0].staff_id };
  }

  if (!session && isUuid(req.userId)) {
    const result = await query(
      `SELECT id AS school_id
       FROM public.school_requests
       WHERE user_id = $1 AND LOWER(status) IN ('approuve', 'approuvé')
       ORDER BY created_at DESC LIMIT 1`,
      [req.userId]
    );
    if (!result.rows[0]) return null;
    return { type: 'promoter', role: 'promoter', schoolId: result.rows[0].school_id, principalId: req.userId };
  }
  return null;
};

const withActor = (allowedTypes, handler) => asyncHandler(async (req, res) => {
  const actor = await resolveActor(req);
  if (!actor) return responseError(res, 403, 'Compte scolaire actif requis.');
  if (!allowedTypes.includes(actor.type) || (actor.type !== 'parent' && !MANAGER_ROLES.has(actor.role))) {
    return responseError(res, 403, 'Votre rôle ne permet pas cette action.');
  }
  return handler(req, res, actor);
});

const withTransaction = async (handler) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await handler(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (_) { /* preserve the original error */ }
    throw error;
  } finally {
    client.release();
  }
};

const cleanText = (value, maxLength) => (
  typeof value === 'string' && value.trim().length <= maxLength ? value.trim() : null
);
const parseCurrency = (value) => (
  value === undefined ? 'USD' :
    (typeof value === 'string' && /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase() : null)
);
const parseDate = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : false;
};

const getPublishedMeals = withActor(['parent'], async (_req, res, actor) => {
  const result = await query(
    `SELECT m.id, m.name, m.description, m.category, m.price, m.currency_code,
            m.available_on, m.stock_quantity, m.updated_at,
            CASE WHEN m.stock_quantity IS NULL THEN NULL
                 ELSE GREATEST(m.stock_quantity - COALESCE((
                   SELECT SUM(oi.quantity)
                   FROM public.school_canteen_order_items oi
                   JOIN public.school_canteen_orders o ON o.id = oi.order_id
                   WHERE oi.menu_item_id = m.id AND o.status NOT IN ('rejected', 'cancelled')
                 ), 0), 0)::int
            END AS available_quantity
     FROM public.school_canteen_menu m
     WHERE m.school_id = $1 AND m.is_published = TRUE
       AND (m.available_on IS NULL OR m.available_on >= CURRENT_DATE)
     ORDER BY m.available_on NULLS FIRST, m.name`,
    [actor.schoolId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const getAvailableTransport = withActor(['parent'], async (_req, res, actor) => {
  const result = await query(
    `SELECT t.id, t.service_name, t.route_name, t.description, t.vehicle_name,
            t.departure_time, t.fare_amount, t.currency_code, t.capacity, t.updated_at,
            GREATEST(t.capacity - COALESCE((
              SELECT COUNT(*) FROM public.school_transport_requests r
              WHERE r.service_id = t.id AND r.status IN ('pending', 'accepted')
            ), 0), 0)::int AS available_seats
     FROM public.school_transport_services t
     WHERE t.school_id = $1 AND t.is_available = TRUE
       AND t.capacity > COALESCE((
         SELECT COUNT(*) FROM public.school_transport_requests r
         WHERE r.service_id = t.id AND r.status IN ('pending', 'accepted')
       ), 0)
     ORDER BY t.route_name, t.service_name`,
    [actor.schoolId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const createCanteenOrder = withActor(['parent'], async (req, res, actor) => {
  const items = req.body?.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 30) {
    return responseError(res, 400, 'items doit contenir entre 1 et 30 repas.');
  }
  const normalized = [];
  const seen = new Set();
  for (const item of items) {
    if (!isUuid(item?.menuItemId) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100 || seen.has(item.menuItemId)) {
      return responseError(res, 400, 'Chaque repas doit avoir un menuItemId valide, une quantité de 1 à 100 et être unique.');
    }
    seen.add(item.menuItemId);
    normalized.push({ id: item.menuItemId, quantity: item.quantity });
  }

  const order = await withTransaction(async (client) => {
    const menuResult = await client.query(
      `SELECT id, name, price, currency_code, stock_quantity
       FROM public.school_canteen_menu
       WHERE school_id = $1 AND is_published = TRUE AND id = ANY($2::uuid[])
         AND (available_on IS NULL OR available_on >= CURRENT_DATE)
       ORDER BY id FOR UPDATE`,
      [actor.schoolId, normalized.map((item) => item.id)]
    );
    if (menuResult.rows.length !== normalized.length) return { error: 'Un ou plusieurs repas ne sont plus disponibles.', status: 409 };
    const menuById = new Map(menuResult.rows.map((row) => [row.id, row]));
    for (const item of normalized) {
      const menu = menuById.get(item.id);
      if (menu.stock_quantity !== null) {
        const reserved = await client.query(
          `SELECT COALESCE(SUM(oi.quantity), 0)::int AS reserved
           FROM public.school_canteen_order_items oi
           JOIN public.school_canteen_orders o ON o.id = oi.order_id
           WHERE oi.menu_item_id = $1 AND o.status NOT IN ('rejected', 'cancelled')`,
          [item.id]
        );
        if (Number(reserved.rows[0].reserved) + item.quantity > Number(menu.stock_quantity)) {
          return { error: `Stock insuffisant pour le repas ${item.id}.`, status: 409 };
        }
      }
    }
    const currencies = new Set(menuResult.rows.map((row) => row.currency_code));
    if (currencies.size > 1) return { error: 'Tous les repas de la commande doivent utiliser la même devise.', status: 400 };
    const orderResult = await client.query(
      `INSERT INTO public.school_canteen_orders (school_id, student_id, status, currency_code)
       VALUES ($1, $2, 'pending', $3) RETURNING id, status, currency_code, created_at, updated_at`,
      [actor.schoolId, actor.studentId, menuResult.rows[0].currency_code]
    );
    for (const item of normalized) {
      const menu = menuById.get(item.id);
      await client.query(
        `INSERT INTO public.school_canteen_order_items (order_id, menu_item_id, item_name, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5)`,
        [orderResult.rows[0].id, item.id, menu.name, item.quantity, menu.price]
      );
    }
    const total = await client.query(
      `UPDATE public.school_canteen_orders
       SET total_amount = (SELECT COALESCE(SUM(quantity * unit_price), 0) FROM public.school_canteen_order_items WHERE order_id = $1),
           updated_at = NOW()
       WHERE id = $1
       RETURNING total_amount`,
      [orderResult.rows[0].id]
    );
    return { ...orderResult.rows[0], total_amount: total.rows[0].total_amount, items: normalized };
  });
  if (order.error) return responseError(res, order.status, order.error);
  broadcastPortalUpdate(actor.schoolId, 'canteen_order', { id: order.id, studentId: actor.studentId });
  return res.status(201).json({ success: true, data: order });
});

const getMyOrders = withActor(['parent'], async (_req, res, actor) => {
  const result = await query(
    `SELECT o.id, o.status, o.total_amount, o.currency_code, o.created_at, o.updated_at,
            COALESCE(json_agg(json_build_object(
              'menuItemId', oi.menu_item_id, 'name', oi.item_name,
              'quantity', oi.quantity, 'unitPrice', oi.unit_price
            )) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
     FROM public.school_canteen_orders o
     LEFT JOIN public.school_canteen_order_items oi ON oi.order_id = o.id
     WHERE o.school_id = $1 AND o.student_id = $2
     GROUP BY o.id ORDER BY o.created_at DESC LIMIT 100`,
    [actor.schoolId, actor.studentId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const createTransportRequest = withActor(['parent'], async (req, res, actor) => {
  const serviceId = req.body?.serviceId;
  if (!isUuid(serviceId)) return responseError(res, 400, 'serviceId valide requis.');
  const request = await withTransaction(async (client) => {
    const service = await client.query(
      `SELECT id, fare_amount, currency_code, capacity
       FROM public.school_transport_services
       WHERE id = $1 AND school_id = $2 AND is_available = TRUE
       FOR UPDATE`,
      [serviceId, actor.schoolId]
    );
    if (!service.rows[0]) return { error: 'Service de transport introuvable ou indisponible.', status: 404 };
    const occupied = await client.query(
      `SELECT COUNT(*)::int AS count FROM public.school_transport_requests
       WHERE service_id = $1 AND status IN ('pending', 'accepted')`,
      [serviceId]
    );
    if (occupied.rows[0].count >= service.rows[0].capacity) {
      return { error: 'Aucune place disponible sur ce service.', status: 409 };
    }
    const existing = await client.query(
      `SELECT 1 FROM public.school_transport_requests
       WHERE service_id = $1 AND student_id = $2 AND status IN ('pending', 'accepted')
       LIMIT 1`,
      [serviceId, actor.studentId]
    );
    if (existing.rows.length) return { error: 'Cet élève a déjà une demande active pour ce service.', status: 409 };
    const created = await client.query(
      `INSERT INTO public.school_transport_requests
         (school_id, student_id, service_id, total_amount, currency_code, status)
       VALUES ($1, $2, $3, $4, $5, 'pending')
       RETURNING id, service_id, total_amount, currency_code, status, created_at, updated_at`,
      [actor.schoolId, actor.studentId, serviceId, service.rows[0].fare_amount, service.rows[0].currency_code]
    );
    return created.rows[0];
  });
  if (request.error) return responseError(res, request.status, request.error);
  broadcastPortalUpdate(actor.schoolId, 'transport_request', { id: request.id, studentId: actor.studentId });
  return res.status(201).json({ success: true, data: request });
});

const getMyTransportRequests = withActor(['parent'], async (_req, res, actor) => {
  const result = await query(
    `SELECT r.id, r.service_id, t.service_name, t.route_name, t.departure_time,
            r.status, r.total_amount, r.currency_code, r.created_at, r.updated_at
     FROM public.school_transport_requests r
     JOIN public.school_transport_services t ON t.id = r.service_id AND t.school_id = r.school_id
     WHERE r.school_id = $1 AND r.student_id = $2
     ORDER BY r.created_at DESC LIMIT 100`,
    [actor.schoolId, actor.studentId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const submitPayment = (entityType) => withActor(['parent'], async (req, res, actor) => {
  const entityId = req.params[entityType === 'order' ? 'orderId' : 'requestId'];
  const amount = req.body?.amount;
  const reference = cleanText(req.body?.transactionReference, 160);
  if (!isUuid(entityId) || !isMoney(amount) || !reference || reference.length > 160 || /[\u0000-\u001f]/.test(reference)) {
    return responseError(res, 400, 'Identifiant, montant positif et transactionReference valides requis.');
  }

  try {
    const payment = await withTransaction(async (client) => {
      const entityTable = entityType === 'order' ? 'school_canteen_orders' : 'school_transport_requests';
      const fkColumn = entityType === 'order' ? 'order_id' : 'transport_request_id';
      const locked = await client.query(
        `SELECT id, total_amount, currency_code FROM public.${entityTable}
         WHERE id = $1 AND school_id = $2 AND student_id = $3 AND status NOT IN ('rejected', 'cancelled')
         FOR UPDATE`,
        [entityId, actor.schoolId, actor.studentId]
      );
      if (!locked.rows[0]) return { error: 'Commande ou demande introuvable.', status: 404 };
      const amountCheck = await client.query(
        `SELECT COALESCE(SUM(declared_amount), 0) + $2::numeric <= $3::numeric AS within_total
         FROM public.school_canteen_transport_payments
         WHERE ${fkColumn} = $1 AND status <> 'rejected'`,
        [entityId, amount, locked.rows[0].total_amount]
      );
      if (!amountCheck.rows[0].within_total) return { error: 'Le montant déclaré dépasse le solde de la commande ou demande.', status: 400 };
      const inserted = await client.query(
        `INSERT INTO public.school_canteen_transport_payments
           (school_id, student_id, ${fkColumn}, declared_amount, currency_code, transaction_reference, submitted_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, declared_amount, currency_code, transaction_reference, status, submitted_at, updated_at`,
        [actor.schoolId, actor.studentId, entityId, amount, locked.rows[0].currency_code, reference, actor.principalId]
      );
      return inserted.rows[0];
    });
    if (payment.error) return responseError(res, payment.status, payment.error);
    broadcastPortalUpdate(actor.schoolId, 'canteen_transport_payment', {
      id: payment.id,
      studentId: actor.studentId
    });
    return res.status(201).json({
      success: true,
      data: payment,
      message: 'Déclaration enregistrée, en attente de vérification par l’école.'
    });
  } catch (error) {
    if (error.code === '23505') return responseError(res, 409, 'Cette référence de transaction a déjà été déclarée.');
    throw error;
  }
});

const validateMenuBody = (body) => {
  const name = cleanText(body.name, 160);
  const description = body.description === undefined ? null : cleanText(body.description, 2000);
  const category = body.category === undefined ? null : cleanText(body.category, 80);
  const currencyCode = parseCurrency(body.currencyCode);
  const availableOn = parseDate(body.availableOn);
  const stockQuantity = body.stockQuantity === undefined ? null : body.stockQuantity;
  if (!name || (body.description !== undefined && description === null) ||
      (body.category !== undefined && category === null) || !isMoney(body.price, { allowZero: true }) ||
      !currencyCode || availableOn === false ||
      (stockQuantity !== null && (!Number.isInteger(stockQuantity) || stockQuantity < 0))) return null;
  return { name, description, category, price: body.price, currencyCode, availableOn, stockQuantity };
};

const createMenuItem = withActor(['promoter', 'staff'], async (req, res, actor) => {
  const value = validateMenuBody(req.body || {});
  if (!value) return responseError(res, 400, 'Nom, prix, devise, disponibilité ou stock invalide.');
  const result = await query(
    `INSERT INTO public.school_canteen_menu
       (school_id, name, description, category, price, currency_code, available_on, stock_quantity, created_by, created_by_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [actor.schoolId, value.name, value.description, value.category, value.price, value.currencyCode, value.availableOn, value.stockQuantity, actor.principalId, actor.type]
  );
  if (result.rows[0]?.is_published) {
    broadcastPortalUpdate(actor.schoolId, 'canteen_menu', {
      id: result.rows[0].id,
      published: true
    });
  }
  return res.status(201).json({ success: true, data: result.rows[0] });
});

const getMenuItems = withActor(['promoter', 'staff'], async (_req, res, actor) => {
  const result = await query(
    `SELECT m.id, m.name, m.description, m.category, m.price, m.currency_code,
            m.available_on, m.stock_quantity, m.is_published, m.created_by,
            m.created_by_type, m.created_at, m.updated_at
     FROM public.school_canteen_menu m
     WHERE m.school_id = $1 ORDER BY m.available_on DESC NULLS LAST, m.created_at DESC`,
    [actor.schoolId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const updateMenuItem = withActor(['promoter', 'staff'], async (req, res, actor) => {
  const id = req.params.menuItemId;
  const value = validateMenuBody(req.body || {});
  if (!isUuid(id) || !value) return responseError(res, 400, 'Identifiant ou champs du repas invalides.');
  const updated = await withTransaction(async (client) => {
    const existing = await client.query(
      'SELECT id FROM public.school_canteen_menu WHERE id = $1 AND school_id = $2 FOR UPDATE',
      [id, actor.schoolId]
    );
    if (!existing.rows[0]) return null;
    if (value.stockQuantity !== null) {
      const reserved = await client.query(
        `SELECT COALESCE(SUM(oi.quantity), 0)::int AS count
         FROM public.school_canteen_order_items oi
         JOIN public.school_canteen_orders o ON o.id = oi.order_id
         WHERE oi.menu_item_id = $1 AND o.status NOT IN ('rejected', 'cancelled')`,
        [id]
      );
      if (value.stockQuantity < reserved.rows[0].count) return { error: 'Le stock ne peut pas être inférieur aux quantités déjà commandées.' };
    }
    const result = await client.query(
      `UPDATE public.school_canteen_menu
       SET name = $3, description = $4, category = $5, price = $6, currency_code = $7,
           available_on = $8, stock_quantity = $9, updated_at = NOW()
       WHERE id = $1 AND school_id = $2 RETURNING *`,
      [id, actor.schoolId, value.name, value.description, value.category, value.price, value.currencyCode, value.availableOn, value.stockQuantity]
    );
    return result.rows[0];
  });
  if (!updated) return responseError(res, 404, 'Repas introuvable dans cette école.');
  if (updated.error) return responseError(res, 409, updated.error);
  broadcastPortalUpdate(actor.schoolId, 'canteen_menu', {
    id: updated.id,
    published: updated.is_published
  });
  if (updated.is_published) {
    socketService.broadcastSchool(actor.schoolId, 'school:content_updated', {
      type: 'canteen_menu',
      id: updated.id,
      published: true,
      updatedAt: new Date().toISOString()
    });
  }
  return res.json({ success: true, data: updated });
});

const publishMenuItem = withActor(['promoter', 'staff'], async (req, res, actor) => {
  const id = req.params.menuItemId;
  if (!isUuid(id) || typeof req.body?.isPublished !== 'boolean') return responseError(res, 400, 'isPublished booléen et menuItemId valide requis.');
  const result = await query(
    `UPDATE public.school_canteen_menu SET is_published = $3, updated_at = NOW()
     WHERE id = $1 AND school_id = $2 RETURNING *`,
    [id, actor.schoolId, req.body.isPublished]
  );
  if (!result.rows[0]) return responseError(res, 404, 'Repas introuvable dans cette école.');
  broadcastPortalUpdate(actor.schoolId, 'canteen_menu', {
    id: result.rows[0].id,
    published: req.body.isPublished
  });
  socketService.broadcastSchool(actor.schoolId, 'school:content_updated', {
    type: 'canteen_menu',
    id: result.rows[0].id,
    published: req.body.isPublished,
    updatedAt: new Date().toISOString()
  });
  return res.json({ success: true, data: result.rows[0] });
});

const validateTransportBody = (body) => {
  const serviceName = cleanText(body.serviceName, 160);
  const routeName = cleanText(body.routeName, 200);
  const description = body.description === undefined ? null : cleanText(body.description, 2000);
  const vehicleName = body.vehicleName === undefined ? null : cleanText(body.vehicleName, 120);
  const departureTime = body.departureTime === undefined ? null : cleanText(body.departureTime, 80);
  const currencyCode = parseCurrency(body.currencyCode);
  if (!serviceName || !routeName || (body.description !== undefined && description === null) ||
      (body.vehicleName !== undefined && vehicleName === null) || (body.departureTime !== undefined && departureTime === null) ||
      !isMoney(body.fareAmount, { allowZero: true }) || !currencyCode ||
      !Number.isInteger(body.capacity) || body.capacity < 1 || body.capacity > 10000) return null;
  return { serviceName, routeName, description, vehicleName, departureTime, fareAmount: body.fareAmount, currencyCode, capacity };
};

const createTransportService = withActor(['promoter', 'staff'], async (req, res, actor) => {
  const value = validateTransportBody(req.body || {});
  if (!value) return responseError(res, 400, 'Service, itinéraire, tarif, devise et capacité valides requis.');
  const result = await query(
    `INSERT INTO public.school_transport_services
       (school_id, service_name, route_name, description, vehicle_name, departure_time,
       fare_amount, currency_code, capacity, created_by, created_by_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [actor.schoolId, value.serviceName, value.routeName, value.description, value.vehicleName, value.departureTime, value.fareAmount, value.currencyCode, value.capacity, actor.principalId, actor.type]
  );
  if (result.rows[0]?.is_available) {
    broadcastPortalUpdate(actor.schoolId, 'transport_service', {
      id: result.rows[0].id,
      available: true
    });
    socketService.broadcastSchool(actor.schoolId, 'school:content_updated', {
      type: 'transport_service',
      id: result.rows[0].id,
      available: true,
      updatedAt: new Date().toISOString()
    });
  }
  return res.status(201).json({ success: true, data: result.rows[0] });
});

const getTransportServices = withActor(['promoter', 'staff'], async (_req, res, actor) => {
  const result = await query(
    `SELECT t.id, t.service_name, t.route_name, t.description, t.vehicle_name,
            t.departure_time, t.fare_amount, t.currency_code, t.capacity, t.is_available,
            t.created_by, t.created_by_type, t.created_at, t.updated_at,
            (SELECT COUNT(*)::int FROM public.school_transport_requests r
             WHERE r.service_id = t.id AND r.status IN ('pending', 'accepted')) AS occupied_seats
     FROM public.school_transport_services t
     WHERE t.school_id = $1 ORDER BY t.route_name, t.service_name`,
    [actor.schoolId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const updateTransportService = withActor(['promoter', 'staff'], async (req, res, actor) => {
  const id = req.params.serviceId;
  const value = validateTransportBody(req.body || {});
  if (!isUuid(id) || !value || typeof req.body.isAvailable !== 'boolean') {
    return responseError(res, 400, 'Identifiant, champs du service et isAvailable booléen requis.');
  }
  const updated = await withTransaction(async (client) => {
    const service = await client.query(
      'SELECT id FROM public.school_transport_services WHERE id = $1 AND school_id = $2 FOR UPDATE',
      [id, actor.schoolId]
    );
    if (!service.rows[0]) return null;
    const occupied = await client.query(
      `SELECT COUNT(*)::int AS count FROM public.school_transport_requests
       WHERE service_id = $1 AND status IN ('pending', 'accepted')`,
      [id]
    );
    if (value.capacity < occupied.rows[0].count) return { error: 'La capacité ne peut pas être inférieure aux demandes déjà réservées.' };
    const result = await client.query(
      `UPDATE public.school_transport_services
       SET service_name = $3, route_name = $4, description = $5, vehicle_name = $6,
           departure_time = $7, fare_amount = $8, currency_code = $9, capacity = $10,
           is_available = $11, updated_at = NOW()
       WHERE id = $1 AND school_id = $2 RETURNING *`,
      [id, actor.schoolId, value.serviceName, value.routeName, value.description, value.vehicleName, value.departureTime, value.fareAmount, value.currencyCode, value.capacity, req.body.isAvailable]
    );
    return result.rows[0];
  });
  if (!updated) return responseError(res, 404, 'Service introuvable dans cette école.');
  if (updated.error) return responseError(res, 409, updated.error);
  broadcastPortalUpdate(actor.schoolId, 'transport_service', {
    id: updated.id,
    available: updated.is_available
  });
  socketService.broadcastSchool(actor.schoolId, 'school:content_updated', {
    type: 'transport_service',
    id: updated.id,
    available: updated.is_available,
    updatedAt: new Date().toISOString()
  });
  return res.json({ success: true, data: updated });
});

const getSchoolOrders = withActor(['promoter', 'staff'], async (_req, res, actor) => {
  const result = await query(
    `SELECT o.id, o.student_id, s.full_name AS student_name, o.status, o.total_amount,
            o.currency_code, o.created_at, o.updated_at,
            COALESCE(json_agg(json_build_object(
              'menuItemId', oi.menu_item_id, 'name', oi.item_name,
              'quantity', oi.quantity, 'unitPrice', oi.unit_price
            )) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
     FROM public.school_canteen_orders o
     JOIN public.school_students s ON s.id = o.student_id AND s.school_id = o.school_id
     LEFT JOIN public.school_canteen_order_items oi ON oi.order_id = o.id
     WHERE o.school_id = $1
     GROUP BY o.id, s.full_name
     ORDER BY o.created_at DESC LIMIT 500`,
    [actor.schoolId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const updateOrderStatus = withActor(['promoter', 'staff'], async (req, res, actor) => {
  const { orderId } = req.params;
  const { status } = req.body || {};
  if (!isUuid(orderId) || !ORDER_STATUSES.has(status)) return responseError(res, 400, 'Statut ou orderId invalide.');
  const result = await withTransaction(async (client) => {
    const order = await client.query(
      'SELECT id, status FROM public.school_canteen_orders WHERE id = $1 AND school_id = $2 FOR UPDATE',
      [orderId, actor.schoolId]
    );
    if (!order.rows[0]) return { error: 'Commande introuvable dans cette école.', status: 404 };
    if (['pending', 'accepted', 'preparing', 'ready', 'completed'].includes(status) &&
        !['pending', 'accepted', 'preparing', 'ready', 'completed'].includes(order.rows[0].status)) {
      const items = await client.query(
        `SELECT oi.menu_item_id, oi.quantity, m.stock_quantity
         FROM public.school_canteen_order_items oi
         JOIN public.school_canteen_menu m ON m.id = oi.menu_item_id AND m.school_id = $2
         WHERE oi.order_id = $1 ORDER BY oi.menu_item_id FOR UPDATE OF m`,
        [orderId, actor.schoolId]
      );
      for (const item of items.rows) {
        if (item.stock_quantity === null) continue;
        const reserved = await client.query(
          `SELECT COALESCE(SUM(oi.quantity), 0)::int AS count
           FROM public.school_canteen_order_items oi
           JOIN public.school_canteen_orders o ON o.id = oi.order_id
           WHERE oi.menu_item_id = $1 AND oi.order_id <> $2
             AND o.status NOT IN ('rejected', 'cancelled')`,
          [item.menu_item_id, orderId]
        );
        if (reserved.rows[0].count + item.quantity > item.stock_quantity) {
          return { error: 'Stock insuffisant pour réactiver cette commande.', status: 409 };
        }
      }
    }
    if (['rejected', 'cancelled'].includes(status)) {
      const acceptedPayment = await client.query(
        `SELECT 1 FROM public.school_canteen_transport_payments
         WHERE order_id = $1 AND status = 'accepted' LIMIT 1`,
        [orderId]
      );
      if (acceptedPayment.rows.length) return { error: 'Une commande avec une déclaration de paiement acceptée ne peut pas être annulée ou rejetée.', status: 409 };
    }
    const updated = await client.query(
      `UPDATE public.school_canteen_orders SET status = $3, updated_at = NOW()
       WHERE id = $1 AND school_id = $2 RETURNING id, status, updated_at`,
      [orderId, actor.schoolId, status]
    );
    return updated.rows[0];
  });
  if (result.error) return responseError(res, result.status, result.error);
  broadcastPortalUpdate(actor.schoolId, 'canteen_order', {
    id: result.id,
    status: result.status
  });
  return res.json({ success: true, data: result });
});

const getTransportRequests = withActor(['promoter', 'staff'], async (_req, res, actor) => {
  const result = await query(
    `SELECT r.id, r.student_id, s.full_name AS student_name, r.service_id,
            t.service_name, t.route_name, r.status, r.total_amount, r.currency_code,
            r.created_at, r.updated_at
     FROM public.school_transport_requests r
     JOIN public.school_students s ON s.id = r.student_id AND s.school_id = r.school_id
     JOIN public.school_transport_services t ON t.id = r.service_id AND t.school_id = r.school_id
     WHERE r.school_id = $1 ORDER BY r.created_at DESC LIMIT 500`,
    [actor.schoolId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const updateTransportRequestStatus = withActor(['promoter', 'staff'], async (req, res, actor) => {
  const { requestId } = req.params;
  const { status } = req.body || {};
  if (!isUuid(requestId) || !REQUEST_STATUSES.has(status)) return responseError(res, 400, 'Statut ou requestId invalide.');
  const result = await withTransaction(async (client) => {
    const request = await client.query(
      `SELECT r.id, r.status, r.service_id, t.capacity
       FROM public.school_transport_requests r
       JOIN public.school_transport_services t ON t.id = r.service_id AND t.school_id = r.school_id
       WHERE r.id = $1 AND r.school_id = $2 FOR UPDATE OF t, r`,
      [requestId, actor.schoolId]
    );
    if (!request.rows[0]) return { error: 'Demande de transport introuvable dans cette école.', status: 404 };
    if (status === 'accepted' && !['pending', 'accepted'].includes(request.rows[0].status)) {
      const occupied = await client.query(
        `SELECT COUNT(*)::int AS count FROM public.school_transport_requests
         WHERE service_id = $1 AND id <> $2 AND status IN ('pending', 'accepted')`,
        [request.rows[0].service_id, requestId]
      );
      if (occupied.rows[0].count >= request.rows[0].capacity) {
        return { error: 'Aucune place disponible pour réactiver cette demande.', status: 409 };
      }
    }
    if (['rejected', 'cancelled'].includes(status)) {
      const acceptedPayment = await client.query(
        `SELECT 1 FROM public.school_canteen_transport_payments
         WHERE transport_request_id = $1 AND status = 'accepted' LIMIT 1`,
        [requestId]
      );
      if (acceptedPayment.rows.length) return { error: 'Une demande avec une déclaration de paiement acceptée ne peut pas être annulée ou rejetée.', status: 409 };
    }
    const updated = await client.query(
      `UPDATE public.school_transport_requests SET status = $3, updated_at = NOW()
       WHERE id = $1 AND school_id = $2 RETURNING id, status, updated_at`,
      [requestId, actor.schoolId, status]
    );
    return updated.rows[0];
  });
  if (result.error) return responseError(res, result.status, result.error);
  broadcastPortalUpdate(actor.schoolId, 'transport_request', {
    id: result.id,
    status: result.status
  });
  return res.json({ success: true, data: result });
});

const getPaymentDeclarations = withActor(['promoter', 'staff'], async (_req, res, actor) => {
  const result = await query(
    `SELECT p.id, p.student_id, s.full_name AS student_name, p.submitted_by,
            submitter.full_name AS submitted_by_name,
            p.order_id, p.transport_request_id, p.declared_amount, p.currency_code,
            p.transaction_reference, p.status, p.submitted_at, p.updated_at,
            p.reviewed_by, p.reviewed_at, p.receipt_number, p.decision_note,
            COALESCE(reviewer_profile.full_name, reviewer_staff.full_name) AS reviewer_name
     FROM public.school_canteen_transport_payments p
     JOIN public.school_students s ON s.id = p.student_id AND s.school_id = p.school_id
     LEFT JOIN public.school_parent_accounts submitter ON submitter.id = p.submitted_by AND submitter.school_id = p.school_id
     LEFT JOIN public.profiles reviewer_profile ON p.reviewed_by_type = 'promoter' AND reviewer_profile.id = p.reviewed_by
     LEFT JOIN public.school_account_requests reviewer_staff ON p.reviewed_by_type = 'staff' AND reviewer_staff.id = p.reviewed_by
     WHERE p.school_id = $1 ORDER BY p.submitted_at DESC LIMIT 1000`,
    [actor.schoolId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const getMyPaymentDeclarations = withActor(['parent'], async (_req, res, actor) => {
  const result = await query(
    `SELECT p.id, p.order_id, p.transport_request_id, p.declared_amount, p.currency_code,
            p.transaction_reference, p.status, p.submitted_at, p.updated_at,
            p.reviewed_by, p.reviewed_by_type, p.reviewed_at, p.receipt_number, p.decision_note,
            COALESCE(reviewer_profile.full_name, reviewer_staff.full_name) AS reviewer_name
     FROM public.school_canteen_transport_payments p
     LEFT JOIN public.profiles reviewer_profile ON p.reviewed_by_type = 'promoter' AND reviewer_profile.id = p.reviewed_by
     LEFT JOIN public.school_account_requests reviewer_staff ON p.reviewed_by_type = 'staff' AND reviewer_staff.id = p.reviewed_by
     WHERE p.school_id = $1 AND p.student_id = $2
     ORDER BY p.submitted_at DESC LIMIT 100`,
    [actor.schoolId, actor.studentId]
  );
  return res.json({ success: true, data: result.rows, updatedAt: new Date().toISOString() });
});

const reviewPaymentDeclaration = withActor(['promoter', 'staff'], async (req, res, actor) => {
  const { paymentId } = req.params;
  const decision = req.body?.decision;
  const note = req.body?.decisionNote === undefined ? null : cleanText(req.body.decisionNote, 1000);
  if (!isUuid(paymentId) || !['accepted', 'rejected'].includes(decision) ||
      (req.body?.decisionNote !== undefined && note === null)) {
    return responseError(res, 400, 'paymentId, décision accepted/rejected ou decisionNote invalide.');
  }
  const payment = await withTransaction(async (client) => {
    const locked = await client.query(
      `SELECT p.*, o.total_amount AS order_total, r.total_amount AS request_total,
              p.order_id, p.transport_request_id
       FROM public.school_canteen_transport_payments p
       LEFT JOIN public.school_canteen_orders o ON o.id = p.order_id AND o.school_id = p.school_id
       LEFT JOIN public.school_transport_requests r ON r.id = p.transport_request_id AND r.school_id = p.school_id
       WHERE p.id = $1 AND p.school_id = $2 FOR UPDATE OF p`,
      [paymentId, actor.schoolId]
    );
    const current = locked.rows[0];
    if (!current) return { error: 'Déclaration introuvable dans cette école.', status: 404 };
    if (current.status !== 'pending') return { error: 'Cette déclaration a déjà été traitée.', status: 409 };
    if (decision === 'accepted') {
      const entityId = current.order_id || current.transport_request_id;
      const fkColumn = current.order_id ? 'order_id' : 'transport_request_id';
      const table = current.order_id ? 'school_canteen_orders' : 'school_transport_requests';
      const entity = await client.query(
        `SELECT id, total_amount, status FROM public.${table} WHERE id = $1 AND school_id = $2 FOR UPDATE`,
        [entityId, actor.schoolId]
      );
      if (!entity.rows[0]) return { error: 'Commande ou demande associée introuvable.', status: 409 };
      if (['rejected', 'cancelled'].includes(entity.rows[0].status)) {
        return { error: 'Le paiement d’une commande ou demande annulée ne peut pas être accepté.', status: 409 };
      }
      const priorPayments = await client.query(
        `SELECT COALESCE(SUM(declared_amount), 0) AS total
         FROM public.school_canteen_transport_payments
         WHERE ${fkColumn} = $1 AND status = 'accepted'`,
        [entityId]
      );
      const withinTotal = await client.query(
        'SELECT $1::numeric + $2::numeric <= $3::numeric AS within_total',
        [priorPayments.rows[0].total, current.declared_amount, entity.rows[0].total_amount]
      );
      if (!withinTotal.rows[0].within_total) return { error: 'Les déclarations acceptées dépasseraient le montant de la commande ou demande.', status: 409 };
    }
    let receiptNumber = null;
    if (decision === 'accepted') {
      receiptNumber = `SM-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    }
    const updated = await client.query(
      `UPDATE public.school_canteen_transport_payments
       SET status = $3, reviewed_by = $4, reviewed_by_type = $5,
           reviewed_at = NOW(), receipt_number = $6, decision_note = $7, updated_at = NOW()
       WHERE id = $1 AND school_id = $2 AND status = 'pending'
       RETURNING id, status, declared_amount, currency_code, transaction_reference,
                 reviewed_by, reviewed_at, receipt_number, decision_note, updated_at`,
      [paymentId, actor.schoolId, decision, actor.principalId, actor.type, receiptNumber, note]
    );
    return updated.rows[0];
  });
  if (payment.error) return responseError(res, payment.status, payment.error);
  broadcastPortalUpdate(actor.schoolId, 'canteen_transport_payment', {
    id: payment.id,
    status: payment.status
  });
  return res.json({
    success: true,
    data: payment,
    message: decision === 'accepted'
      ? 'Déclaration vérifiée et acceptée par l’école; reçu généré.'
      : 'Déclaration rejetée par l’école.'
  });
});

module.exports = {
  getPublishedMeals,
  getAvailableTransport,
  createCanteenOrder,
  getMyOrders,
  createTransportRequest,
  getMyTransportRequests,
  submitOrderPayment: submitPayment('order'),
  submitTransportPayment: submitPayment('request'),
  getMyPaymentDeclarations,
  createMenuItem,
  getMenuItems,
  updateMenuItem,
  publishMenuItem,
  createTransportService,
  getTransportServices,
  updateTransportService,
  getSchoolOrders,
  updateOrderStatus,
  getTransportRequests,
  updateTransportRequestStatus,
  getPaymentDeclarations,
  reviewPaymentDeclaration,
  resolveActor,
};
