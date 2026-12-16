const logger = require('../utils/logger');
const { query } = require('../config/db');
const config = require('../../config/config');
const notificationService = require('./notification.service');
const { countUnreadMessages, markMessagesAsRead } = require('./message-read.service');
const callSignalingService = require('./call-signaling.service');
const jwt = require('jsonwebtoken');
const deviceSessionService = require('./device-session.service');
const { ensureSchoolParentLinks } = require('../utils/schoolParentLinks');

const SCHOOL_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ADMIN_NOTIFICATION_EVENTS = new Set([
  'admin:new_audit',
  'admin:new_verification',
  'admin:new_school_account_request',
  'admin:new_web_quote',
  'admin:new_pending_action',
  'admin_new_user',
  'admin_user_login',
  'admin:new_appeal',
  'admin:new_market',
  'admin:new_employer_request',
  'admin:new_school_request',
  'admin:new_group',
  'admin:collaborator_login',
  'admin_new_report',
]);

const describeAdminEvent = (event, data = {}) => {
  const name = data.name || data.fullName || data.full_name || 'Un utilisateur';
  const organization = data.business_name || data.company_name || data.school_name;
  const descriptions = {
    'admin:new_audit': ['Action administrative', `${data.actor_name || 'Un administrateur'} : ${data.action_type || 'action enregistrée'}`],
    'admin:new_verification': ['Nouvelle demande de vérification', `${name} a soumis ses documents d’identité.`],
    'admin:new_school_account_request': ['Nouvelle demande de compte École', `${name} — ${data.role || 'compte scolaire'}${data.schoolName ? ` · ${data.schoolName}` : ''}`],
    'admin:new_web_quote': ['Nouvelle demande de devis', `Demande de ${data.client_name || name} reçue via le portfolio.`],
    'admin:new_pending_action': ['Action en attente d’approbation', `${data.requestedBy || name} demande ${data.actionType || 'une action'}${data.targetName ? ` sur ${data.targetName}` : ''}.`],
    'admin_new_user': ['Nouveau membre', `${data.user?.name || name} a rejoint Acemia.`],
    'admin_user_login': ['Connexion utilisateur', `${name} vient de se connecter.`],
    'admin:new_appeal': ['Nouvelle demande de support', `${data.type || 'Demande'}${data.reason ? ` : ${data.reason}` : ''}`],
    'admin:new_market': ['Nouvelle demande Market', organization ? `Demande reçue pour ${organization}.` : 'Une demande Market a été reçue.'],
    'admin:new_employer_request': ['Nouvelle demande Emploi', organization ? `Demande reçue pour ${organization}.` : 'Une demande employeur a été reçue.'],
    'admin:new_school_request': ['Nouvelle demande École', organization ? `Demande reçue pour ${organization}.` : 'Une demande École a été reçue.'],
    'admin:new_group': ['Nouveau groupe', `Le groupe ${data.name || 'sans nom'} vient d’être créé.`],
    'admin:collaborator_login': ['Connexion collaborateur', `${name} vient d’entrer dans le panneau Admin.`],
    'admin_new_report': ['Nouveau signalement', `${data.report_type || 'Contenu'}${data.reason ? ` : ${data.reason}` : ''}`],
  };
  return descriptions[event];
};

class SocketService {
  constructor() {
    this.io = null;
    this.connectedUsers = new Map(); // socketId -> userId
    this.userSockets = new Map(); // userId -> Set of socketIds
    this.socketSessions = new Map(); // socketId -> sessionId
    this.sessionSockets = new Map(); // sessionId -> Set of socketIds
    this.legalNamespace = null;
  }

