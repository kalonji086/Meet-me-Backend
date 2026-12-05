const { query } = require('../config/db');
const logger = require('../utils/logger');
const { asyncHandler } = require('../middleware/error.middleware');

/**
 * @desc    Submit business registration for Market
 * @route   POST /api/market/register
 * @access  Private
 */
const registerBusiness = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const {
    category,
    businessName,
    shortDescription,
    fullDescription,
    logoUrl,
    bannerUrl,
    contactInfo,
    addressCity,
    addressCommune,
    addressProvince,
    addressQuarter,
    addressPostalCode,
    idCardUrl,
    nationalIdNumber,
    rccmNumber,
    employeeCount,
    capitalAmount
  } = req.body;

  if (!category || !businessName?.trim() || !shortDescription?.trim() || !contactInfo?.trim() || !addressCity?.trim()) {
    return res.status(400).json({ success: false, error: 'La catégorie, le nom, la description, le contact et la ville sont requis.' });
  }

  // Vérifier si déjà enregistré
  const existing = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (existing.rows.length > 0) {
    return res.status(400).json({ success: false, error: 'Vous avez déjà une demande en cours ou un business enregistré' });
  }

  const result = await query(
    `INSERT INTO public.market_businesses (
      user_id, category, business_name, short_description, full_description,
      logo_url, banner_url, contact_info, address_city, address_commune,
      address_province, address_quarter, address_postal_code, id_card_url,
      national_id_number, rccm_number, employee_count, capital_amount
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
    RETURNING *`,
    [
      userId, category, businessName.trim(), shortDescription.trim(), fullDescription?.trim() || null,
      logoUrl, bannerUrl, contactInfo, addressCity, addressCommune,
      addressProvince, addressQuarter, addressPostalCode, idCardUrl,
      nationalIdNumber, rccmNumber, employeeCount, capitalAmount
    ]
  );

  const business = result.rows[0];

  // Notifier l'admin en temps réel
  const socketService = require('../services/socket.service');
  socketService.broadcast('admin:new_market', {
    id: business.id,
    business_name: business.business_name,
    owner_id: userId
  });

  res.status(201).json({
    success: true,
    data: result.rows[0],
    message: 'Votre demande a été soumise avec succès et est en attente de vérification.'
  });
});

/**
 * @desc    Get current user's business status
 * @route   GET /api/market/my-business
 * @access  Private
 */
const getMyBusiness = asyncHandler(async (req, res) => {
  const userId = req.userId;

  const result = await query(
    'SELECT * FROM public.market_businesses WHERE user_id = $1',
    [userId]
  );

  res.json({
    success: true,
    data: result.rows[0] || null
  });
});

/**
 * @desc    Get dashboard statistics for a business
 */
