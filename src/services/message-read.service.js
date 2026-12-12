const { query } = require('../config/db');

const countUnreadMessages = async (userId) => {
  const result = await query(
    `SELECT COUNT(*) AS count
     FROM public.messages m
     JOIN public.chat_participants cp ON cp.chat_id = m.chat_id
     WHERE cp.user_id = $1
       AND cp.joined_at <= m.created_at
       AND m.sender_id != $1
       AND m.status != 'read'
       AND (m.deleted_for_users IS NULL OR NOT ($1 = ANY(m.deleted_for_users)))
       AND NOT EXISTS (
         SELECT 1
         FROM public.message_reads mr
         WHERE mr.message_id = m.id AND mr.user_id = $1
       )`,
    [userId]
  );

  return Number.parseInt(String(result.rows[0]?.count || '0'), 10) || 0;
};

const markMessagesAsRead = async (chatId, userId, readReceiptsEnabled, messageId = null) => {
  const receipts = await query(
    `INSERT INTO public.message_reads (message_id, user_id, is_visible)
     SELECT m.id, $2, $3
     FROM public.messages m
     JOIN public.chat_participants cp ON cp.chat_id = m.chat_id AND cp.user_id = $2
     WHERE m.chat_id = $1
       AND m.sender_id != $2
       AND cp.joined_at <= m.created_at
       AND (m.deleted_for_users IS NULL OR NOT ($2 = ANY(m.deleted_for_users)))
       AND ($4::uuid IS NULL OR m.id = $4)
     ON CONFLICT (message_id, user_id) DO NOTHING`,
    [chatId, userId, readReceiptsEnabled, messageId]
  );

  if (readReceiptsEnabled) {
    await query(
      `UPDATE public.messages m
       SET status = 'read'
       WHERE m.chat_id = $1
         AND m.sender_id != $2
         AND m.status != 'read'
         AND ($3::uuid IS NULL OR m.id = $3)
         AND EXISTS (
           SELECT 1
           FROM public.message_reads mr
           WHERE mr.message_id = m.id
             AND mr.user_id = $2
             AND mr.is_visible = TRUE
         )
         AND NOT EXISTS (
           SELECT 1
           FROM public.chat_participants cp
           WHERE cp.chat_id = m.chat_id
             AND cp.user_id != m.sender_id
             AND cp.joined_at <= m.created_at
             AND NOT EXISTS (
               SELECT 1
               FROM public.message_reads mr
               WHERE mr.message_id = m.id
                 AND mr.user_id = cp.user_id
                 AND mr.is_visible = TRUE
             )
         )
       RETURNING m.id, m.sender_id, m.chat_id`,
      [chatId, userId, messageId]
    );
  }

  return {
    newlyReadMessageIds: readReceiptsEnabled ? receipts.rows.map((row) => row.message_id) : [],
    unreadCount: await countUnreadMessages(userId),
  };
};

module.exports = {
  countUnreadMessages,
  markMessagesAsRead,
};
