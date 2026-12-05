const { query } = require('../config/db');
const logger = require('../utils/logger');
const { asyncHandler } = require('../middleware/error.middleware');
const mailService = require('../services/mail.service');
const socketService = require('../services/socket.service');

/**
 * @desc    Submit a new employer request
 * @route   POST /api/employer/request
 * @access  Private
 */
const submitEmployerRequest = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const {
    companyName,
    companyEmail,
    companyPhone,
    companyAddress,
    companyWebsite,
    industry,
    companySize,
    hiringNeeds
  } = req.body;

  if (!companyName || !companyEmail || !industry) {
    return res.status(400).json({
      success: false,
      error: 'Veuillez remplir les informations obligatoires (Nom, Email, Secteur)'
    });
  }

  // Check if a request already exists for this user
  const existing = await query('SELECT id, status FROM public.employer_requests WHERE user_id = $1', [userId]);
  if (existing.rows.length > 0) {
    return res.status(400).json({
      success: false,
      error: `Une demande est déjà ${existing.rows[0].status === 'pending' ? 'en cours d\'examen' : 'enregistrée'}.`
    });
  }

  const result = await query(
    `INSERT INTO public.employer_requests (
      user_id, company_name, company_email, company_phone, company_address,
      company_website, industry, company_size, hiring_needs
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING *`,
    [
      userId, companyName, companyEmail, companyPhone, companyAddress,
      companyWebsite, industry, companySize, hiringNeeds
    ]
  );

  const request = result.rows[0];

  // Notify admin in real-time
  socketService.broadcast('admin:new_employer_request', {
    id: request.id,
    company_name: request.company_name,
    user_id: userId
  });

  res.status(201).json({
    success: true,
    data: request,
    message: 'Votre demande employeur a été soumise avec succès et est en cours d\'examen.'
  });
});

/**
 * @desc    Get current user's employer status
 * @route   GET /api/employer/status
 * @access  Private
 */
const getEmployerStatus = asyncHandler(async (req, res) => {
  const userId = req.userId;

  const requestRes = await query(
    'SELECT * FROM public.employer_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
    [userId]
  );

  const profileRes = await query(
    'SELECT * FROM public.employer_profiles WHERE user_id = $1',
    [userId]
  );

  res.json({
    success: true,
    data: {
      request: requestRes.rows[0] || null,
      profile: profileRes.rows[0] || null
    }
  });
});

/**
 * @desc    Post a new job (Amazon-style)
 * @route   POST /api/employer/jobs
 * @access  Private (Employer only)
 */
const postJob = asyncHandler(async (req, res) => {
  await ensureEmployerTables();
  const userId = req.userId;

  // Verify user is an approved employer
  const profileRes = await query('SELECT id FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (profileRes.rows.length === 0) {
    return res.status(403).json({ success: false, error: 'Accès réservé aux employeurs approuvés' });
  }

  const employerId = profileRes.rows[0].id;
  const {
    title,
    description,
    location,
    jobType,
    salaryRange,
    requirements,
    benefits,
    category
  } = req.body;

  try {
    // Validation des champs obligatoires
    if (!title || !title.trim()) {
      return res.status(400).json({ success: false, error: 'Le titre est requis' });
    }
    if (!description || !description.trim()) {
      return res.status(400).json({ success: false, error: 'La description est requise' });
    }
    if (!location || !location.trim()) {
      return res.status(400).json({ success: false, error: 'La localisation est requise' });
    }

    // Validation de la longueur
    if (title.trim().length < 5) {
      return res.status(400).json({ success: false, error: 'Le titre doit contenir au moins 5 caractères' });
    }
    if (description.trim().length < 50) {
      return res.status(400).json({ success: false, error: 'La description doit contenir au moins 50 caractères' });
    }

    // Ensure requirements and benefits are arrays
    const requirementsArray = Array.isArray(requirements) ? requirements : (typeof requirements === 'string' ? requirements.split('\n').filter(r => r.trim()) : []);
    const benefitsArray = Array.isArray(benefits) ? benefits : (typeof benefits === 'string' ? benefits.split('\n').filter(b => b.trim()) : []);

    const result = await query(
      `INSERT INTO public.job_postings (
        employer_id, title, description, location, job_type, salary_range, requirements, benefits, category, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active')
      RETURNING *`,
      [employerId, title.trim(), description.trim(), location.trim(), jobType || 'CDI', salaryRange || 'Négociable', requirementsArray, benefitsArray, category || 'other']
    );

    logger.info(`Offre publiée : ${result.rows[0].id} par l'employeur ${employerId}`);

    res.status(201).json({
      success: true,
      data: result.rows[0],
      message: 'Offre d\'emploi publiée avec succès'
    });
  } catch (error) {
    logger.error('Error in postJob:', error.message);
    res.status(500).json({ success: false, error: 'Une erreur serveur est survenue lors de la publication' });
  }
});

