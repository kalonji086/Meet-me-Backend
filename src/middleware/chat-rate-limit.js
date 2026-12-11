const rateLimit = require('express-rate-limit');

module.exports = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  keyGenerator: (req) => `user:${req.userId}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Trop de requêtes',
    message: 'Limite de messagerie atteinte. Veuillez réessayer plus tard.',
  },
});