const getDashboardStats = asyncHandler(async (req, res) => {
  const userId = req.userId;

  const businessRes = await query('SELECT * FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (businessRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Business non trouvé' });

  const business = businessRes.rows[0];
  const bId = business.id;
  const activityTrendPromise = business.category === 'Boutique'
    ? query(
      `WITH days AS (
         SELECT generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, INTERVAL '1 day')::date AS day
       )
       SELECT TO_CHAR(days.day, 'YYYY-MM-DD') AS day, COUNT(o.created_at)::int AS count
       FROM days
       LEFT JOIN public.market_orders o
         ON o.business_id = $1 AND o.created_at::date = days.day
       GROUP BY days.day
       ORDER BY days.day`,
      [bId]
    )
    : query(
      `WITH days AS (
         SELECT generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, INTERVAL '1 day')::date AS day
       )
       SELECT TO_CHAR(days.day, 'YYYY-MM-DD') AS day, COUNT(r.created_at)::int AS count
       FROM days
       LEFT JOIN public.market_requests r
         ON r.business_id = $1 AND r.created_at::date = days.day
       GROUP BY days.day
       ORDER BY days.day`,
      [bId]
    );

  // 1. Stats de base
  const postsCountPromise = query('SELECT COUNT(*) FROM public.market_posts WHERE business_id = $1', [bId]);
  const reviewsCountPromise = query('SELECT COUNT(*) FROM public.market_reviews WHERE business_id = $1', [bId]);
  const avgRatingPromise = query('SELECT AVG(rating) FROM public.market_reviews WHERE business_id = $1', [bId]);
  const followersCountPromise = query('SELECT COUNT(*) FROM public.market_subscriptions WHERE business_id = $1', [bId]);

  // 2. Données temps réel pour l'affichage instantané
  const latestOrdersPromise = business.category === 'Boutique'
    ? query(`SELECT o.*, p.full_name as customer_name, p.avatar_url as customer_avatar
             FROM public.market_orders o LEFT JOIN public.profiles p ON o.user_id = p.id
             WHERE o.business_id = $1 ORDER BY o.created_at DESC LIMIT 10`, [bId])
    : Promise.resolve({ rows: [] });

  const latestRequestsPromise = business.category !== 'Boutique'
    ? query(`SELECT r.*, p.full_name as customer_name, p.avatar_url as customer_avatar
             FROM public.market_requests r JOIN public.profiles p ON r.user_id = p.id
             WHERE r.business_id = $1 ORDER BY r.created_at DESC LIMIT 10`, [bId])
    : Promise.resolve({ rows: [] });

  const inventoryPromise = business.category === 'Boutique'
    ? query('SELECT * FROM public.market_inventory WHERE business_id = $1 ORDER BY item_name ASC LIMIT 20', [bId])
    : Promise.resolve({ rows: [] });
  const pendingActivityPromise = business.category === 'Boutique'
    ? query("SELECT COUNT(*)::int AS count FROM public.market_orders WHERE business_id = $1 AND status = 'pending'", [bId])
    : query("SELECT COUNT(*)::int AS count FROM public.market_requests WHERE business_id = $1 AND status = 'pending'", [bId]);

  // Exécuter tout en parallèle pour la performance maximale
  const [
    postsRes, reviewsRes, avgRes, followersRes,
    ordersRes, requestsRes, invRes, activityTrendRes, pendingActivityRes
  ] = await Promise.all([
    postsCountPromise, reviewsCountPromise, avgRatingPromise, followersCountPromise,
    latestOrdersPromise, latestRequestsPromise, inventoryPromise, activityTrendPromise,
    pendingActivityPromise
  ]);

  let specificStats = {};

  if (business.category === 'Boutique') {
    const totalSales = await query('SELECT SUM(total_amount) FROM public.market_orders WHERE business_id = $1 AND status = \'delivered\'', [bId]);
    specificStats = {
      pendingOrders: pendingActivityRes.rows[0].count,
      totalSales: parseFloat(totalSales.rows[0].sum || 0)
    };
  } else {
    specificStats = {
      pendingRequests: pendingActivityRes.rows[0].count
    };
  }

  res.json({
    success: true,
    data: {
      business,
      initialData: {
        orders: ordersRes.rows,
        requests: requestsRes.rows,
        inventory: invRes.rows
      },
      stats: {
        posts: parseInt(postsRes.rows[0].count),
        reviews: parseInt(reviewsRes.rows[0].count),
        rating: parseFloat(avgRes.rows[0].avg || 0),
        followers: parseInt(followersRes.rows[0].count),
        activityTrend: activityTrendRes.rows,
        ...specificStats
      }
    }
  });
});

/**
 * @desc    Create a new market post
 */
const createPost = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { title, content, images, type } = req.body;

  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  const result = await query(
    'INSERT INTO public.market_posts (business_id, title, content, images, type) VALUES ($1, $2, $3, $4, $5) RETURNING *',
    [business.rows[0].id, title, content, images || [], type || 'announcement']
  );

  res.status(201).json({ success: true, data: result.rows[0] });
});

/**
 * @desc    Get discovery feed (Third Phase)
 */
