const cron = require('node-cron');
const { query, pool } = require('../config/db');
const mailService = require('./mail.service');
const socketService = require('./socket.service');
const notificationService = require('./notification.service');
const { countUnreadMessages } = require('./message-read.service');
const logger = require('../utils/logger');

class AutomationService {
  constructor() {
    this.isInitialized = false;
  }

  initialize() {
    if (this.isInitialized) return;

    // 1. Chaque minute : Vérifier les envois programmés (Scheduled)
    cron.schedule('* * * * *', () => {
      this.processScheduledCampaigns();
    });

    cron.schedule('* * * * *', () => {
      this.processScheduledMessages();
    });

    cron.schedule('* * * * *', () => {
      this.processScheduledUserDeletions();
    });

    // 2. Chaque jour à 10h00 : Relancer les utilisateurs inactifs (Retention)
    cron.schedule('0 10 * * *', () => {
      this.reengageInactiveUsers();
    });

    // 3. Chaque jour à 18h00 : Vérifier les profils incomplets
    cron.schedule('0 18 * * *', () => {
      this.remindIncompleteProfiles();
    });

    this.isInitialized = true;
    logger.info('🚀 Service d\'automatisation initialisé (Cron Jobs actifs)');
    void this.processScheduledMessages();
  }

  async processScheduledMessages() {
    try {
      await query(
        `UPDATE public.scheduled_messages
         SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'scheduled' END,
             updated_at = NOW(),
             last_error = CASE WHEN attempts >= 5 THEN 'Nombre maximal de tentatives atteint.' ELSE last_error END
         WHERE status = 'processing' AND updated_at < NOW() - INTERVAL '10 minutes'`
      );

      const due = await query(`
        WITH due AS (
          SELECT id
          FROM public.scheduled_messages
          WHERE status = 'scheduled' AND scheduled_at <= NOW()
          ORDER BY scheduled_at
          LIMIT 20
          FOR UPDATE SKIP LOCKED
        )
        UPDATE public.scheduled_messages AS schedule
        SET status = 'processing', attempts = attempts + 1, updated_at = NOW()
        FROM due
        WHERE schedule.id = due.id
        RETURNING schedule.id
      `);
      if (due.rows.length > 0) {
        logger.info(`Traitement de ${due.rows.length} message(s) programmé(s).`);
      }

      for (const scheduledMessage of due.rows) {
        const client = await pool.connect();
        let message = null;
        try {
          await client.query('BEGIN');
          const current = await client.query(
            `SELECT id, chat_id, sender_id, content, metadata
             FROM public.scheduled_messages
             WHERE id = $1 AND status = 'processing'
             FOR UPDATE`,
            [scheduledMessage.id]
          );
          if (current.rows.length === 0) {
            await client.query('ROLLBACK');
            continue;
          }

          const scheduled = current.rows[0];
          const membership = await client.query(
            'SELECT 1 FROM public.chat_participants WHERE chat_id = $1 AND user_id = $2',
            [scheduled.chat_id, scheduled.sender_id]
          );
          if (membership.rows.length === 0) {
            await client.query(
              `UPDATE public.scheduled_messages
               SET status = 'cancelled', updated_at = NOW(),
                   last_error = 'L’expéditeur ne participe plus à cette conversation.'
               WHERE id = $1`,
              [scheduled.id]
            );
            await client.query('COMMIT');
            continue;
          }

          const messageResult = await client.query(
            `INSERT INTO public.messages (chat_id, sender_id, content, type, metadata)
             VALUES ($1, $2, $3, 'text', $4)
             RETURNING *`,
            [
              scheduled.chat_id,
              scheduled.sender_id,
              scheduled.content,
              JSON.stringify({
                ...(scheduled.metadata || {}),
                scheduled_message_id: scheduled.id,
              }),
            ]
          );
          await client.query(
            `UPDATE public.scheduled_messages
             SET status = 'sent', sent_message_id = $2, updated_at = NOW(), last_error = NULL
             WHERE id = $1`,
            [scheduled.id, messageResult.rows[0].id]
          );
          await client.query('COMMIT');
          message = messageResult.rows[0];
        } catch (error) {
          await client.query('ROLLBACK').catch((rollbackError) => {
            logger.error(`Échec de l'annulation de la transaction ${scheduledMessage.id}:`, rollbackError);
          });
          await query(
            `UPDATE public.scheduled_messages
             SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'scheduled' END,
                 updated_at = NOW(), last_error = $2
             WHERE id = $1 AND status = 'processing'`,
            [scheduledMessage.id, String(error.message || error).slice(0, 1000)]
          ).catch((updateError) => {
            logger.error(`Échec de la mise à jour du message programmé ${scheduledMessage.id}:`, updateError);
          });
          logger.error(`Échec de l'envoi du message programmé ${scheduledMessage.id}:`, error);
        } finally {
          client.release();
        }

        if (!message) continue;

        try {
          const [participants, sender] = await Promise.all([
            query(
              `SELECT p.id, p.push_token
               FROM public.chat_participants cp
               JOIN public.profiles p ON p.id = cp.user_id
               WHERE cp.chat_id = $1`,
              [message.chat_id]
            ),
            query('SELECT full_name, avatar_url FROM public.profiles WHERE id = $1', [message.sender_id]),
          ]);
          const senderName = sender.rows[0]?.full_name || 'Utilisateur';
          const payload = {
            ...message,
            chat_id: message.chat_id,
            sender_name: senderName,
            sender_avatar: sender.rows[0]?.avatar_url || null,
          };

          for (const participant of participants.rows) {
            const isRecipient = String(participant.id) !== String(message.sender_id);
            const isOnline = typeof socketService.isUserOnline === 'function'
              && socketService.isUserOnline(participant.id);
            let badgeCount;
            if (isRecipient && (participant.push_token || isOnline)) {
              try {
                badgeCount = await countUnreadMessages(participant.id);
              } catch (error) {
                logger.error(`Impossible de compter les messages non lus pour ${participant.id}:`, error);
              }
            }

            try {
              socketService.sendToUser(participant.id, 'new_message', {
                ...payload,
                ...(badgeCount === undefined ? {} : { unread_count: badgeCount }),
              });
            } catch (error) {
              logger.error(`Échec de diffusion du message programmé ${message.id} à ${participant.id}:`, error);
            }
            if (isRecipient && participant.push_token) {
              const data = { chatId: message.chat_id, type: 'new_message' };
              if (badgeCount !== undefined) data.badge = String(badgeCount);
              try {
                Promise.resolve(notificationService.sendNotification(participant.push_token, {
                  title: senderName,
                  body: message.content,
                  data,
                  ...(badgeCount === undefined ? {} : { badge: badgeCount }),
                })).catch((error) => {
                  logger.error(`Échec de notification pour le message programmé ${message.id}:`, error);
                });
              } catch (error) {
                logger.error(`Échec de notification pour le message programmé ${message.id}:`, error);
              }
            }
          }
        } catch (error) {
          logger.error(`Le message ${message.id} a été enregistré mais les notifications ont échoué:`, error);
        }
      }
    } catch (error) {
      logger.error('Erreur processScheduledMessages:', error);
    }
  }