/**
 * @desc    Get all job postings (Discovery)
 * @route   GET /api/employer/jobs
 * @access  Public
 */
const getAllJobs = asyncHandler(async (req, res) => {
  await ensureEmployerTables();
  const { category, search } = req.query;

  let sql = `
    SELECT j.*, e.company_name, e.company_email, e.industry, e.logo_url as company_logo
    FROM public.job_postings j
    JOIN public.employer_profiles e ON j.employer_id = e.id
    WHERE j.status = 'active'
  `;

  const params = [];

  if (category && category !== 'all') {
    sql += ` AND j.category = $${params.length + 1}`;
    params.push(category);
  }

  if (search) {
    sql += ` AND (j.title ILIKE $${params.length + 1} OR e.company_name ILIKE $${params.length + 1})`;
    params.push(`%${search}%`);
  }

  sql += ` ORDER BY j.created_at DESC`;

  const result = await query(sql, params);

  res.json({
    success: true,
    data: result.rows
  });
});

/**
 * @desc    Get job by ID with details
 * @route   GET /api/employer/jobs/:id
 */
const getJobById = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const result = await query(
    `SELECT j.*, e.company_name, e.company_email, e.industry, e.logo_url as company_logo, e.user_id as employer_user_id
     FROM public.job_postings j
     JOIN public.employer_profiles e ON j.employer_id = e.id
     WHERE j.id = $1`,
    [id]
  );

  if (result.rows.length === 0) {
    return res.status(404).json({ success: false, error: 'Offre d\'emploi non trouvée' });
  }

  // Enregistrer une vue (Asynchrone, ne bloque pas la réponse)
  const viewerId = req.userId || null;
  query('INSERT INTO public.job_views (job_id, viewer_id) VALUES ($1, $2)', [id, viewerId])
    .catch(err => logger.error('Error logging job view:', err.message));

  res.json({
    success: true,
    data: result.rows[0]
  });
});

/**
 * @desc    Add a comment to a job posting
 */
const addJobComment = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { jobId } = req.params;
  const { content } = req.body;

  if (!content) return res.status(400).json({ success: false, error: 'Contenu requis' });

  const result = await query(
    `INSERT INTO public.job_comments (job_id, user_id, content)
     VALUES ($1, $2, $3)
     RETURNING *`,
    [jobId, userId, content]
  );

  const comment = result.rows[0];

  // Get user info for real-time update
  const user = await query('SELECT full_name, avatar_url FROM public.profiles WHERE id = $1', [userId]);

  const commentWithUser = {
    ...comment,
    user: user.rows[0].full_name,
    avatar: user.rows[0].avatar_url
  };

  // Broadcast to anyone viewing this job (if we had specific job rooms, but for now broadcast)
  socketService.broadcast(`job:new_comment:${jobId}`, commentWithUser);

  res.status(201).json({
    success: true,
    data: commentWithUser
  });
});

/**
 * @desc    Get comments for a job
 */
const getJobComments = asyncHandler(async (req, res) => {
  const { jobId } = req.params;

  const result = await query(
    `SELECT c.*, p.full_name as user, p.avatar_url as avatar
     FROM public.job_comments c
     JOIN public.profiles p ON c.user_id = p.id
     WHERE c.job_id = $1
     ORDER BY c.created_at DESC`,
    [jobId]
  );

  res.json({
    success: true,
    data: result.rows
  });
});