const getDiscoveryFeed = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const result = await query(
    `SELECT p.*, b.business_name, b.logo_url, b.category, b.national_id_number, b.status as business_status,
     (SELECT COUNT(*) FROM public.market_post_likes WHERE post_id = p.id) as likes_count,
     (SELECT COUNT(*) FROM public.market_post_comments WHERE post_id = p.id) as comments_count,
     (SELECT COUNT(*) FROM public.market_subscriptions WHERE business_id = b.id) as followers_count,
     EXISTS(SELECT 1 FROM public.market_post_likes WHERE post_id = p.id AND user_id = $1) as is_liked
     FROM public.market_posts p
     JOIN public.market_businesses b ON p.business_id = b.id
     WHERE b.status = 'approved' AND (SELECT is_global_admin FROM public.profiles WHERE id = b.user_id) = FALSE
     ORDER BY p.created_at DESC LIMIT 50`,
    [userId]
  );

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Toggle like on a post
 */
const toggleLike = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { postId } = req.params;

  const existing = await query('SELECT id FROM public.market_post_likes WHERE post_id = $1 AND user_id = $2', [postId, userId]);

  let liked = false;
  if (existing.rows.length > 0) {
    await query('DELETE FROM public.market_post_likes WHERE id = $1', [existing.rows[0].id]);
  } else {
    await query('INSERT INTO public.market_post_likes (post_id, user_id) VALUES ($1, $2)', [postId, userId]);
    liked = true;
  }

  // Real-time update via Socket
  const postRes = await query('SELECT business_id FROM public.market_posts WHERE id = $1', [postId]);
  if (postRes.rows.length > 0) {
    const bizRes = await query('SELECT user_id FROM public.market_businesses WHERE id = $1', [postRes.rows[0].business_id]);
    const socketService = require('../services/socket.service');
    socketService.broadcast('market:post_update', { postId, likesCount: liked ? 1 : -1 });
    if (liked) {
       socketService.sendToUser(bizRes.rows[0].user_id, 'market:new_like', { postId });
    }
  }

  res.json({ success: true, liked });
});

/**
 * @desc    Add a comment to a post
 */
const addComment = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { postId } = req.params;
  const { content } = req.body;

  const result = await query(
    'INSERT INTO public.market_post_comments (post_id, user_id, content) VALUES ($1, $2, $3) RETURNING *',
    [postId, userId, content]
  );

  // Real-time update
  const socketService = require('../services/socket.service');
  socketService.broadcast('market:new_comment_global', { postId, comment: result.rows[0] });

  const postRes = await query('SELECT business_id FROM public.market_posts WHERE id = $1', [postId]);
  const bizRes = await query('SELECT user_id FROM public.market_businesses WHERE id = $1', [postRes.rows[0].business_id]);
  socketService.sendToUser(bizRes.rows[0].user_id, 'market:new_comment', { postId, content });

  res.status(201).json({ success: true, data: result.rows[0] });
});

/**
 * @desc    Toggle subscription to a business
 */
const toggleSubscription = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { businessId } = req.params;

  const existing = await query('SELECT id FROM public.market_subscriptions WHERE business_id = $1 AND user_id = $2', [businessId, userId]);

  let subscribed = false;
  if (existing.rows.length > 0) {
    await query('DELETE FROM public.market_subscriptions WHERE id = $1', [existing.rows[0].id]);
  } else {
    await query('INSERT INTO public.market_subscriptions (business_id, user_id) VALUES ($1, $2)', [businessId, userId]);
    subscribed = true;
  }

  // Notify owner
  const bizRes = await query('SELECT user_id FROM public.market_businesses WHERE id = $1', [businessId]);
  const socketService = require('../services/socket.service');
  socketService.sendToUser(bizRes.rows[0].user_id, 'market:new_follower', { subscribed });

  res.json({ success: true, subscribed });
});

/**
 * @desc    Get business details by ID
 */
const getBusinessById = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = req.userId;

  const result = await query(
    `SELECT id, user_id, category, business_name, short_description, full_description, logo_url, banner_url, contact_info, address_city, address_commune, address_province, address_quarter, national_id_number, status,
     (SELECT COUNT(*) FROM public.market_subscriptions WHERE business_id = $1) as followers_count,
     EXISTS(SELECT 1 FROM public.market_subscriptions WHERE business_id = $1 AND user_id = $2) as is_subscribed
     FROM public.market_businesses WHERE id = $1`,
    [id, userId]
  );

  if (result.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'Business non trouvé' });
  }

  res.json({
    success: true,
    data: result.rows[0]
  });
});