  initialize(io) {
    this.io = io;
    this.legalNamespace = io.of('/legal');

    io.on('connection', (socket) => {
      logger.socket('connection', socket.id);

      // Authentification du socket
      socket.on('authenticate', async (data) => {
        await this.handleAuthentication(socket, data);
      });

      socket.on('authenticate_school_session', async (data) => {
        await this.handleSchoolSessionAuthentication(socket, data);
      });
      socket.on('school:join_group', async (data) => {
        await this.handleSchoolGroupJoin(socket, data);
      });
      socket.on('school:leave_group', (data) => {
        const groupId = data?.groupId;
        if (SCHOOL_UUID_PATTERN.test(String(groupId || ''))) socket.leave(`school:group:${groupId}`);
      });
      socket.on('school:typing', async (data) => {
        await this.handleSchoolTyping(socket, data);
      });

      // Rejoindre une conversation
      socket.on('join_chat', async (chatId) => {
        await this.handleJoinChat(socket, chatId);
      });

      // Quitter une conversation
      socket.on('leave_chat', (chatId) => {
        this.handleLeaveChat(socket, chatId);
      });

      // Envoyer un message
      socket.on('send_message', async (data) => {
        await this.handleSendMessage(socket, data);
      });

      // Marquer un message comme lu
      socket.on('mark_as_read', async (data) => {
        await this.handleMarkAsRead(socket, data);
      });

      // Marquer un message comme délivré
      socket.on('mark_as_delivered', async (data) => {
        await this.handleMarkAsDelivered(socket, data);
      });

      socket.on('call:offer', (data) => {
        void callSignalingService.handleOffer(this, socket, data);
      });
      socket.on('call:ringing', (data) => {
        void callSignalingService.handleRinging(this, socket, data);
      });
      socket.on('call:accept', (data) => {
        void callSignalingService.handleAccept(this, socket, data);
      });
      socket.on('call:reject', (data) => {
        void callSignalingService.handleReject(this, socket, data);
      });
      socket.on('call:hangup', (data) => {
        void callSignalingService.handleHangup(this, socket, data);
      });
      socket.on('call:media_state', (data) => {
        void callSignalingService.handleMediaState(this, socket, data);
      });

      // Réagir à un message
      socket.on('react_to_message', async (data) => {
        await this.handleReaction(socket, data);
      });

      // Éditer un message
      socket.on('edit_message', async (data) => {
        await this.handleEditMessage(socket, data);
      });

      // Supprimer un message
      socket.on('delete_message', async (data) => {
        await this.handleDeleteMessage(socket, data);
      });

      // Mettre à jour le statut utilisateur
      socket.on('update_status', async (data) => {
        await this.handleUpdateStatus(socket, data);
      });

      // Typing indicator
      socket.on('typing', (data) => {
        this.handleTyping(socket, data);
      });

      // Stop typing
      socket.on('stop_typing', (data) => {
        this.handleStopTyping(socket, data);
      });

      // Déconnexion
      socket.on('disconnect', async () => {
        await this.handleDisconnect(socket);
      });

      // Gestion des erreurs
      socket.on('error', (error) => {
        logger.error('Erreur Socket.IO:', error);
      });
    });
  }

  async handleSchoolSessionAuthentication(socket, data) {
    try {
      if (typeof data?.token !== 'string') {
        socket.emit('school:authentication_error', { error: 'Session scolaire manquante.' });
        return;
      }
      const decoded = jwt.verify(data.token, config.jwt.secret);
      if (!decoded.schoolSession || !SCHOOL_UUID_PATTERN.test(String(decoded.schoolId || '')) ||
          !SCHOOL_UUID_PATTERN.test(String(decoded.principalId || ''))) {
        socket.emit('school:authentication_error', { error: 'Session scolaire invalide.' });
        socket.disconnect(true);
        return;
      }
      const approved = await query(
        `SELECT id FROM public.school_requests
         WHERE id = $1 AND LOWER(status) IN ('approuve', 'approuvé')`,
        [decoded.schoolId]
      );
      if (!approved.rows.length) {
        socket.emit('school:authentication_error', { error: 'École non approuvée.' });
        socket.disconnect(true);
        return;
      }
      const table = decoded.principalType === 'student' ? 'school_students'
        : decoded.principalType === 'parent' ? 'school_parent_accounts'
          : decoded.principalType === 'staff' ? 'school_account_requests' : null;
      if (!table) {
        socket.emit('school:authentication_error', { error: 'Profil scolaire invalide.' });
        socket.disconnect(true);
        return;
      }
      const roleFilter = decoded.principalType === 'staff'
        ? " AND LOWER(status) IN ('approuve', 'approuvé') AND COALESCE(is_active, TRUE) = TRUE"
        : ' AND COALESCE(is_active, TRUE) = TRUE';
      const principal = await query(
        `SELECT id${decoded.principalType === 'staff' ? ', role' : ''}
         FROM public.${table} WHERE id = $1 AND school_id = $2${roleFilter}`,
        [decoded.principalId, decoded.schoolId]
      );
      if (!principal.rows.length || (decoded.principalType === 'staff' && principal.rows[0].role !== decoded.role)) {
        socket.emit('school:authentication_error', { error: 'Compte scolaire inactif.' });
        socket.disconnect(true);
        return;
      }
      if (decoded.principalType === 'parent') {
        await ensureSchoolParentLinks();
        const linked = await query(
          `SELECT 1 FROM public.school_parent_students ps
           JOIN public.school_students s ON s.id = ps.student_id AND s.school_id = ps.school_id
           WHERE ps.school_id = $1 AND ps.parent_id = $2 AND COALESCE(s.is_active, TRUE) = TRUE
           LIMIT 1`,
          [decoded.schoolId, decoded.principalId]
        );
        if (!linked.rows.length) {
          socket.emit('school:authentication_error', { error: 'Aucun enfant actif rattaché à ce compte.' });
          socket.disconnect(true);
          return;
        }
      }
      socket.data.schoolPrincipal = {
        schoolId: decoded.schoolId,
        principalType: decoded.principalType,
        principalId: decoded.principalId,
        role: decoded.role
      };
      socket.join(`school:${decoded.schoolId}`);
      socket.emit('school:authenticated', { success: true });
    } catch (error) {
      logger.error('Erreur d’authentification de session scolaire Socket.IO:', error);
      socket.emit('school:authentication_error', { error: 'Erreur d’authentification scolaire.' });
      socket.disconnect(true);
    }
  }