/**
 * @desc    Admin: Approve employer request
 */
const approveRequest = asyncHandler(async (req, res) => {
  const { requestId } = req.params;
  const adminId = req.userId; // Middleware should ensure this is an admin

  const requestRes = await query('SELECT * FROM public.employer_requests WHERE id = $1', [requestId]);
  if (requestRes.rows.length === 0) return res.status(404).json({ success: false, error: 'Demande introuvable' });

  const request = requestRes.rows[0];

  // Update status
  await query(
    'UPDATE public.employer_requests SET status = \'approved\', updated_at = NOW() WHERE id = $1',
    [requestId]
  );

  // Create profile
  const profileResult = await query(
    `INSERT INTO public.employer_profiles (user_id, request_id, company_name, company_email, industry)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id) DO UPDATE SET is_active = true
     RETURNING *`,
    [request.user_id, requestId, request.company_name, request.company_email, request.industry]
  );

  // Get user info for email
  const userRes = await query('SELECT full_name, email FROM public.profiles WHERE id = $1', [request.user_id]);
  const user = userRes.rows[0];

  // Send email via mailService
  await mailService.sendEmployerApprovalEmail(user.email, user.full_name, request.company_name);

  // Notify user via Socket
  socketService.sendToUser(request.user_id, 'employer:request_approved', {
    companyName: request.company_name
  });

  res.json({
    success: true,
    message: 'Demande approuvée et profil employeur créé'
  });
});

/**
 * @desc    Get current employer's job postings
 * @route   GET /api/employer/me/jobs
 * @access  Private (Employer only)
 */
const getMyJobs = asyncHandler(async (req, res) => {
  await ensureEmployerTables();
  const userId = req.userId;

  // Verify user is an employer
  const employerRes = await query('SELECT id FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (employerRes.rows.length === 0) {
    return res.status(403).json({ success: false, error: 'Accès réservé aux employeurs' });
  }

  const employerId = employerRes.rows[0].id;

  const result = await query(
    `SELECT j.*, e.company_name, e.company_email, e.industry, e.logo_url as company_logo,
           (SELECT COUNT(*) FROM public.job_applications WHERE job_id = j.id) as applications_count
     FROM public.job_postings j
     JOIN public.employer_profiles e ON j.employer_id = e.id
     WHERE j.employer_id = $1
     ORDER BY j.created_at DESC`,
    [employerId]
  );

  res.json({
    success: true,
    data: result.rows
  });
});

/**
 * @desc    Apply for a job
 * @route   POST /api/employer/jobs/:jobId/apply
 * @access  Private
 */
