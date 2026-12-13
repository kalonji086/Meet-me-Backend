const crypto = require('crypto');
const { RtcRole, RtcTokenBuilder } = require('agora-token');
const config = require('../../config/config');
const { query } = require('../config/db');
const { asyncHandler } = require('../middleware/error.middleware');
const notificationService = require('../services/notification.service');
const socketService = require('../services/socket.service');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIVE_CALL_STATUSES = ['offered', 'connected'];

const createRtcToken = (channelName, uid) => {
  const { appId, appCertificate } = config.agora || {};
  if (!appId || !appCertificate) {
    return null;
  }

  const privilegeExpiredTs = Math.floor(Date.now() / 1000) + 60 * 60;
  const token = RtcTokenBuilder.buildTokenWithUid(
    appId,
    appCertificate,
    channelName,
    uid,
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
       AND (
         caller_id = ANY($2::uuid[])
         OR callee_id = ANY($2::uuid[])
         OR EXISTS (
           SELECT 1
           FROM public.call_participants cp
           WHERE cp.call_id = calls.id
             AND cp.user_id = ANY($2::uuid[])
             AND cp.status IN ('invited', 'joined')
             AND (cp.status = 'joined' OR cp.invited_at > NOW() - INTERVAL '30 seconds')
         )
       )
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
  const callId = callResult.rows[0].id;
  await query(
    `INSERT INTO public.call_participants
      (call_id, user_id, status, invited_by, invited_at, camera_enabled)
     VALUES
      ($1, $2, 'joined', $2, NOW(), $4),
      ($1, $3, 'invited', $2, NOW(), $4)`,
    [callId, callerId, calleeId, callType === 'video']
  );
  const rtc = createRtcToken(channelName, 0);

  res.status(201).json({
    success: true,
    data: {
      callId,
      channelName,
      callType,
      appId: rtc.appId,
      token: rtc.token,
      agoraUid: 0,
      peerId: callee.id,
      peerName: callee.full_name || 'Utilisateur',
      peerAvatar: callee.avatar_url,
      participants: [{
        userId: callee.id,
        uid: null,
        name: callee.full_name || 'Utilisateur',
        avatar: callee.avatar_url,
        status: 'invited',
        cameraEnabled: callType === 'video',
        screenSharing: false,
      }],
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
    `SELECT c.channel_name, cp.agora_uid
     FROM public.calls c
     JOIN public.call_participants cp ON cp.call_id = c.id
     WHERE c.id = $1
       AND cp.user_id = $2
       AND cp.status IN ('invited', 'joined')
       AND c.status = ANY($3::text[])
       AND (cp.status = 'joined' OR cp.invited_at > NOW() - INTERVAL '30 seconds')`,
    [callId, req.userId, ACTIVE_CALL_STATUSES]
  );
  const call = result.rows[0];
  if (!call) {
    return res.status(404).json({ success: false, error: 'Appel introuvable ou terminé.' });
  }

  const rtc = createRtcToken(call.channel_name, 0);
  const participantsResult = await query(
    `SELECT cp.user_id AS "userId", cp.agora_uid AS uid, p.full_name AS name,
            p.avatar_url AS avatar, cp.status,
            cp.camera_enabled AS "cameraEnabled",
            cp.screen_sharing AS "screenSharing"
     FROM public.call_participants cp
     JOIN public.profiles p ON p.id = cp.user_id
     WHERE cp.call_id = $1 AND cp.status IN ('invited', 'joined')
       AND (cp.status = 'joined' OR cp.invited_at > NOW() - INTERVAL '30 seconds')
     ORDER BY cp.invited_at, cp.user_id`,
    [callId]
  );
  res.json({
    success: true,
    data: {
      appId: rtc.appId,
      token: rtc.token,
      channelName: call.channel_name,
      agoraUid: call.agora_uid || 0,
      participants: participantsResult.rows,
    },
  });
});

const inviteParticipant = asyncHandler(async (req, res) => {
  const { callId } = req.params;
  const callerId = req.userId;
  const { participantId } = req.body || {};
  if (!UUID_PATTERN.test(String(callId || '')) ||
      !UUID_PATTERN.test(String(participantId || '')) ||
      String(participantId) === String(callerId)) {
    return res.status(400).json({ success: false, error: 'Participant invalide.' });
  }

  const callResult = await query(
    `SELECT c.id, c.call_type, c.channel_name, cp.status AS inviter_status
     FROM public.calls c
     JOIN public.call_participants cp ON cp.call_id = c.id AND cp.user_id = $2
     WHERE c.id = $1 AND c.status = 'connected' AND cp.status = 'joined'`,
    [callId, callerId]
  );
  const call = callResult.rows[0];
  if (!call) {
    return res.status(404).json({ success: false, error: 'Appel actif introuvable.' });
  }

  const permissionResult = await query(
    `SELECT
       EXISTS (
         SELECT 1
         FROM public.chats c
         JOIN public.chat_participants inviter ON inviter.chat_id = c.id AND inviter.user_id = $1
         JOIN public.chat_participants invitee ON invitee.chat_id = c.id AND invitee.user_id = $2
         WHERE c.type = 'private' AND COALESCE(c.is_banned, FALSE) = FALSE
       ) AS has_private_chat,
       EXISTS (
         SELECT 1 FROM public.blocked_users
         WHERE (blocker_id = $1 AND blocked_id = $2)
            OR (blocker_id = $2 AND blocked_id = $1)
       ) AS is_blocked`,
    [callerId, participantId]
  );
  const permission = permissionResult.rows[0] || {};
  if (!permission.has_private_chat || permission.is_blocked) {
    return res.status(403).json({ success: false, error: 'Vous ne pouvez pas inviter cet utilisateur.' });
  }

  const inviteeResult = await query(
    `SELECT id, full_name, avatar_url, push_token
     FROM public.profiles
     WHERE id = $1 AND COALESCE(is_locked, FALSE) = FALSE`,
    [participantId]
  );
  const invitee = inviteeResult.rows[0];
  if (!invitee) {
    return res.status(404).json({ success: false, error: 'Utilisateur introuvable ou indisponible.' });
  }

  const isOnline = socketService.isUserOnline(participantId);
  if (!invitee.push_token && !isOnline) {
    return res.status(409).json({ success: false, error: 'Cet utilisateur est hors ligne et ne peut pas recevoir l’appel.' });
  }

  const busyResult = await query(
    `SELECT 1
     FROM public.calls c
     JOIN public.call_participants cp ON cp.call_id = c.id
     WHERE cp.user_id = $1
       AND cp.status IN ('invited', 'joined')
       AND c.status = ANY($2::text[])
       AND (cp.status = 'joined' OR cp.invited_at > NOW() - INTERVAL '30 seconds')
     LIMIT 1`,
    [participantId, ACTIVE_CALL_STATUSES]
  );
  if (busyResult.rows.length > 0) {
    return res.status(409).json({ success: false, error: 'Cet utilisateur est déjà en appel.' });
  }

  const insertResult = await query(
    `WITH locked_call AS (
       SELECT id FROM public.calls WHERE id = $1 AND status = 'connected' FOR UPDATE
     ), call_capacity AS (
       SELECT COUNT(*)::INTEGER AS participant_count
       FROM public.call_participants
       WHERE call_id = $1
     )
     INSERT INTO public.call_participants
       (call_id, user_id, status, invited_by, invited_at, camera_enabled)
     SELECT locked_call.id, $2, 'invited', $3, NOW(),
            $4 = 'video'
     FROM locked_call CROSS JOIN call_capacity
     WHERE call_capacity.participant_count < 5
       AND NOT EXISTS (
         SELECT 1 FROM public.call_participants
         WHERE call_id = $1 AND user_id = $2
       )
     RETURNING user_id, agora_uid`,
    [callId, participantId, callerId, call.call_type]
  );
  if (!insertResult.rows[0]) {
    return res.status(409).json({ success: false, error: 'L’appel a atteint sa limite ou cet utilisateur a déjà été invité.' });
  }

  const participant = {
    userId: invitee.id,
    uid: null,
    name: invitee.full_name || 'Utilisateur',
    avatar: invitee.avatar_url,
    status: 'invited',
    cameraEnabled: call.call_type === 'video',
    screenSharing: false,
  };
  const inviterResult = await query(
    'SELECT full_name, avatar_url FROM public.profiles WHERE id = $1',
    [callerId]
  );
  const inviter = inviterResult.rows[0] || {};
  const incomingCall = {
    callId,
    channelName: call.channel_name,
    callType: call.call_type,
    fromUserId: callerId,
    fromUserName: inviter.full_name || 'Utilisateur',
    fromUserAvatar: inviter.avatar_url,
  };

  if (isOnline) socketService.sendToUser(participantId, 'call:ring', incomingCall);
  if (invitee.push_token) {
    await notificationService.sendNotification(invitee.push_token, {
      title: incomingCall.fromUserName,
      body: call.call_type === 'video' ? 'Appel vidéo de groupe entrant' : 'Appel audio de groupe entrant',
      data: { type: 'incoming_call', ...incomingCall },
      channelId: 'calls',
      ttl: 30,
    });
  }

  const participantsResult = await query(
    `SELECT cp.user_id AS "userId", cp.agora_uid AS uid, p.full_name AS name,
            p.avatar_url AS avatar, cp.status,
            cp.camera_enabled AS "cameraEnabled",
            cp.screen_sharing AS "screenSharing"
     FROM public.call_participants cp
     JOIN public.profiles p ON p.id = cp.user_id
     WHERE cp.call_id = $1 AND cp.status IN ('invited', 'joined')
       AND (cp.status = 'joined' OR cp.invited_at > NOW() - INTERVAL '30 seconds')
     ORDER BY cp.invited_at, cp.user_id`,
    [callId]
  );
  const participantUpdate = { callId, participants: participantsResult.rows };
  participantsResult.rows.forEach((entry) => {
    if (entry.status === 'joined') {
      socketService.sendToUser(entry.userId, 'call:participants_updated', participantUpdate);
    }
  });

  res.status(201).json({ success: true, data: { participant } });
});

const getCallHistory = asyncHandler(async (req, res) => {
  const peerId = req.query.peerId ? String(req.query.peerId) : null;
  if (peerId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(peerId)) {
    return res.status(400).json({ success: false, error: 'Identifiant de correspondant invalide.' });
  }

  const result = await query(
    `SELECT c.*,
            caller.full_name AS caller_name, caller.avatar_url AS caller_avatar,
            callee.full_name AS callee_name, callee.avatar_url AS callee_avatar
     FROM public.calls c
     LEFT JOIN public.profiles caller ON caller.id = c.caller_id
     LEFT JOIN public.profiles callee ON callee.id = c.callee_id
     WHERE (
       ($2::uuid IS NULL AND (
         c.caller_id = $1 OR c.callee_id = $1
         OR EXISTS (
           SELECT 1 FROM public.call_participants cp
           WHERE cp.call_id = c.id AND cp.user_id = $1
         )
       ))
       OR ($2::uuid IS NOT NULL AND (
         (c.caller_id = $1 AND c.callee_id = $2)
         OR (c.caller_id = $2 AND c.callee_id = $1)
       ))
     )
     ORDER BY c.created_at DESC
     LIMIT CASE WHEN $2::uuid IS NULL THEN 100 ELSE NULL END`,
    [req.userId, peerId]
  );
  res.json({ success: true, data: result.rows });
});

module.exports = {
  createCall,
  getCallToken,
  inviteParticipant,
  getCallHistory,
};