  /**
   * Traite les campagnes dont l'heure d'envoi est arrivée
   */
  async processScheduledCampaigns() {
    try {
      // S'assurer que les tables admin existent
      const { ensureAdminTables } = require('../controllers/admin.controller');
      await ensureAdminTables();

      const now = new Date().toISOString();
      const pending = await query(
        `SELECT * FROM public.notification_campaigns
         WHERE status = 'scheduled' AND scheduled_at <= $1`,
        [now]
      );

      for (const campaign of pending.rows) {
        logger.info(`📧 Exécution de la campagne programmée : ${campaign.title}`);

        // Mettre à jour le statut en 'processing' pour éviter les doubles envois
        await query('UPDATE public.notification_campaigns SET status = \'processing\' WHERE id = $1', [campaign.id]);

        const metadata = campaign.metadata || {};
        const theme = metadata.theme || 'amazon';
        const cta = metadata.ctaText ? { text: metadata.ctaText, url: metadata.ctaUrl } : null;
        const attachment = metadata.fileUrl ? { url: metadata.fileUrl, name: metadata.fileName || 'document.pdf' } : null;

        let targetUsers = [];
        if (campaign.target === 'all') {
          const users = await query('SELECT email, full_name FROM public.profiles WHERE is_global_admin = FALSE');
          targetUsers = users.rows;
        } else if (campaign.target_value) {
          const emails = campaign.target_value.split(',').map(e => e.trim()).filter(e => e);
          const users = await query('SELECT email, full_name FROM public.profiles WHERE email = ANY($1)', [emails]);
          targetUsers = users.rows;

          // Ajouter les emails qui ne sont pas en base (pour specific email externe)
          const foundEmails = new Set(targetUsers.map(u => u.email));
          emails.forEach(e => {
            if (!foundEmails.has(e)) targetUsers.push({ email: e, full_name: 'Utilisateur' });
          });
        }

        let sentCount = 0;
        for (const user of targetUsers) {
          const success = await mailService.sendSystemEmail(user.email, campaign.title, campaign.message, theme, user.full_name || 'Utilisateur', cta, attachment);
          if (success) sentCount++;

          // Petit délai pour ne pas saturer le service mail
          await new Promise(resolve => setTimeout(resolve, 500));
        }

        await query(
          'UPDATE public.notification_campaigns SET status = \'sent\', sent_count = $1, updated_at = NOW() WHERE id = $2',
          [sentCount, campaign.id]
        );

        logger.info(`✅ Campagne "${campaign.title}" terminée. Envoyée à ${sentCount} destinataires.`);
      }
    } catch (error) {
      logger.error('Erreur processScheduledCampaigns:', error);
    }
  }