const applyForJob = asyncHandler(async (req, res) => {
  await ensureEmployerTables();
  const userId = req.userId;
  const { jobId } = req.params;
  const { coverLetter, resumeUrl } = req.body;

  // Check if already applied
  const existing = await query('SELECT id FROM public.job_applications WHERE job_id = $1 AND applicant_id = $2', [jobId, userId]);
  if (existing.rows.length > 0) {
    return res.status(400).json({ success: false, error: 'Vous avez déjà postulé à cette offre.' });
  }

  const result = await query(
    `INSERT INTO public.job_applications (job_id, applicant_id, cover_letter, resume_url)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [jobId, userId, coverLetter, resumeUrl]
  );

  const application = result.rows[0];

  // Notify Employer
  const jobRes = await query(
    'SELECT j.title, e.user_id as employer_user_id, e.company_name FROM public.job_postings j JOIN public.employer_profiles e ON j.employer_id = e.id WHERE j.id = $1',
    [jobId]
  );

  if (jobRes.rows.length > 0) {
    const job = jobRes.rows[0];
    socketService.emitToUser(job.employer_user_id, 'employer:new_application', {
      jobTitle: job.title,
      applicationId: application.id
    });
  }

  res.status(201).json({
    success: true,
    data: application,
    message: 'Votre candidature a été envoyée avec succès.'
  });
});

/**
 * @desc    Get applications for employer (All or specific job)
 * @route   GET /api/employer/applications
 * @access  Private (Employer only)
 */
const getApplications = asyncHandler(async (req, res) => {
  await ensureEmployerTables();
  const userId = req.userId;
  const { jobId } = req.query;

  const empRes = await query('SELECT id FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (empRes.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès restreint' });

  const employerId = empRes.rows[0].id;

  let sql = `
    SELECT ja.*, p.full_name as applicant_name, p.email as applicant_email, p.avatar_url as applicant_avatar,
           j.title as job_title
    FROM public.job_applications ja
    JOIN public.profiles p ON ja.applicant_id = p.id
    JOIN public.job_postings j ON ja.job_id = j.id
    WHERE j.employer_id = $1
  `;
  const params = [employerId];

  if (jobId) {
    sql += ` AND ja.job_id = $2`;
    params.push(jobId);
  }

  sql += ` ORDER BY ja.applied_at DESC`;

  const result = await query(sql, params);
  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Update application status
 */
const updateApplicationStatus = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { status } = req.body; // 'reviewed', 'shortlisted', 'rejected', 'hired'

  const result = await query(
    'UPDATE public.job_applications SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
    [status, id]
  );

  if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Candidature non trouvée' });

  const app = result.rows[0];

  // Notify Candidate
  socketService.emitToUser(app.applicant_id, 'job:application_updated', {
    applicationId: app.id,
    status
  });

  res.json({ success: true, message: 'Statut de la candidature mis à jour.', data: app });
});

/**
 * @desc    Search for talents (users with completed profiles)
 * @route   GET /api/employer/talents
 * @access  Private (Employer only)
 */
const searchTalents = asyncHandler(async (req, res) => {
  const { search } = req.query;
  const userId = req.userId;

  // Verify user is an employer
  const employerRes = await query('SELECT id FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (employerRes.rows.length === 0) {
    return res.status(403).json({ success: false, error: 'Accès réservé aux employeurs' });
  }

  let sql = `
    SELECT id, full_name, username, avatar_url, country, city, bio, is_verified
    FROM public.profiles
    WHERE is_global_admin = FALSE AND id != $1
  `;
  const params = [userId];

  if (search) {
    sql += ` AND (full_name ILIKE $2 OR username ILIKE $2 OR bio ILIKE $2 OR city ILIKE $2)`;
    params.push(`%${search}%`);
  }

  sql += ` LIMIT 50`;

  const result = await query(sql, params);

  res.json({
    success: true,
    data: result.rows
  });
});

/**
 * @desc    Get analytics for employer
 * @route   GET /api/employer/analytics
 */
const getAnalytics = asyncHandler(async (req, res) => {
  await ensureEmployerTables();
  const userId = req.userId;

  // Verify employer
  const empRes = await query('SELECT id FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (empRes.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès restreint' });

  const employerId = empRes.rows[0].id;

  // 1. Vues totales
  const totalViewsRes = await query(`
    SELECT COUNT(*) as total
    FROM public.job_views jv
    JOIN public.job_postings jp ON jv.job_id = jp.id
    WHERE jp.employer_id = $1
  `, [employerId]);

  // 2. Candidatures totales
  const totalAppsRes = await query(`
    SELECT COUNT(*) as total
    FROM public.job_applications ja
    JOIN public.job_postings jp ON ja.job_id = jp.id
    WHERE jp.employer_id = $1
  `, [employerId]);

  // 3. Répartition par catégorie
  const catRes = await query(`
    SELECT category as label, COUNT(*) as value
    FROM public.job_postings
    WHERE employer_id = $1
    GROUP BY category
  `, [employerId]);

  // 4. Daily stats (Optimized to return 7 days even with zeros)
  const dailyStatsRes = await query(`
    WITH days AS (
      SELECT date_trunc('day', d)::date as day
      FROM generate_series(now() - interval '6 days', now(), '1 day') d
    )
    SELECT
      TO_CHAR(days.day, 'DD/MM') AS label,
      (SELECT COUNT(*) FROM public.job_views jv JOIN public.job_postings jp ON jv.job_id = jp.id WHERE jp.employer_id = $1 AND date_trunc('day', jv.viewed_at)::date = days.day) as views,
      (SELECT COUNT(*) FROM public.job_applications ja JOIN public.job_postings jp ON ja.job_id = jp.id WHERE jp.employer_id = $1 AND date_trunc('day', ja.applied_at)::date = days.day) as apps
    FROM days
    ORDER BY days.day ASC
  `, [employerId]);

  const dailyViews = dailyStatsRes.rows.map(r => parseInt(r.views));
  const dailyApps = dailyStatsRes.rows.map(r => parseInt(r.apps));

  const colors = ['#4CAF50', '#2196F3', '#FF9800', '#9C27B0', '#F44336'];
  const categories = catRes.rows.map((r, i) => ({
    label: r.label || 'Autre',
    value: parseInt(r.value),
    color: colors[i % colors.length]
  }));

  const stats = {
    totalViews: parseInt(totalViewsRes.rows[0]?.total || 0),
    totalApplications: parseInt(totalAppsRes.rows[0]?.total || 0),
    dailyLabels: dailyStatsRes.rows.map((row) => row.label),
    dailyViews,
    dailyApplications: dailyApps,
    categories
  };

  res.json({
    success: true,
    data: stats
  });
});

/**
 * @desc    Export employer data
 */
const exportData = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const empRes = await query('SELECT * FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (empRes.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès restreint' });

  const employer = empRes.rows[0];
  const jobs = await query('SELECT * FROM public.job_postings WHERE employer_id = $1', [employer.id]);

  const exportPayload = {
    company: employer.company_name,
    industry: employer.industry,
    exported_at: new Date(),
    job_postings: jobs.rows
  };

  res.json({
    success: true,
    data: exportPayload,
    message: 'Données exportées avec succès (Format JSON)'
  });
});

/**
 * @desc    Update employer settings
 */
const updateSettings = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { companyName, industry, logoUrl } = req.body;

  const result = await query(
    `UPDATE public.employer_profiles
     SET company_name = COALESCE($1, company_name),
         industry = COALESCE($2, industry),
         logo_url = COALESCE($3, logo_url)
     WHERE user_id = $4
     RETURNING *`,
    [companyName, industry, logoUrl, userId]
  );

  if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Profil non trouvé' });

  res.json({
    success: true,
    data: result.rows[0],
    message: 'Paramètres mis à jour'
  });
});

/**
 * @desc    Get employer schedules
 */
const getSchedules = asyncHandler(async (req, res) => {
  await ensureEmployerTables();
  const userId = req.userId;
  const empRes = await query('SELECT id FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (empRes.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès restreint' });

  const result = await query(
    'SELECT * FROM public.employer_schedules WHERE employer_id = $1 ORDER BY start_at ASC',
    [empRes.rows[0].id]
  );

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Create a new schedule
 */
const createSchedule = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { title, description, startAt, endAt, type, candidateName, candidateId, location } = req.body;

  const empRes = await query('SELECT id, company_name FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (empRes.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès restreint' });

  const result = await query(
    `INSERT INTO public.employer_schedules (
      employer_id, title, description, start_at, end_at, type, candidate_name, candidate_id, location
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [empRes.rows[0].id, title, description, startAt, endAt, type || 'interview', candidateName, candidateId || null, location]
  );

  const schedule = result.rows[0];

  // Notify Candidate if ID is provided
  if (candidateId) {
    socketService.emitToUser(candidateId, 'job:interview_scheduled', {
      scheduleId: schedule.id,
      title,
      startAt,
      companyName: empRes.rows[0].company_name
    });
  }

  res.status(201).json({ success: true, data: schedule, message: 'Événement planifié avec succès' });
});

/**
 * @desc    Get employer's recent chats with candidates
 */
const getEmployerRecentChats = asyncHandler(async (req, res) => {
  const userId = req.userId;

  // Verify employer
  const empRes = await query('SELECT id FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (empRes.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès restreint' });

  // Get chats where the employer is a participant and that involve job applications or recent messages
  const result = await query(`
    SELECT c.id, c.name, c.last_message, c.last_message_at,
           p.full_name as peer_name, p.avatar_url as peer_avatar, p.id as peer_id
    FROM public.chats c
    JOIN public.chat_participants cp1 ON c.id = cp1.chat_id AND cp1.user_id = $1
    JOIN public.chat_participants cp2 ON c.id = cp2.chat_id AND cp2.user_id != $1
    JOIN public.profiles p ON cp2.user_id = p.id
    WHERE c.type = 'private'
    ORDER BY c.last_message_at DESC
    LIMIT 10
  `, [userId]);

  res.json({ success: true, data: result.rows });
});