/**
 * @desc    Get business orders (for Boutiques)
 */
const getOrders = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  const result = await query(
    `SELECT o.*, p.full_name as customer_name, p.avatar_url as customer_avatar, p.phone_number as customer_phone
     FROM public.market_orders o
     LEFT JOIN public.profiles p ON o.user_id = p.id
     WHERE o.business_id = $1 ORDER BY o.created_at DESC`,
    [business.rows[0].id]
  );

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Create a manual order
 */
const createOrder = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { customerName, items, totalAmount, status = 'pending' } = req.body;

  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });
  const bId = business.rows[0].id;

  // Si on a un nom de client manuel, on stocke ça dans les métadonnées ou une colonne dédiée
  // Pour l'instant, on s'assure que la table supporte les infos manuelles
  try {
    await query('ALTER TABLE public.market_orders ADD COLUMN IF NOT EXISTS manual_customer_name TEXT');
  } catch (e) {}

  const result = await query(
    `INSERT INTO public.market_orders (business_id, items, total_amount, status, manual_customer_name)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [bId, items || {}, totalAmount, status, customerName]
  );

  res.status(201).json({ success: true, data: result.rows[0] });
});

/**
 * @desc    Update order status or details
 */
const updateOrder = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { orderId } = req.params;
  const { status, trackingNumber, adminNotes } = req.body;

  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  // On s'assure que la colonne tracking_number existe
  try {
    await query('ALTER TABLE public.market_orders ADD COLUMN IF NOT EXISTS tracking_number TEXT');
    await query('ALTER TABLE public.market_orders ADD COLUMN IF NOT EXISTS admin_notes TEXT');
    await query('ALTER TABLE public.market_orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()');

    // Mettre à jour la contrainte status pour inclure 'shipped'
    await query(`
      ALTER TABLE public.market_orders
      DROP CONSTRAINT IF EXISTS market_orders_status_check;
      ALTER TABLE public.market_orders
      ADD CONSTRAINT market_orders_status_check
      CHECK (status IN ('pending', 'processing', 'shipped', 'delivered', 'cancelled'));
    `);
  } catch (e) {}

  const result = await query(
    `UPDATE public.market_orders
     SET status = COALESCE($1, status),
         tracking_number = COALESCE($2, tracking_number),
         admin_notes = COALESCE($3, admin_notes),
         updated_at = NOW()
     WHERE id = $4 AND business_id = $5
     RETURNING *`,
    [status, trackingNumber, adminNotes, orderId, business.rows[0].id]
  );

  if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Commande introuvable' });

  // Notifier le client
  const socketService = require('../services/socket.service');
  socketService.sendToUser(result.rows[0].user_id, 'market:order_updated', {
    orderId,
    status: result.rows[0].status
  });

  res.json({ success: true, data: result.rows[0] });
});

/**
 * @desc    Get business quote requests (for Artisans)
 */
const getRequests = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  const result = await query(
    `SELECT r.*, p.full_name as customer_name, p.avatar_url as customer_avatar
     FROM public.market_requests r
     JOIN public.profiles p ON r.user_id = p.id
     WHERE r.business_id = $1 ORDER BY r.created_at DESC`,
    [business.rows[0].id]
  );

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Get business inventory (for Boutiques)
 */
const getInventory = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  const result = await query(
    'SELECT * FROM public.market_inventory WHERE business_id = $1 ORDER BY item_name ASC',
    [business.rows[0].id]
  );

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Add or update inventory item
 */
const updateInventory = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { itemName, quantity, price, action, reason } = req.body;

  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });
  const bId = business.rows[0].id;

  // 1. Gérer l'état actuel du stock
  const existing = await query('SELECT id, quantity FROM public.market_inventory WHERE business_id = $1 AND item_name = $2', [bId, itemName]);

  if (action === 'create' || existing.rows.length === 0) {
    await query(
      'INSERT INTO public.market_inventory (business_id, item_name, quantity, price) VALUES ($1, $2, $3, $4)',
      [bId, itemName, quantity, price || 0]
    );
    // Log initial
    await query(
      'INSERT INTO public.market_inventory_logs (business_id, item_name, quantity, type, reason) VALUES ($1, $2, $3, $4, $5)',
      [bId, itemName, quantity, 'in', 'Création du produit']
    );
  } else {
    const newQty = action === 'add' ? existing.rows[0].quantity + quantity : Math.max(0, existing.rows[0].quantity - quantity);
    await query(
      'UPDATE public.market_inventory SET quantity = $1, updated_at = NOW() WHERE id = $2',
      [newQty, existing.rows[0].id]
    );
    // Log transaction
    await query(
      'INSERT INTO public.market_inventory_logs (business_id, item_name, quantity, type, reason) VALUES ($1, $2, $3, $4, $5)',
      [bId, itemName, quantity, action === 'add' ? 'in' : 'out', reason || (action === 'add' ? 'Approvisionnement' : 'Vente/Sortie')]
    );
  }

  res.json({ success: true });
});

/**
 * @desc    Delete inventory item
 */
const deleteInventoryItem = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { itemId } = req.params;

  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  await query('DELETE FROM public.market_inventory WHERE id = $1 AND business_id = $2', [itemId, business.rows[0].id]);
  res.json({ success: true });
});

/**
 * @desc    Get inventory logs
 */
const getInventoryLogs = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  const result = await query(
    'SELECT * FROM public.market_inventory_logs WHERE business_id = $1 ORDER BY created_at DESC LIMIT 50',
    [business.rows[0].id]
  );

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Get business documents (Portfolio)
 */
const getDocuments = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  const result = await query(
    'SELECT * FROM public.market_documents WHERE business_id = $1 ORDER BY created_at DESC',
    [business.rows[0].id]
  );

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Upload a business document
 */
const uploadDocument = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { name, fileUrl, fileSize, mimeType } = req.body;

  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  const result = await query(
    'INSERT INTO public.market_documents (business_id, name, file_url, file_size, mime_type) VALUES ($1, $2, $3, $4, $5) RETURNING *',
    [business.rows[0].id, name, fileUrl, fileSize, mimeType]
  );

  res.status(201).json({ success: true, data: result.rows[0] });
});

/**
 * @desc    Create a quote (Devis)
 */
const createQuote = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { requestId, customerId, title, amount, fileUrl, items, status = 'sent' } = req.body;

  const business = await query('SELECT id FROM public.market_businesses WHERE user_id = $1', [userId]);
  if (business.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé' });

  const result = await query(
    `INSERT INTO public.market_quotes (business_id, request_id, customer_id, title, amount, file_url, items, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [business.rows[0].id, requestId, customerId, title, amount, fileUrl, items || [], status]
  );

  // Si c'est en réponse à une requête, on peut mettre à jour le statut de la requête
  if (requestId) {
    await query('UPDATE public.market_requests SET status = $1 WHERE id = $2', ['accepted', requestId]);
  }

  res.status(201).json({ success: true, data: result.rows[0] });
});

