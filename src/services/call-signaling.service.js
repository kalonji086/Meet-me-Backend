const { query } = require('../config/db');
const logger = require('../utils/logger');
const notificationService = require('./notification.service');

const OFFER_DELIVERY_TIMEOUT_MS = 5000;
const OFFER_RETRY_INTERVAL_MS = 250;

class CallSignalingService {
  constructor() {
    this.timeouts = new Map();
  }

  async handleOffer(socketService, socket, data = {}) {
    const callerId = socketService.connectedUsers.get(socket.id);
    const callId = String(data.callId || '');
    if (!callerId || !callId) {
      socket.emit('call:error', { callId, error: 'Données d’appel invalides.' });
      return;
    }

    try {
      const result = await query(
        `SELECT c.id, c.caller_id, c.callee_id, c.call_type, c.channel_name, c.status,
                caller.full_name AS caller_name, caller.avatar_url AS caller_avatar,
                callee.push_token AS callee_push_token
         FROM public.calls c
         JOIN public.profiles caller ON caller.id = c.caller_id
         LEFT JOIN public.profiles callee ON callee.id = c.callee_id
         WHERE c.id = $1 AND c.caller_id = $2 AND c.status = 'offered'`,
        [callId, callerId]
      );
      const call = result.rows[0];
      if (!call) {
        socket.emit('call:error', { callId, error: 'Appel introuvable ou expiré.' });
        return;
      }

      const ringPayload = {
        callId: call.id,
        channelName: call.channel_name,
        callType: call.call_type,
        fromUserId: call.caller_id,
        fromUserName: call.caller_name || 'Utilisateur',
        fromUserAvatar: call.caller_avatar,
      };
      const pushPromise = call.callee_push_token
        ? notificationService.sendNotification(call.callee_push_token, {
          title: ringPayload.fromUserName,
          body: call.call_type === 'video' ? 'Appel vidéo entrant' : 'Appel audio entrant',
          data: { type: 'incoming_call', ...ringPayload },
          channelId: 'calls',
          ttl: 30,
        }).catch((error) => {
          logger.error(`Impossible d’envoyer la notification d’appel ${call.id}:`, error);
        })
        : Promise.resolve();

      if (!await this.deliverOffer(socketService, call.callee_id, ringPayload)) {
        if (!call.callee_push_token) {
          await this.markMissed(socketService, call.id, 'call:callee_unavailable');
          return;
        }
      }

      socket.emit('call:calling', { callId: call.id });
      this.startTimeout(socketService, call.id);
      await pushPromise;
    } catch (error) {
      logger.error('Erreur de signalisation d’appel:', error);
      socket.emit('call:error', { callId, error: 'Impossible de lancer l’appel.' });
    }
  }