/**
 * @desc    Delete a schedule
 */
const deleteSchedule = asyncHandler(async (req, res) => {
  const userId = req.userId;
  const { id } = req.params;

  const empRes = await query('SELECT id FROM public.employer_profiles WHERE user_id = $1', [userId]);
  if (empRes.rows.length === 0) return res.status(403).json({ success: false, error: 'Accès restreint' });

  await query('DELETE FROM public.employer_schedules WHERE id = $1 AND employer_id = $2', [id, empRes.rows[0].id]);

  res.json({ success: true, message: 'Événement supprimé' });
});

module.exports = {
  submitEmployerRequest,
  getEmployerStatus,
  postJob,
  getAllJobs,
  getJobById,
  addJobComment,
  getJobComments,
  approveRequest,
  searchTalents,
  getMyJobs,
  getAnalytics,
  exportData,
  updateSettings,
  getSchedules,
  createSchedule,
  deleteSchedule,
  applyForJob,
  getApplications,
  updateApplicationStatus,
  getEmployerRecentChats,
  ensureEmployerTables
};

let employerTablesInitialization;

function ensureEmployerTables() {
  if (!employerTablesInitialization) {
    employerTablesInitialization = initializeEmployerTables().catch((error) => {
      employerTablesInitialization = null;
      throw error;
    });
  }
  return employerTablesInitialization;
}