/**
 * @desc    Get Market conversations for a business owner or customer.
 *          These conversations never use public.chats or public.messages.
 */
const getBusinessChats = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const result = await query(
    `SELECT c.id, c.business_id, c.customer_id, c.updated_at,
       b.business_name, b.logo_url,
       CASE WHEN b.user_id = $1 THEN customer.full_name ELSE b.business_name END AS other_name,
       CASE WHEN b.user_id = $1 THEN customer.avatar_url ELSE b.logo_url END AS other_avatar,
       (SELECT content FROM public.market_messages m WHERE m.conversation_id = c.id ORDER BY created_at DESC LIMIT 1) AS last_message,
       (SELECT created_at FROM public.market_messages m WHERE m.conversation_id = c.id ORDER BY created_at DESC LIMIT 1) AS last_message_at
     FROM public.market_conversations c
     JOIN public.market_businesses b ON b.id = c.business_id
     JOIN public.profiles customer ON customer.id = c.customer_id
     WHERE c.customer_id = $1 OR b.user_id = $1
     ORDER BY COALESCE((SELECT MAX(created_at) FROM public.market_messages m WHERE m.conversation_id = c.id), c.updated_at) DESC
     LIMIT 50`,
    [userId]
  );

  res.json({ success: true, data: result.rows });
});