  async deliverOffer(socketService, calleeId, ringPayload) {
    if (!socketService.isUserOnline(calleeId)) return false;

    const deadline = Date.now() + OFFER_DELIVERY_TIMEOUT_MS;
    while (Date.now() <= deadline) {
      if (socketService.isUserOnline(calleeId) &&
          socketService.emitToUser(calleeId, 'call:ring', ringPayload)) {
        return true;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(OFFER_RETRY_INTERVAL_MS, remaining)));
    }
    return false;
  }

  async handleRinging(socketService, socket, data = {}) {
    const userId = socketService.connectedUsers.get(socket.id);
    const callId = String(data.callId || '');
    if (!userId || !callId) return;

    try {
      const result = await query(
        `SELECT c.caller_id
         FROM public.calls c
         JOIN public.call_participants cp ON cp.call_id = c.id
         WHERE c.id = $1 AND cp.user_id = $2 AND cp.status = 'invited'
           AND c.status = ANY($3::text[])
           AND cp.invited_at > NOW() - INTERVAL '30 seconds'`,
        [callId, userId, ['offered', 'connected']]
      );
      const call = result.rows[0];
      if (call) socketService.emitToUser(call.caller_id, 'call:ringing', { callId });
    } catch (error) {
      logger.error('Erreur de notification de sonnerie:', error);
    }
  }

  async handleAccept(socketService, socket, data = {}) {
    const userId = socketService.connectedUsers.get(socket.id);
    const callId = String(data.callId || '');
    if (!userId || !callId) {
      socket.emit('call:error', { callId, error: 'Données d’appel invalides.' });
      return;
    }

    try {
      const result = await query(
        `WITH accepted AS (
           UPDATE public.call_participants cp
           SET status = 'joined', joined_at = NOW(), left_at = NULL
           FROM public.calls c
           WHERE cp.call_id = c.id
             AND c.id = $1
             AND c.status = ANY($3::text[])
             AND cp.user_id = $2
             AND cp.status = 'invited'
             AND cp.invited_at > NOW() - INTERVAL '30 seconds'
           RETURNING cp.call_id, cp.user_id
         )
         UPDATE public.calls c
         SET status = 'connected',
             started_at = COALESCE(c.started_at, NOW()),
             ended_at = NULL
         FROM accepted a
         WHERE c.id = a.call_id
         RETURNING c.id, c.caller_id, c.callee_id, c.call_type, c.channel_name, c.status, c.started_at`,
        [callId, userId, ['offered', 'connected']]
      );
      const call = result.rows[0];
      if (!call) {
        socket.emit('call:error', { callId, error: 'Cet appel ne peut plus être accepté.' });
        return;
      }

      this.clearTimeout(call.id);
      const payload = { callId: call.id, by: userId, startedAt: call.started_at };
      const participants = await this.broadcastParticipants(socketService, call.id);
      participants
        .filter((participant) => participant.status === 'joined')
        .forEach((participant) => socketService.sendToUser(participant.userId, 'call:accepted', payload));
      this.emitHistory(socketService, call);
    } catch (error) {
      logger.error('Erreur d’acceptation d’appel:', error);
      socket.emit('call:error', { callId, error: 'Impossible d’accepter l’appel.' });
    }
  }

  async handleReject(socketService, socket, data = {}) {
    const userId = socketService.connectedUsers.get(socket.id);
    const callId = String(data.callId || '');
    if (!userId || !callId) {
      socket.emit('call:error', { callId, error: 'Données d’appel invalides.' });
      return;
    }

    try {
      const result = await query(
        `WITH declined AS (
           UPDATE public.call_participants cp
           SET status = 'declined', left_at = NOW()
           FROM public.calls c
           WHERE cp.call_id = c.id
             AND c.id = $1
             AND c.status = ANY($3::text[])
             AND cp.user_id = $2
             AND cp.status = 'invited'
             AND cp.invited_at > NOW() - INTERVAL '30 seconds'
           RETURNING cp.call_id, cp.user_id
         )
         UPDATE public.calls c
         SET status = CASE
               WHEN c.status = 'offered' AND c.callee_id = $2 THEN 'rejected'
               ELSE c.status
             END,
             ended_at = CASE
               WHEN c.status = 'offered' AND c.callee_id = $2 THEN NOW()
               ELSE c.ended_at
             END
         FROM declined d
         WHERE c.id = d.call_id
         RETURNING c.id, c.caller_id, c.callee_id, c.call_type, c.channel_name, c.status, c.ended_at`,
        [callId, userId, ['offered', 'connected']]
      );
      const call = result.rows[0];
      if (!call) {
        socket.emit('call:error', { callId, error: 'Cet appel ne peut plus être refusé.' });
        return;
      }

      this.clearTimeout(call.id);
      if (call.status === 'rejected') {
        await query(
          `UPDATE public.call_participants
           SET status = 'left', left_at = NOW()
           WHERE call_id = $1 AND status IN ('invited', 'joined')`,
          [call.id]
        );
        const payload = { callId: call.id, by: userId };
        socketService.sendToUser(call.caller_id, 'call:rejected', payload);
        socketService.sendToUser(call.callee_id, 'call:rejected', payload);
        this.emitHistory(socketService, call);
      } else {
        await this.broadcastParticipants(socketService, call.id);
      }
    } catch (error) {
      logger.error('Erreur de refus d’appel:', error);
      socket.emit('call:error', { callId, error: 'Impossible de refuser l’appel.' });
    }
  }

  async handleHangup(socketService, socket, data = {}) {
    const userId = socketService.connectedUsers.get(socket.id);
    const callId = String(data.callId || '');
    if (!userId || !callId) return;

    try {
      const callResult = await query(
        `SELECT c.id, c.caller_id, c.callee_id, c.call_type, c.channel_name,
                c.status, c.started_at
         FROM public.calls c
         JOIN public.call_participants cp ON cp.call_id = c.id
         WHERE c.id = $1 AND cp.user_id = $2
           AND cp.status IN ('invited', 'joined')
           AND c.status = ANY($3::text[])`,
        [callId, userId, ['offered', 'connected']]
      );
      const call = callResult.rows[0];
      if (!call) return;

      if (String(call.caller_id) !== String(userId)) {
        await query(
          `UPDATE public.call_participants
           SET status = 'left', left_at = NOW(), screen_sharing = FALSE
           WHERE call_id = $1 AND user_id = $2 AND status IN ('invited', 'joined')`,
          [callId, userId]
        );
        const remainingResult = await query(
          `SELECT user_id AS "userId"
           FROM public.call_participants
           WHERE call_id = $1 AND status = 'joined'`,
          [callId]
        );
        if (remainingResult.rows.length > 1) {
          await this.broadcastParticipants(socketService, callId);
          return;
        }

        const endedResult = await query(
          `UPDATE public.calls
           SET status = 'hung_up', ended_at = NOW(),
               duration_seconds = CASE
                 WHEN status = 'connected'
                   THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - COALESCE(started_at, NOW()))))::INTEGER)
                 ELSE 0
               END
           WHERE id = $1 AND status = ANY($2::text[])
           RETURNING id, caller_id, callee_id, call_type, channel_name, status, duration_seconds, ended_at`,
          [callId, ['offered', 'connected']]
        );
        const endedCall = endedResult.rows[0];
        if (!endedCall) {
          await this.broadcastParticipants(socketService, callId);
          return;
        }
        await query(
          `UPDATE public.call_participants
           SET status = 'left', left_at = COALESCE(left_at, NOW()), screen_sharing = FALSE
           WHERE call_id = $1 AND status IN ('invited', 'joined')`,
          [callId]
        );
        const participantResult = await query(
          'SELECT user_id AS "userId" FROM public.call_participants WHERE call_id = $1',
          [callId]
        );
        const payload = { callId, by: userId };
        participantResult.rows.forEach((participant) => {
          socketService.sendToUser(participant.userId, 'call:hangup', payload);
        });
        this.emitHistory(socketService, endedCall);
        return;
      }

      const participantResult = await query(
        `SELECT user_id AS "userId"
         FROM public.call_participants
         WHERE call_id = $1 AND status IN ('invited', 'joined')`,
        [callId]
      );
      const result = await query(
        `UPDATE public.calls
         SET status = 'hung_up',
             ended_at = NOW(),
             duration_seconds = CASE
               WHEN status = 'connected'
                 THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - COALESCE(started_at, NOW()))))::INTEGER)
               ELSE 0
             END
         WHERE id = $1 AND status = ANY($2::text[])
         RETURNING id, caller_id, callee_id, call_type, channel_name, status, duration_seconds, ended_at`,
        [callId, ['offered', 'connected']]
      );
      const endedCall = result.rows[0];
      if (!endedCall) return;
      await query(
        `UPDATE public.call_participants
         SET status = 'left', left_at = COALESCE(left_at, NOW()), screen_sharing = FALSE
         WHERE call_id = $1 AND status IN ('invited', 'joined')`,
        [callId]
      );
      this.clearTimeout(call.id);
      const payload = { callId: call.id, by: userId };
      participantResult.rows.forEach((participant) => {
        socketService.sendToUser(participant.userId, 'call:hangup', payload);
      });
      this.emitHistory(socketService, endedCall);
    } catch (error) {
      logger.error('Erreur de fin d’appel:', error);
      socket.emit('call:error', { callId, error: 'Impossible de terminer l’appel.' });
    }
  }

  async handleUserDisconnected(socketService, userId) {
    try {
      const activeCalls = await query(
        `SELECT c.id, c.caller_id, c.callee_id
         FROM public.calls c
         JOIN public.call_participants cp ON cp.call_id = c.id
         WHERE cp.user_id = $1
           AND cp.status = 'joined'
           AND c.status = 'connected'`,
        [userId]
      );

      for (const call of activeCalls.rows) {
        await query(
          `UPDATE public.call_participants
           SET status = 'left', left_at = NOW(), screen_sharing = FALSE
           WHERE call_id = $1 AND user_id = $2 AND status = 'joined'`,
          [call.id, userId]
        );
        const remainingResult = await query(
          `SELECT user_id AS "userId"
           FROM public.call_participants
           WHERE call_id = $1 AND status = 'joined'`,
          [call.id]
        );
        if (remainingResult.rows.length > 1) {
          await this.broadcastParticipants(socketService, call.id);
          continue;
        }

        const endedResult = await query(
          `UPDATE public.calls
           SET status = 'hung_up',
               ended_at = NOW(),
               duration_seconds = GREATEST(
                 0,
                 FLOOR(EXTRACT(EPOCH FROM (NOW() - COALESCE(started_at, NOW()))))::INTEGER
               )
           WHERE id = $1 AND status = 'connected'
           RETURNING id, caller_id, callee_id, call_type, channel_name, status,
                     duration_seconds, ended_at, created_at`,
          [call.id]
        );
        const endedCall = endedResult.rows[0];
        if (!endedCall) continue;

        await query(
          `UPDATE public.call_participants
           SET status = 'left', left_at = COALESCE(left_at, NOW()), screen_sharing = FALSE
           WHERE call_id = $1 AND status IN ('invited', 'joined')`,
          [call.id]
        );
        const participants = await query(
          'SELECT user_id AS "userId" FROM public.call_participants WHERE call_id = $1',
          [call.id]
        );
        participants.rows.forEach((participant) => {
          socketService.sendToUser(participant.userId, 'call:hangup', { callId: call.id, by: userId });
        });
        this.emitHistory(socketService, endedCall);
      }
    } catch (error) {
      logger.error('Erreur de nettoyage d’appel après déconnexion:', error);
    }
  }

  async handleMediaState(socketService, socket, data = {}) {
    const userId = socketService.connectedUsers.get(socket.id);
    const callId = String(data.callId || '');
    if (!userId || !callId) return;
    const hasAgoraUid = Number.isSafeInteger(data.agoraUid) && data.agoraUid > 0;
    if (typeof data.cameraEnabled !== 'boolean' &&
        typeof data.screenSharing !== 'boolean' &&
        !hasAgoraUid) return;

    try {
      const result = await query(
        `UPDATE public.call_participants cp
         SET camera_enabled = COALESCE($3::boolean, cp.camera_enabled),
             screen_sharing = COALESCE($4::boolean, cp.screen_sharing),
             agora_uid = COALESCE($5::bigint, cp.agora_uid)
         FROM public.calls c
         WHERE cp.call_id = c.id
           AND cp.call_id = $1 AND cp.user_id = $2
           AND cp.status = 'joined' AND c.status = ANY($6::text[])
         RETURNING cp.call_id`,
        [
          callId,
          userId,
          data.cameraEnabled ?? null,
          data.screenSharing ?? null,
          hasAgoraUid ? data.agoraUid : null,
          ['offered', 'connected'],
        ]
      );
      if (result.rows.length > 0) await this.broadcastParticipants(socketService, callId);
    } catch (error) {
      logger.error('Erreur de mise à jour des médias d’appel:', error);
      socket.emit('call:error', { callId, error: 'Impossible de mettre à jour les médias de l’appel.' });
    }
  }

  async broadcastParticipants(socketService, callId) {
    const result = await query(
      `SELECT cp.user_id AS "userId", cp.agora_uid AS uid, p.full_name AS name,
              p.avatar_url AS avatar, cp.status,
              cp.camera_enabled AS "cameraEnabled",
              cp.screen_sharing AS "screenSharing"
       FROM public.call_participants cp
       JOIN public.profiles p ON p.id = cp.user_id
       WHERE cp.call_id = $1 AND cp.status IN ('invited', 'joined')
         AND (cp.status = 'joined' OR cp.invited_at > NOW() - INTERVAL '30 seconds')
       ORDER BY cp.agora_uid`,
      [callId]
    );
    const payload = { callId, participants: result.rows };
    result.rows
      .filter((participant) => participant.status === 'joined')
      .forEach((participant) => socketService.sendToUser(participant.userId, 'call:participants_updated', payload));
    return result.rows;
  }

  startTimeout(socketService, callId) {
    this.clearTimeout(callId);
    const timer = setTimeout(() => {
      this.markMissed(socketService, callId, 'call:timeout').catch((error) => {
        logger.error('Erreur d’expiration d’appel:', error);
      });
    }, 30000);
    if (typeof timer.unref === 'function') timer.unref();
    this.timeouts.set(String(callId), timer);
  }

  async markMissed(socketService, callId, event) {
    const result = await query(
      `UPDATE public.calls
       SET status = 'missed', ended_at = NOW()
       WHERE id = $1 AND status = 'offered'
       RETURNING id, caller_id, callee_id, call_type, channel_name, status, ended_at, created_at`,
      [callId]
    );
    const call = result.rows[0];
    this.clearTimeout(callId);
    if (!call) return;

    await query(
      `UPDATE public.call_participants
       SET status = CASE WHEN user_id = $2 THEN 'missed' ELSE 'left' END,
           left_at = NOW()
       WHERE call_id = $1 AND status IN ('invited', 'joined')`,
      [callId, call.callee_id]
    );
    const payload = { callId: call.id };
    const participantResult = await query(
      'SELECT user_id AS "userId" FROM public.call_participants WHERE call_id = $1',
      [callId]
    );
    participantResult.rows.forEach((participant) => {
      socketService.sendToUser(participant.userId, event, payload);
    });
    this.emitHistory(socketService, call);
  }

  emitHistory(socketService, call) {
    const payload = call;
    if (call.caller_id) socketService.emitToUser(call.caller_id, 'call:history_update', payload);
    if (call.callee_id) socketService.emitToUser(call.callee_id, 'call:history_update', payload);
  }

  clearTimeout(callId) {
    const timer = this.timeouts.get(String(callId));
    if (timer) clearTimeout(timer);
    this.timeouts.delete(String(callId));
  }
}

module.exports = new CallSignalingService();
