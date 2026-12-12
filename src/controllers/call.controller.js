const crypto = require('crypto');
const { RtcRole, RtcTokenBuilder } = require('agora-token');
const config = require('../../config/config');
const { query } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIVE_CALL_STATUSES = ['offered', 'connected'];

const createRtcToken = (channelName) => {
  const { appId, appCertificate } = config.agora || {};
  if (!appId || !appCertificate) {
    return null;
  }

  const privilegeExpiredTs = Math.floor(Date.now() / 1000) + 60 * 60;
  const token = RtcTokenBuilder.buildTokenWithUid(
    appId,
    appCertificate,
    channelName,
    0,
    RtcRole.PUBLISHER,
    privilegeExpiredTs,
    privilegeExpiredTs
  );

  return { appId, token };
};

const createCall = asyncHandler(async (req, res) => {
  const callerId = req.userId;
  const { calleeId, callType = 'audio' } = req.body || {};

  if (!UUID_PATTERN.test(String(calleeId || '')) || String(calleeId) === String(callerId)) {
    return res.status(400).json({ success: false, error: 'Destinataire invalide.' });
  }
  if (!['audio', 'video'].includes(callType)) {
    return res.status(400).json({ success: false, error: 'Type d’appel invalide.' });
  }
  if (!config.agora?.appId || !config.agora?.appCertificate) {
    return res.status(503).json({ success: false, error: 'Le service d’appel est temporairement indisponible.' });
  }

  const permissionResult = await query(
    `SELECT
       EXISTS (
         SELECT 1
         FROM public.chats c
         JOIN public.chat_participants caller ON caller.chat_id = c.id AND caller.user_id = $1
         JOIN public.chat_participants callee ON callee.chat_id = c.id AND callee.user_id = $2
         WHERE c.type = 'private' AND COALESCE(c.is_banned, FALSE) = FALSE
       ) AS has_private_chat,
       EXISTS (
         SELECT 1 FROM public.blocked_users
         WHERE (blocker_id = $1 AND blocked_id = $2)
            OR (blocker_id = $2 AND blocked_id = $1)
       ) AS is_blocked`,
    [callerId, calleeId]
  );
  const permission = permissionResult.rows[0] || {};
  if (!permission.has_private_chat || permission.is_blocked) {
    return res.status(403).json({ success: false, error: 'Vous ne pouvez pas appeler cet utilisateur.' });
  }

  const calleeResult = await query(
    `SELECT id, full_name, avatar_url
     FROM public.profiles
     WHERE id = $1 AND COALESCE(is_locked, FALSE) = FALSE`,
    [calleeId]
  );
  const callee = calleeResult.rows[0];
  if (!callee) {
    return res.status(404).json({ success: false, error: 'Utilisateur introuvable ou indisponible.' });
  }

  await query(
    `UPDATE public.calls
     SET status = 'missed', ended_at = NOW()
     WHERE status = 'offered' AND created_at < NOW() - INTERVAL '1 minute'`
  );
  await query(
    `UPDATE public.calls
     SET status = 'hung_up', ended_at = NOW()
     WHERE status = 'connected'
       AND ended_at IS NULL
       AND created_at < NOW() - INTERVAL '8 hours'`
  );

  const busyResult = await query(
    `SELECT id
     FROM public.calls
     WHERE status = ANY($1::text[])
       AND (caller_id = ANY($2::uuid[]) OR callee_id = ANY($2::uuid[]))
     LIMIT 1`,
    [ACTIVE_CALL_STATUSES, [callerId, calleeId]]
  );
  if (busyResult.rows.length > 0) {
    return res.status(409).json({ success: false, error: 'Un des utilisateurs est déjà en appel.' });
  }

  const channelName = `call_${crypto.randomUUID().replace(/-/g, '')}`;
  const callResult = await query(
    `INSERT INTO public.calls (caller_id, callee_id, status, call_type, channel_name)
     VALUES ($1, $2, 'offered', $3, $4)
     RETURNING id, created_at`,
    [callerId, calleeId, callType, channelName]
  );
  const rtc = createRtcToken(channelName);

  res.status(201).json({
    success: true,
    data: {
      callId: callResult.rows[0].id,
      channelName,
      callType,
      appId: rtc.appId,
      token: rtc.token,
      peerId: callee.id,
      peerName: callee.full_name || 'Utilisateur',
      peerAvatar: callee.avatar_url,
      createdAt: callResult.rows[0].created_at,
    },
  });
});

const getCallToken = asyncHandler(async (req, res) => {
  const { callId } = req.params;
  if (!UUID_PATTERN.test(String(callId || ''))) {
    return res.status(400).json({ success: false, error: 'Identifiant d’appel invalide.' });
  }
  if (!config.agora?.appId || !config.agora?.appCertificate) {
    return res.status(503).json({ success: false, error: 'Le service d’appel est temporairement indisponible.' });
  }

  const result = await query(
    `SELECT channel_name
     FROM public.calls
     WHERE id = $1
       AND (caller_id = $2 OR callee_id = $2)
       AND status = ANY($3::text[])`,
    [callId, req.userId, ACTIVE_CALL_STATUSES]
  );
  const call = result.rows[0];
  if (!call) {
    return res.status(404).json({ success: false, error: 'Appel introuvable ou terminé.' });
  }

  const rtc = createRtcToken(call.channel_name);
  res.json({
    success: true,
    data: { appId: rtc.appId, token: rtc.token, channelName: call.channel_name },
  });
});

const getCallHistory = asyncHandler(async (req, res) => {
  const result = await query(
    `SELECT c.*,
            caller.full_name AS caller_name, caller.avatar_url AS caller_avatar,
            callee.full_name AS callee_name, callee.avatar_url AS callee_avatar
     FROM public.calls c
     LEFT JOIN public.profiles caller ON caller.id = c.caller_id
     LEFT JOIN public.profiles callee ON callee.id = c.callee_id
     WHERE c.caller_id = $1 OR c.callee_id = $1
     ORDER BY c.created_at DESC
     LIMIT 100`,
    [req.userId]
  );
  res.json({ success: true, data: result.rows });
});

module.exports = {
  createCall,
  getCallToken,
  getCallHistory,
};