const createMarketConversation = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { businessId } = req.body;
  if (!businessId) return res.status(400).json({ success: false, error: 'Business requis.' });

  const businessResult = await query(
    'SELECT id, user_id, business_name FROM public.market_businesses WHERE id = $1 AND status = $2',
    [businessId, 'approved']
  );
  if (businessResult.rows.length === 0) return res.status(404).json({ success: false, error: 'Business introuvable ou indisponible.' });
  if (businessResult.rows[0].user_id === userId) return res.status(400).json({ success: false, error: 'Vous ne pouvez pas vous contacter vous-même.' });

  const result = await query(
    `INSERT INTO public.market_conversations (business_id, customer_id)
     VALUES ($1, $2)
     ON CONFLICT (business_id, customer_id) DO UPDATE SET updated_at = NOW()
     RETURNING id, business_id, customer_id`,
    [businessId, userId]
  );
  res.status(201).json({ success: true, data: result.rows[0] });
});

const getMarketMessages = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { conversationId } = req.params;
  const access = await query(
    `SELECT c.id FROM public.market_conversations c
     JOIN public.market_businesses b ON b.id = c.business_id
     WHERE c.id = $1 AND (c.customer_id = $2 OR b.user_id = $2)`,
    [conversationId, userId]
  );
  if (access.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé à cette conversation Market.' });

  const messages = await query(
    `SELECT m.*, p.full_name, p.avatar_url FROM public.market_messages m
     JOIN public.profiles p ON p.id = m.sender_id
     WHERE m.conversation_id = $1 ORDER BY m.created_at ASC`,
    [conversationId]
  );
  res.json({ success: true, data: messages.rows });
});

const sendMarketMessage = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { conversationId } = req.params;
  const allowedTypes = new Set(['text', 'image', 'audio', 'file']);
  const type = typeof req.body.type === 'string' ? req.body.type.toLowerCase() : 'text';
  const fileUrl = typeof req.body.file_url === 'string' ? req.body.file_url.trim() : '';
  const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
  const fileName = typeof req.body.file_name === 'string' ? req.body.file_name.trim().slice(0, 255) : '';
  const mimeType = typeof req.body.mime_type === 'string' ? req.body.mime_type.trim().slice(0, 180) : '';
  const fileSize = Number.isSafeInteger(Number(req.body.file_size)) && Number(req.body.file_size) >= 0
    ? Number(req.body.file_size)
    : null;
  const metadata = req.body.metadata && typeof req.body.metadata === 'object' && !Array.isArray(req.body.metadata)
    ? req.body.metadata
    : {};

  if (!allowedTypes.has(type)) {
    return res.status(400).json({ success: false, error: 'Type de message Market non pris en charge.' });
  }
  if (type !== 'text' && !fileUrl) {
    return res.status(400).json({ success: false, error: 'Le fichier du message est requis.' });
  }
  const isHttpFileUrl = /^https?:\/\/[^/]+/i.test(fileUrl);
  const isLocalFilePath = /^\/(?!\/)/.test(fileUrl);
  if (fileUrl && (fileUrl.length > 2048 || (!isHttpFileUrl && !isLocalFilePath))) {
    return res.status(400).json({ success: false, error: 'Adresse de fichier Market invalide.' });
  }
  const messageContent = content || (type === 'image' ? 'Photo' : type === 'audio' ? 'Message vocal' : fileName || 'Pièce jointe');
  if (!messageContent) return res.status(400).json({ success: false, error: 'Le message ne peut pas être vide.' });
  if (messageContent.length > 4000) return res.status(400).json({ success: false, error: 'Le message est trop long.' });

  const access = await query(
    `SELECT c.id, c.customer_id, b.user_id FROM public.market_conversations c
     JOIN public.market_businesses b ON b.id = c.business_id
     WHERE c.id = $1 AND (c.customer_id = $2 OR b.user_id = $2)`,
    [conversationId, userId]
  );
  if (access.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès refusé à cette conversation Market.' });

  const message = await query(
    `INSERT INTO public.market_messages
       (conversation_id, sender_id, content, type, file_url, file_name, file_size, mime_type, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     RETURNING *`,
    [conversationId, userId, messageContent, type, fileUrl || null, fileName || null, fileSize, mimeType || null, JSON.stringify(metadata)]
  );
  await query('UPDATE public.market_conversations SET updated_at = NOW() WHERE id = $1', [conversationId]);
  const sender = await query('SELECT full_name, avatar_url FROM public.profiles WHERE id = $1', [userId]);
  const responseMessage = {
    ...message.rows[0],
    full_name: sender.rows[0]?.full_name || '',
    avatar_url: sender.rows[0]?.avatar_url || null,
  };
  const recipientId = String(access.rows[0].customer_id) === String(userId)
    ? access.rows[0].user_id
    : access.rows[0].customer_id;
  const socketService = require('../services/socket.service');
  socketService.sendToUser(recipientId, 'market:new_message', {
    conversationId,
    message: responseMessage,
  });
  res.status(201).json({ success: true, data: responseMessage });
});