  async handleSchoolGroupJoin(socket, data) {
    const groupId = data?.groupId;
    if (!SCHOOL_UUID_PATTERN.test(String(groupId || ''))) {
      socket.emit('school:error', { groupId, error: 'Session scolaire ou groupe invalide.' });
      return;
    }
    try {
      let principal = socket.data?.schoolPrincipal;
      if (!principal) {
        const userId = this.connectedUsers.get(socket.id);
        if (!userId) {
          socket.emit('school:error', { groupId, error: 'Session scolaire ou groupe invalide.' });
          return;
        }
        const ownedSchool = await query(
          `SELECT id FROM public.school_requests
           WHERE user_id = $1 AND LOWER(status) IN ('approuve', 'approuvé')
           ORDER BY created_at DESC LIMIT 1`,
          [userId]
        );
        if (!ownedSchool.rows.length) {
          socket.emit('school:error', { groupId, error: 'Accès réservé au promoteur de l’établissement.' });
          return;
        }
        principal = {
          schoolId: ownedSchool.rows[0].id,
          principalType: 'promoter',
          principalId: userId,
          role: 'promoter'
        };
        socket.data.schoolPrincipal = principal;
      }
      const group = await query(
        `SELECT id FROM public.school_communication_groups
         WHERE id = $1 AND school_id = $2 AND is_active = TRUE`,
        [groupId, principal.schoolId]
      );
      if (!group.rows[0]) {
        socket.emit('school:error', { groupId, error: 'Groupe introuvable.' });
        return;
      }
      let membership = { rows: [] };
      if (principal.principalType === 'staff') {
        const allowedRoles = new Set(['directeur', 'prefet', 'enseignant', 'professeur']);
        if (!allowedRoles.has(String(principal.role || '').toLowerCase())) {
          socket.emit('school:error', { groupId, error: 'Accès refusé à ce groupe de classe.' });
          return;
        }
        const moduleAccess = await query(
          `SELECT modules FROM public.school_staff_module_assignments
           WHERE school_id = $1 AND staff_id = $2`,
          [principal.schoolId, principal.principalId]
        );
        if (moduleAccess.rows.length &&
            (!Array.isArray(moduleAccess.rows[0].modules) || !moduleAccess.rows[0].modules.includes('school-groups'))) {
          socket.emit('school:error', { groupId, error: 'Le module Groupe n’est pas attribué à votre compte.' });
          return;
        }
      }
      if (['student', 'parent', 'staff'].includes(principal.principalType)) {
        membership = await query(
          `SELECT 1 FROM public.school_communication_group_members
           WHERE group_id = $1 AND principal_type = $2 AND principal_id = $3`,
          [groupId, principal.principalType, principal.principalId]
        );
      } else if (principal.principalType === 'promoter') {
        membership = { rows: [{}] };
      }
      if (!membership?.rows.length) {
        socket.emit('school:error', { groupId, error: 'Accès refusé à ce groupe de classe.' });
        return;
      }
      socket.join(`school:group:${groupId}`);
      socket.emit('school:group_joined', { groupId });
    } catch (error) {
      logger.error('Erreur de connexion au groupe scolaire:', error);
      socket.emit('school:error', { groupId, error: 'Impossible de rejoindre ce groupe.' });
    }
  }

  async revokeSchoolGroupMember(groupId, principalType, principalId, reason = 'membership_removed') {
    if (!this.io) return false;
    const room = `school:group:${groupId}`;
    const sockets = await this.io.in(room).fetchSockets();
    await Promise.all(sockets.map(async (socket) => {
      const principal = socket.data?.schoolPrincipal;
      if (principal?.principalType !== principalType || String(principal.principalId) !== String(principalId)) return;
      socket.emit('school:group_access_revoked', { groupId, reason });
      await socket.leave(room);
    }));
    return true;
  }

  async revokeSchoolGroup(groupId, reason = 'group_deleted') {
    if (!this.io) return false;
    const room = `school:group:${groupId}`;
    const sockets = await this.io.in(room).fetchSockets();
    await Promise.all(sockets.map(async (socket) => {
      socket.emit('school:group_access_revoked', { groupId, reason });
      await socket.leave(room);
    }));
    return true;
  }

