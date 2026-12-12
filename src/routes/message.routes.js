const express = require('express');
const router = express.Router();
const chatController = require('../controllers/chat.controller');
const { authenticate, checkChatParticipation } = require('../middleware/auth.middleware');
const chatRateLimiter = require('../middleware/chat-rate-limit');

// Protéger toutes les routes
router.use(authenticate, chatRateLimiter);

/**
 * @route   GET /api/messages/:chatId
 * @desc    Obtenir les messages d'une conversation
 */
router.get('/:chatId', checkChatParticipation, chatController.getMessages);

/**
 * @route   PUT /api/messages/:chatId/read
 */
router.put('/:chatId/read', checkChatParticipation, chatController.markAsRead);

/**
 * @route   POST /api/messages/schedule
 * @desc    Programmer l'envoi d'un message texte
 */
router.post('/schedule', checkChatParticipation, chatController.scheduleMessage);

/**
 * @route   DELETE /api/messages/scheduled/:scheduledMessageId
 * @desc    Annuler un message programmé avant son envoi
 */
router.delete('/scheduled/:scheduledMessageId', chatController.cancelScheduledMessage);

/**
 * @route   POST /api/messages
 * @desc    Envoyer un message
 */
router.post('/', checkChatParticipation, chatController.sendMessage);

/**
 * @route   DELETE /api/messages/:messageId
 * @desc    Supprimer un message
 */
router.delete('/:messageId', chatController.deleteMessage);

/**
 * @route   POST /api/messages/:messageId/translate
 */
router.post('/:messageId/translate', chatController.translateMessage);

/**
 * @route   POST /api/messages/:messageId/translate-voice
 */
router.post('/:messageId/translate-voice', chatController.translateAudioMessage);

/**
 * @route   PUT /api/messages/:messageId/react
 */
router.put('/:messageId/react', chatController.reactToMessage);

module.exports = router;