const toggleMarketMessageLike = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { conversationId, messageId } = req.params;
  const result = await query(
    `UPDATE public.market_messages m
     SET likes = CASE
       WHEN $2::uuid = ANY(COALESCE(m.likes, '{}'::uuid[])) THEN array_remove(m.likes, $2::uuid)
       ELSE array_append(COALESCE(m.likes, '{}'::uuid[]), $2::uuid)
     END
     WHERE m.id = $1 AND m.conversation_id = $3
       AND EXISTS (
         SELECT 1 FROM public.market_conversations c
         JOIN public.market_businesses b ON b.id = c.business_id
         WHERE c.id = m.conversation_id AND (c.customer_id = $2 OR b.user_id = $2)
       )
     RETURNING m.likes`,
    [messageId, userId, conversationId]
  );
  if (result.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'Message Market introuvable.' });
  }

  const participants = await query(
    `SELECT c.customer_id, b.user_id FROM public.market_conversations c
     JOIN public.market_businesses b ON b.id = c.business_id WHERE c.id = $1`,
    [conversationId]
  );
  const recipientId = String(participants.rows[0].customer_id) === String(userId)
    ? participants.rows[0].user_id
    : participants.rows[0].customer_id;
  const likes = result.rows[0].likes || [];
  const socketService = require('../services/socket.service');
  socketService.sendToUser(recipientId, 'market:message_reaction', { conversationId, messageId, likes });
  res.json({ success: true, data: { likes } });
});

/**
 * @desc    Get comments for a post
 */
const getPostComments = asyncHandler(async (req, res) => {
  const { postId } = req.params;
  const result = await query(
    `SELECT c.*, p.full_name, p.avatar_url
     FROM public.market_post_comments c
     JOIN public.profiles p ON c.user_id = p.id
     WHERE c.post_id = $1 ORDER BY c.created_at ASC`,
    [postId]
  );
  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Get active businesses for discovery (everyone can see)
 */
const getDiscoveryBusinesses = asyncHandler(async (req, res) => {
  const result = await query(
    `SELECT id, business_name, logo_url, category, short_description,
     (SELECT COUNT(*) FROM public.market_subscriptions WHERE business_id = b.id) as followers_count
     FROM public.market_businesses b
     WHERE b.status = 'approved' AND (SELECT is_global_admin FROM public.profiles WHERE id = b.user_id) = FALSE
     ORDER BY created_at DESC LIMIT 50`,
    []
  );

  res.json({ success: true, data: result.rows });
});

module.exports = {
  registerBusiness,
  getMyBusiness,
  getDashboardStats,
  createPost,
  getDiscoveryFeed,
  getDiscoveryBusinesses,
  toggleLike,
  addComment,
  toggleSubscription,
  getBusinessById,
  getOrders,
  createOrder,
  updateOrder,
  getRequests,
  getInventory,
  deleteInventoryItem,
  getInventoryLogs,
  updateInventory,
  getBusinessChats,
  createMarketConversation,
  getMarketMessages,
  sendMarketMessage,
  toggleMarketMessageLike,
  getDocuments,
  uploadDocument,
  getPostComments,
  createQuote
};