  async handleSchoolTyping(socket, data) {
    const principal = socket.data?.schoolPrincipal;
    const groupId = data?.groupId;
    if (!principal || !SCHOOL_UUID_PATTERN.test(String(groupId || '')) ||
        !socket.rooms.has(`school:group:${groupId}`)) return;
    socket.to(`school:group:${groupId}`).emit('school:typing', {
      groupId,
      principalType: principal.principalType,
      principalId: principal.principalId,
      active: Boolean(data.active)
    });
  }

  /**
   * Gérer l'authentification du socket
   */
  async handleAuthentication(socket, data) {
    try {
      const { userId, token, appVersion } = data;

      if (!userId || !token) {
        socket.emit('authentication_error', { error: 'Données d\'authentification manquantes' });
        return;
      }

      const decoded = jwt.verify(token, config.jwt.secret);
      if (String(decoded.userId) !== String(userId)) {
        socket.emit('authentication_error', { error: 'Session invalide' });
        socket.disconnect(true);
        return;
      }
      if (decoded.sid && !(await deviceSessionService.isSessionValid(decoded.sid, userId))) {
        socket.emit('authentication_error', { error: 'Cette session a été révoquée.' });
        socket.disconnect(true);
        return;
      }

      // Vérifier l'utilisateur dans Postgres
      const result = await query(
        'SELECT id, full_name, email, avatar_url, status, is_locked, is_global_admin FROM public.profiles WHERE id = $1',
        [userId]
      );

      const user = result.rows[0];
      
      if (!user) {
        socket.emit('authentication_error', { error: 'Utilisateur non trouvé' });
        return;
      }
      if (user.is_locked && !user.is_global_admin) {
        socket.emit('authentication_error', { error: 'Compte bloqué' });
        socket.disconnect(true);
        return;
      }
      if (decoded.sid) await deviceSessionService.touchSession(decoded.sid);
      if (typeof appVersion === 'string' && /^\d+(?:\.\d+){1,2}$/.test(appVersion)) {
        const versionUpdate = await query(
          'UPDATE public.profiles SET app_version = $1, last_update_at = NOW() WHERE id = $2 RETURNING last_update_at',
          [appVersion, userId]
        );
        if (versionUpdate.rows[0]) {
          this.broadcast('admin:app_version_updated', {
            userId,
            appVersion,
            last_update_at: versionUpdate.rows[0].last_update_at
          });
        }
      }

      // Stocker la connexion
      this.connectedUsers.set(socket.id, userId);
      if (decoded.sid) {
        this.socketSessions.set(socket.id, decoded.sid);
        if (!this.sessionSockets.has(decoded.sid)) this.sessionSockets.set(decoded.sid, new Set());
        this.sessionSockets.get(decoded.sid).add(socket.id);
      }

      const userIdStr = userId.toString();
      if (!this.userSockets.has(userIdStr)) {
        this.userSockets.set(userIdStr, new Set());
      }
      this.userSockets.get(userIdStr).add(socket.id);

      // Mettre à jour le statut de l'utilisateur
      await query(
        "UPDATE public.profiles SET status = 'online', last_seen = NOW(), status_updated_at = NOW() WHERE id = $1",
        [userId]
      );

      // Rejoindre la room de l'utilisateur
      socket.join(`user:${userId}`);

      // Notifier les autres utilisateurs
      this.notifyUserStatusChange(userId, 'online');
      this.broadcast('admin:login_tracking_updated', { userId, sessionId: decoded.sid || null, status: 'online' });

      logger.socket('authenticated', socket.id, { userId: user.id, email: user.email });

      socket.emit('authenticated', {
        success: true,
        user: {
          id: user.id,
          name: user.full_name,
          email: user.email,
          avatar: user.avatar_url,
          status: 'online',
          lastSeen: new Date()
        },
      });

      // Envoyer la liste des conversations actives
      await this.sendUserChats(socket, userId);

    } catch (error) {
      logger.error('Erreur d\'authentification Socket.IO:', error);
      socket.emit('authentication_error', { error: 'Erreur d\'authentification' });
      socket.disconnect(true);
    }
  }

  /**
   * Gérer la connexion à une conversation
   */
  async handleJoinChat(socket, chatId) {
    const userId = this.connectedUsers.get(socket.id);
    
    if (!userId) {
      socket.emit('error', { error: 'Non authentifié' });
      return;
    }

    try {
      const participant = await query(
        'SELECT 1 FROM public.chat_participants WHERE chat_id = $1 AND user_id = $2',
        [chatId, userId]
      );
      if (participant.rows.length === 0) {
        socket.emit('error', { error: 'Conversation non trouvée ou accès refusé' });
        return;
      }

      socket.join(`chat:${chatId}`);
      logger.socket('join_chat', socket.id, { chatId, userId });
    } catch (error) {
      logger.error('Erreur lors de la connexion à une conversation:', error);
      socket.emit('error', { error: 'Impossible de rejoindre cette conversation' });
    }
  }