async function initializeEmployerTables() {
  try {
    // Split queries to ensure compatibility
    await query(`
      CREATE TABLE IF NOT EXISTS public.job_views (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          job_id UUID REFERENCES public.job_postings(id) ON DELETE CASCADE,
          viewer_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
          viewed_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS public.job_applications (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          job_id UUID REFERENCES public.job_postings(id) ON DELETE CASCADE,
          applicant_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
          cover_letter TEXT,
          resume_url TEXT,
          status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed', 'shortlisted', 'rejected', 'hired')),
          applied_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // Ensure category column exists (legacy fix)
    await query('ALTER TABLE public.job_postings ADD COLUMN IF NOT EXISTS category TEXT DEFAULT \'other\'');

    // SÉCURITÉ : S'assurer que la colonne 'status' existe et est bien remplie
    await query('ALTER TABLE public.job_postings ADD COLUMN IF NOT EXISTS status TEXT DEFAULT \'active\'');
    await query('UPDATE public.job_postings SET status = \'active\' WHERE status IS NULL');

    // Planning Table
    await query(`
      CREATE TABLE IF NOT EXISTS public.employer_schedules (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          employer_id UUID REFERENCES public.employer_profiles(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT,
          start_at TIMESTAMP WITH TIME ZONE NOT NULL,
          end_at TIMESTAMP WITH TIME ZONE NOT NULL,
          type TEXT DEFAULT 'interview',
          candidate_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
          candidate_name TEXT,
          location TEXT,
          status TEXT DEFAULT 'scheduled',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);

    // Migration for candidate_id and type check if table exists
    try {
        await query('ALTER TABLE public.employer_schedules ADD COLUMN IF NOT EXISTS candidate_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL');
        await query('ALTER TABLE public.employer_schedules DROP CONSTRAINT IF EXISTS employer_schedules_type_check');
        await query('ALTER TABLE public.employer_schedules ADD CONSTRAINT employer_schedules_type_check CHECK (type IN (\'interview\', \'meeting\', \'onboarding\', \'other\'))');
    } catch (e) {
        logger.warn('Unable to update employer schedule constraints:', e.message);
    }

    // S'assurer que tous les profils employeurs sont actifs
    await query('UPDATE public.employer_profiles SET is_active = TRUE WHERE is_active IS NULL');

  } catch (e) {
    logger.error('Error ensuring employer tables:', e.message);
    throw e;
  }
}
