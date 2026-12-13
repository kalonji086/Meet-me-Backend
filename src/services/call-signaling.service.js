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
        `SELECT caller_id FROM public.calls
         WHERE id = $1 AND callee_id = $2 AND status = 'offered'`,
        [callId, userId]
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
        `UPDATE public.calls
         SET status = 'connected', started_at = NOW(), ended_at = NULL
         WHERE id = $1 AND callee_id = $2 AND status = 'offered'
         RETURNING id, caller_id, callee_id, call_type, channel_name, status, started_at`,
        [callId, userId]
      );
      const call = result.rows[0];
      if (!call) {
        socket.emit('call:error', { callId, error: 'Cet appel ne peut plus être accepté.' });
        return;
      }

      this.clearTimeout(call.id);
      const payload = { callId: call.id, by: userId, startedAt: call.started_at };
      socketService.emitToUser(call.caller_id, 'call:accepted', payload);
      socketService.emitToUser(call.callee_id, 'call:accepted', payload);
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
        `UPDATE public.calls
         SET status = 'rejected', ended_at = NOW()
         WHERE id = $1 AND callee_id = $2 AND status = 'offered'
         RETURNING id, caller_id, callee_id, call_type, channel_name, status, ended_at`,
        [callId, userId]
      );
      const call = result.rows[0];
      if (!call) {
        socket.emit('call:error', { callId, error: 'Cet appel ne peut plus être refusé.' });
        return;
      }

      this.clearTimeout(call.id);
      const payload = { callId: call.id, by: userId };
      socketService.emitToUser(call.caller_id, 'call:rejected', payload);
      socketService.emitToUser(call.callee_id, 'call:rejected', payload);
      this.emitHistory(socketService, call);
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
      const result = await query(
        `UPDATE public.calls
         SET status = 'hung_up',
             ended_at = NOW(),
             duration_seconds = CASE
               WHEN status = 'connected'
                 THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - COALESCE(started_at, NOW()))))::INTEGER)
               ELSE 0
             END
         WHERE id = $1
           AND (caller_id = $2 OR callee_id = $2)
           AND status = ANY($3::text[])
         RETURNING id, caller_id, callee_id, call_type, channel_name, status, duration_seconds, ended_at`,
        [callId, userId, ['offered', 'connected']]
      );
      const call = result.rows[0];
      if (!call) return;

      this.clearTimeout(call.id);
      const payload = { callId: call.id, by: userId };
      socketService.emitToUser(call.caller_id, 'call:hangup', payload);
      socketService.emitToUser(call.callee_id, 'call:hangup', payload);
      this.emitHistory(socketService, call);
    } catch (error) {
      logger.error('Erreur de fin d’appel:', error);
      socket.emit('call:error', { callId, error: 'Impossible de terminer l’appel.' });
    }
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
       RETURNING id, caller_id, callee_id, call_type, channel_name, status, ended_at`,
      [callId]
    );
    const call = result.rows[0];
    this.clearTimeout(callId);
    if (!call) return;

    const payload = { callId: call.id };
    socketService.emitToUser(call.caller_id, event, payload);
    socketService.emitToUser(call.callee_id, event, payload);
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