  /**
   * Gérer la déconnexion d'une conversation
   */
  handleLeaveChat(socket, chatId) {
    const userId = this.connectedUsers.get(socket.id);
    
    if (!userId) {
      socket.emit('error', { error: 'Non authentifié' });
      return;
    }

    socket.leave(`chat:${chatId}`);
    logger.socket('leave_chat', socket.id, { chatId, userId });
  }

  /**
   * Gérer l'envoi d'un message
   */
  async handleSendMessage(socket, data) {
    try {
      const userId = this.connectedUsers.get(socket.id);
      
      if (!userId) {
        socket.emit('error', { error: 'Non authentifié' });
        return;
      }

      const { chatId, content, type, fileUrl } = data;

      // Vérifier la conversation et la participation
      const participantResult = await query(
        'SELECT 1 FROM public.chat_participants WHERE chat_id = $1 AND user_id = $2',
        [chatId, userId]
      );
      
      if (participantResult.rows.length === 0) {
        socket.emit('error', { error: 'Conversation non trouvée ou accès refusé' });
        return;
      }

      // Créer le message dans Postgres
      const messageResult = await query(
        `INSERT INTO public.messages (chat_id, sender_id, content, type, file_url)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [chatId, userId, content || '', type || 'text', fileUrl || null]
      );

      const message = messageResult.rows[0];

      // Récupérer les infos de l'expéditeur
      const senderResult = await query(
        'SELECT id, full_name, avatar_url FROM public.profiles WHERE id = $1',
        [userId]
      );
      const sender = senderResult.rows[0];

      const messageDataToSend = {
        id: message.id,
        chatId: message.chat_id,
        content: message.content,
        type: message.type,
        fileUrl: message.file_url,
        status: message.status,
        createdAt: message.created_at,
        sender: {
          id: sender.id,
          name: sender.full_name,
          avatar: sender.avatar_url
        }
      };

      // Envoyer le message à tous les participants de la conversation
      this.io.to(`chat:${chatId}`).emit('new_message', {
        chatId,
        message: messageDataToSend,
      });

      // Notifier les autres participants pour les notifications push
      const participantsResult = await query(
        'SELECT user_id FROM public.chat_participants WHERE chat_id = $1 AND user_id != $2',
        [chatId, userId]
      );

      for (const row of participantsResult.rows) {
        const participantId = row.user_id;
        const participantSocketId = this.userSockets.get(participantId.toString());
        
        if (participantSocketId) {
          try {
            const unreadCount = await countUnreadMessages(participantId);
            this.sendToUser(participantId, 'unread_count_updated', { unreadCount });
          } catch (error) {
            logger.error(`Impossible de compter les messages non lus pour ${participantId}:`, error);
          }

          // Envoyer une notification push (si configuré)
          this.sendPushNotification(participantId, {
            title: sender.full_name,
            body: type === 'text' ? content : `Nouveau message ${type}`,
            data: { chatId, messageId: message.id },
          });
        }
      }

      logger.socket('message_sent', socket.id, {
        chatId,
        messageId: message.id,
        type: message.type,
      });

      // Confirmer l'envoi à l'expéditeur
      socket.emit('message_sent', {
        success: true,
        message: messageDataToSend,
      });

    } catch (error) {
      logger.error('Erreur lors de l\'envoi du message:', error);
      socket.emit('error', { error: 'Erreur lors de l\'envoi du message' });
    }
  }

  /**
   * Gérer la lecture d'un message
   */
  async handleMarkAsRead(socket, data) {
    try {
      const userId = this.connectedUsers.get(socket.id);
      
      if (!userId) {
        socket.emit('error', { error: 'Non authentifié' });
        return;
      }

      const { messageId } = data || {};
      if (!messageId) {
        socket.emit('error', { error: 'Identifiant de message manquant' });
        return;
      }

      const result = await query(
        `SELECT m.id, m.sender_id, m.chat_id
         FROM public.messages m
         JOIN public.chat_participants cp ON cp.chat_id = m.chat_id
         WHERE m.id = $1 AND cp.user_id = $2`,
        [messageId, userId]
      );
      const message = result.rows[0];

      if (!message) {
        socket.emit('error', { error: 'Message non trouvé ou accès refusé' });
        return;
      }

      if (String(message.sender_id) === String(userId)) {
        socket.emit('error', { error: 'Vous ne pouvez pas marquer votre propre message comme lu' });
        return;
      }

      const profile = await query(
        'SELECT privacy_settings FROM public.profiles WHERE id = $1',
        [userId]
      );
      const privacySettings = profile.rows[0]?.privacy_settings || {};
      const readReceiptsEnabled = privacySettings.read_receipts !== false;
      const { newlyReadMessageIds, unreadCount } = await markMessagesAsRead(
        message.chat_id,
        userId,
        readReceiptsEnabled,
        messageId
      );

      if (readReceiptsEnabled && newlyReadMessageIds.length > 0) {
        this.sendToUser(message.sender_id, 'message_read', {
          messageId,
          readBy: userId,
          readAt: new Date(),
        });
      }

      this.sendToUser(userId, 'unread_count_updated', { unreadCount });
      socket.emit('marked_as_read', {
        success: true,
        messageId,
        unreadCount,
      });

    } catch (error) {
      logger.error('Erreur lors du marquage comme lu:', error);
      socket.emit('error', { error: 'Erreur lors du marquage comme lu' });
    }
  }

  /**
   * Gérer la délivrance d'un message
   */
  async handleMarkAsDelivered(socket, data) {
    try {
      const userId = this.connectedUsers.get(socket.id);
      
      if (!userId) {
        socket.emit('error', { error: 'Non authentifié' });
        return;
      }

      const { messageId } = data;

      const result = await query(
        "UPDATE public.messages SET status = 'delivered' WHERE id = $1 AND status = 'sent' RETURNING sender_id",
        [messageId]
      );
      
      const message = result.rows[0];
      
      if (message) {
        // Notifier l'expéditeur que son message a été délivré
        const senderSocketId = this.userSockets.get(message.sender_id.toString());

        if (senderSocketId && senderSocketId !== socket.id) {
          this.io.to(senderSocketId).emit('message_delivered', {
            messageId,
            deliveredTo: userId,
          });
        }
      }

      socket.emit('marked_as_delivered', {
        success: true,
        messageId,
      });

    } catch (error) {
      logger.error('Erreur lors du marquage comme délivré:', error);
      socket.emit('error', { error: 'Erreur lors du marquage comme délivré' });
    }
  }

  /**
   * Gérer les réactions aux messages
   */
  async handleReaction(socket, data) {
    try {
      const userId = this.connectedUsers.get(socket.id);
      if (!userId) return;

      const { messageId, emoji } = data;

      // On supporte principalement le "like" (❤️) pour le moment dans les messages
      // Mais on stocke les IDs des utilisateurs ayant liké
      const result = await query(
        `UPDATE public.messages
         SET likes = CASE
           WHEN $1 = ANY(COALESCE(likes, '{}')) THEN array_remove(likes, $1)
           ELSE array_append(COALESCE(likes, '{}'), $1)
         END
         WHERE id = $2
         RETURNING likes, chat_id`,
        [userId, messageId]
      );

      if (result.rows.length > 0) {
        const { likes, chat_id } = result.rows[0];
        this.io.to(`chat:${chat_id}`).emit('message_reaction', {
          messageId,
          likes,
          reaction: {
            user: userId,
            emoji: emoji || '❤️',
          }
        });
      }
    } catch (error) {
      logger.error('Error handling reaction:', error);
    }
  }

  /**
   * Gérer l'édition d'un message
   */
  async handleEditMessage(socket, data) {
    try {
      const userId = this.connectedUsers.get(socket.id);
      const { messageId, newContent } = data;

      const result = await query(
        'UPDATE public.messages SET content = $1 WHERE id = $2 AND sender_id = $3 RETURNING chat_id',
        [newContent, messageId, userId]
      );

      if (result.rows.length > 0) {
        const chatId = result.rows[0].chat_id;
        this.io.to(`chat:${chatId}`).emit('message_edited', {
          messageId,
          newContent,
          editedAt: new Date(),
        });
      }
    } catch (error) {
      logger.error('Erreur lors de l\'édition du message:', error);
    }
  }

  /**
   * Gérer la suppression d'un message
   */
  async handleDeleteMessage(socket, data) {
    try {
      const userId = this.connectedUsers.get(socket.id);
      const { messageId } = data;

      const result = await query(
        'DELETE FROM public.messages WHERE id = $1 AND sender_id = $2 RETURNING chat_id',
        [messageId, userId]
      );

      if (result.rows.length > 0) {
        const chatId = result.rows[0].chat_id;
        this.io.to(`chat:${chatId}`).emit('message_deleted', {
          messageId,
          deletedBy: userId,
          deletedAt: new Date(),
        });
      }
    } catch (error) {
      logger.error('Erreur lors de la suppression du message:', error);
    }
  }

  /**
   * Gérer la mise à jour du statut utilisateur
   */
  async handleUpdateStatus(socket, data) {
    try {
      const userId = this.connectedUsers.get(socket.id);
      if (!userId) return;

      const { status } = data;
      await query(
        "UPDATE public.profiles SET status = $1, last_seen = NOW() WHERE id = $2",
        [status, userId]
      );

      this.notifyUserStatusChange(userId, status);
    } catch (error) {
      logger.error('Erreur lors de la mise à jour du statut:', error);
    }
  }

  /**
   * Gérer l'indicateur de frappe
   */
  handleTyping(socket, data) {
    const userId = this.connectedUsers.get(socket.id);
    const chatId = data?.chatId;
    if (!userId || !chatId || !socket.rooms.has(`chat:${chatId}`)) return;
    socket.to(`chat:${chatId}`).emit('user_typing', { chatId, userId });
  }

  /**
   * Gérer l'arrêt de la frappe
   */
  handleStopTyping(socket, data) {
    const userId = this.connectedUsers.get(socket.id);
    const chatId = data?.chatId;
    if (!userId || !chatId || !socket.rooms.has(`chat:${chatId}`)) return;
    socket.to(`chat:${chatId}`).emit('user_stopped_typing', { chatId, userId });
  }

  /**
   * Gérer la déconnexion
   */
  async handleDisconnect(socket) {
    try {
      const userId = this.connectedUsers.get(socket.id);
      const sessionId = this.socketSessions.get(socket.id);
      if (sessionId) {
        const sessionSockets = this.sessionSockets.get(sessionId);
        if (sessionSockets) {
          sessionSockets.delete(socket.id);
          if (sessionSockets.size === 0) this.sessionSockets.delete(sessionId);
        }
        this.socketSessions.delete(socket.id);
        this.broadcast('admin:login_tracking_updated', { userId, sessionId, status: 'offline' });
      }
      
      if (userId) {
        const userIdStr = userId.toString();
        const userSockets = this.userSockets.get(userIdStr);

        if (userSockets) {
          userSockets.delete(socket.id);
          if (userSockets.size === 0) {
            this.userSockets.delete(userIdStr);

            const callCleanup = callSignalingService.handleUserDisconnected(this, userId);
            this.notifyUserStatusChange(userId, 'offline');
            await query(
              "UPDATE public.profiles SET status = 'offline', last_seen = NOW(), status_updated_at = NOW() WHERE id = $1",
              [userId]
            );
            await callCleanup;
            this.broadcast('admin_user_logout', { userId, time: new Date() });
          }
        }

        this.connectedUsers.delete(socket.id);
        logger.socket('disconnect', socket.id, { userId });
      }
    } catch (error) {
      logger.error('Erreur lors de la déconnexion:', error);
    }
  }

  /**
   * Notifier le changement de statut d'un utilisateur
   */
  async notifyUserStatusChange(userId, status) {
    try {
      const result = await query(
        'SELECT privacy_settings FROM public.profiles WHERE id = $1',
        [userId]
      );
      const settings = result.rows[0]?.privacy_settings || {};

      // Si last_seen est sur "nobody", on ne diffuse pas le changement de statut
      // (Optionnel: on pourrait affiner pour "contacts" uniquement)
      if (settings.last_seen === 'nobody') {
        return;
      }

      if ((status === 'offline' && this.isUserOnline(userId)) ||
          (status === 'online' && !this.isUserOnline(userId))) {
        return;
      }

      this.io.emit('user_status_changed', {
        userId,
        status,
        lastSeen: new Date(),
      });
    } catch (error) {
      logger.error('Erreur notifyUserStatusChange:', error);
    }
  }

  /**
   * Envoyer les conversations d'un utilisateur
   */
  async sendUserChats(socket, userId) {
    try {
      const result = await query(
        `SELECT c.* FROM public.chats c
         JOIN public.chat_participants cp ON c.id = cp.chat_id
         WHERE cp.user_id = $1
         ORDER BY c.last_message_at DESC`,
        [userId]
      );
      
      socket.emit('user_chats', {
        success: true,
        chats: result.rows,
      });
    } catch (error) {
      logger.error('Erreur lors de l\'envoi des conversations:', error);
    }
  }

  /**
   * Envoyer une notification push
   */
  async sendPushNotification(userId, notification) {
    // Implémentation basique
    // Dans une application réelle, intégrer avec Firebase Cloud Messaging
    const userSocketId = this.userSockets.get(userId.toString());
    
    if (userSocketId) {
      this.io.to(userSocketId).emit('push_notification', notification);
    }
  }

  /**
   * Obtenir les statistiques de connexion (Utilisateurs uniques)
   */
  getConnectionStats() {
    return {
      connectedUsers: this.userSockets ? this.userSockets.size : 0,
      totalSockets: this.connectedUsers ? this.connectedUsers.size : 0,
      totalConnections: this.io ? this.io.engine.clientsCount : 0,
    };
  }

  isSessionOnline(sessionId) {
    return Boolean(this.sessionSockets.get(String(sessionId))?.size);
  }

  isUserOnline(userId) {
    return Boolean(this.userSockets.get(String(userId))?.size);
  }

  disconnectSession(sessionId) {
    const socketIds = this.sessionSockets.get(String(sessionId));
    if (!socketIds || socketIds.size === 0) return;
    for (const socketId of [...socketIds]) {
      this.io.sockets.sockets.get(socketId)?.disconnect(true);
    }
  }

  disconnectUser(userId) {
    const socketIds = this.userSockets.get(userId.toString());
    if (!socketIds || socketIds.size === 0) return;
    for (const socketId of [...socketIds]) {
      this.io.sockets.sockets.get(socketId)?.disconnect(true);
    }
  }

  /**
   * Envoyer un message à un utilisateur spécifique (alias pour emitToUser)
   */
  sendToUser(userId, event, data) {
    const sent = this.emitToUser(userId, event, data);
    this.persistAdminEvent(event, data);
    return sent;
  }

  /**
   * Émettre un événement à un utilisateur spécifique
   */
  emitToUser(userId, event, data) {
    const socketIds = this.userSockets.get(userId.toString());
    
    if (socketIds && socketIds.size > 0) {
      socketIds.forEach(socketId => {
        this.io.to(socketId).emit(event, data);
      });
      return true;
    }
    
    return false;
  }

  /**
   * Envoyer un message à tous les utilisateurs d'une conversation
   */
  sendToChat(chatId, event, data) {
    this.io.to(`chat:${chatId}`).emit(event, data);
  }

  sendToSchoolGroup(groupId, event, data) {
    if (!this.io) return false;
    this.io.to(`school:group:${groupId}`).emit(event, data);
    return true;
  }

  broadcastSchool(schoolId, event, data) {
    if (!this.io) return false;
    this.io.to(`school:${schoolId}`).emit(event, data);
    return true;
  }

  /**
   * Diffuser un message à tous les utilisateurs connectés
   */
  broadcast(event, data) {
    this.io.emit(event, data);
    this.persistAdminEvent(event, data);
  }

  broadcastLegal(event, data) {
    this.legalNamespace?.emit(event, data);
  }

  persistAdminEvent(event, data) {
    if (!ADMIN_NOTIFICATION_EVENTS.has(event)) return;
    const description = describeAdminEvent(event, data);
    if (!description) return;

    const [title, body] = description;
    this.persistAdminNotification(event, title, body).catch(error => {
      logger.error(`Unable to persist Admin notification (${event}):`, error);
    });
  }

  async persistAdminNotification(sourceType, title, body, sourceId = null, metadata = {}) {
    const inserted = await query(
      `WITH inserted AS (
         INSERT INTO public.admin_notifications (admin_id, source_type, source_id, title, body, metadata)
         SELECT id, $1, COALESCE($2::uuid, gen_random_uuid()), $3, $4, $5::jsonb
         FROM public.profiles
         WHERE is_global_admin = TRUE
         RETURNING id, admin_id, source_id
       )
       SELECT i.id, i.admin_id, i.source_id, p.push_token,
         (SELECT COUNT(*) FROM public.admin_notifications n
          WHERE n.admin_id = i.admin_id AND n.source_type <> 'message' AND n.read_at IS NULL)::int AS unread_count
       FROM inserted i
       JOIN public.profiles p ON p.id = i.admin_id`,
      [sourceType, sourceId, title, body, JSON.stringify({ event: sourceType, ...metadata })]
    );

    for (const notification of inserted.rows) {
      const data = {
        adminNotificationId: notification.id,
        type: 'admin_event',
        sourceType,
        sourceId: notification.source_id,
      };
      this.sendToUser(notification.admin_id, 'admin_notification', {
        id: notification.id,
        title,
        body,
        data,
        createdAt: new Date(),
        unreadCount: notification.unread_count,
      });

      if (notification.push_token) {
        let badgeCount;
        try {
          badgeCount = await countUnreadMessages(notification.admin_id);
        } catch (error) {
          logger.error(`Impossible de compter les messages non lus pour ${notification.admin_id}:`, error);
        }
        await notificationService.sendNotification(notification.push_token, {
          title,
          body,
          data,
          ...(badgeCount === undefined ? {} : { badge: badgeCount }),
        });
      }
    }
  }
}

// Singleton pattern
const socketService = new SocketService();

module.exports = socketService;