  async processScheduledUserDeletions() {
    try {
      const adminController = require('../controllers/admin.controller');
      await adminController.ensureAdminTables();
      await adminController.ensureScheduledUserDeletionsTable();
      await query(`
        UPDATE public.admin_scheduled_user_deletions
        SET status = 'scheduled', updated_at = NOW(),
            last_error = 'Reprise après interruption du processus.'
        WHERE status = 'processing' AND updated_at < NOW() - INTERVAL '10 minutes'
      `);
      const due = await query(`
        WITH due AS (
          SELECT id
          FROM public.admin_scheduled_user_deletions
          WHERE status = 'scheduled' AND scheduled_at <= NOW()
          ORDER BY scheduled_at
          LIMIT 10
          FOR UPDATE SKIP LOCKED
        )
        UPDATE public.admin_scheduled_user_deletions AS schedule
        SET status = 'processing', updated_at = NOW(), last_error = NULL
        FROM due
        WHERE schedule.id = due.id
        RETURNING schedule.id, schedule.user_id, schedule.user_name, schedule.requested_by
      `);

      for (const schedule of due.rows) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const user = await client.query(
            'SELECT id, is_global_admin FROM public.profiles WHERE id = $1 FOR UPDATE',
            [schedule.user_id]
          );
          if (user.rows.length && user.rows[0].is_global_admin) {
            throw new Error('Refus de supprimer un administrateur global.');
          }
          if (user.rows.length) {
            await client.query('DELETE FROM public.messages WHERE sender_id = $1', [schedule.user_id]);
            await client.query('DELETE FROM public.chat_participants WHERE user_id = $1', [schedule.user_id]);
            await client.query('UPDATE public.chats SET created_by = NULL WHERE created_by = $1', [schedule.user_id]);
            await client.query('DELETE FROM public.profiles WHERE id = $1', [schedule.user_id]);
          }
          await client.query(
            `UPDATE public.admin_scheduled_user_deletions
             SET status = 'deleted', updated_at = NOW(), last_error = NULL
             WHERE id = $1`,
            [schedule.id]
          );
          await client.query(
            `INSERT INTO public.admin_audit_logs (admin_id, action, entity_type, entity_id, details)
             VALUES ($1, 'scheduled_delete_user', 'user', $2, $3)`,
            [
              schedule.requested_by,
              schedule.user_id,
              JSON.stringify({ scheduledDeletionId: schedule.id, userName: schedule.user_name })
            ]
          );
          await client.query('COMMIT');
          logger.info(`Compte ${schedule.user_id} supprimé selon sa planification ${schedule.id}.`);
        } catch (error) {
          await client.query('ROLLBACK');
          await query(
            `UPDATE public.admin_scheduled_user_deletions
             SET status = 'failed', updated_at = NOW(), last_error = $2
             WHERE id = $1 AND status = 'processing'`,
            [schedule.id, error.message]
          );
          logger.error(`Échec de la suppression programmée ${schedule.id}:`, error);
        } finally {
          client.release();
        }
      }
    } catch (error) {
      logger.error('Erreur processScheduledUserDeletions:', error);
    }
  }

  /**
   * Relance les utilisateurs n'ayant pas ouvert l'app depuis 3 jours
   */
  async reengageInactiveUsers() {
    try {
      // Utilisateurs inactifs depuis plus de 3 jours
      const inactiveLimit = new Date();
      inactiveLimit.setDate(inactiveLimit.getDate() - 3);

      const result = await query(
        `SELECT id, email, full_name FROM public.profiles
         WHERE last_login_at <= $1 AND is_global_admin = FALSE AND is_locked = FALSE`,
        [inactiveLimit.toISOString()]
      );

      if (result.rows.length === 0) return;

      const title = "Tu nous manques sur Acemia ! 👋";
      const message = "Salut {{name}}, tes amis t'attendent ! Reviens voir ce qu'il y a de nouveau et continue tes conversations.";

      for (const user of result.rows) {
        await mailService.sendSystemEmail(user.email, title, message, 'amazon', user.full_name || 'Utilisateur');
        socketService.sendToUser(user.id, 'push_notification', {
          title,
          body: message.replace('{{name}}', user.full_name || 'Utilisateur'),
          type: 'retention'
        });
      }

      logger.info(`📉 Relance effectuée pour ${result.rows.length} utilisateurs inactifs.`);
    } catch (error) {
      logger.error('Erreur reengageInactiveUsers:', error);
    }
  }

  /**
   * Rappel pour ceux qui n'ont pas encore configuré leur profil
   */
  async remindIncompleteProfiles() {
    try {
      const result = await query(
        `SELECT id, email, full_name FROM public.profiles
         WHERE (avatar_url IS NULL OR username IS NULL)
         AND is_global_admin = FALSE AND is_locked = FALSE`
      );

      if (result.rows.length === 0) return;

      const title = "Complète ton profil Acemia ✨";
      const message = "Salut {{name}}, ajoute une photo et un pseudo pour que tes amis puissent te reconnaître plus facilement.";

      for (const user of result.rows) {
        await mailService.sendSystemEmail(user.email, title, message, 'amazon', user.full_name || 'Utilisateur');
      }
    } catch (error) {
      logger.error('Erreur remindIncompleteProfiles:', error);
    }
  }
}

module.exports = new AutomationService();
