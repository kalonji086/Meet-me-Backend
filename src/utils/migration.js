const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db');
const logger = require('./logger');

const ensureCallsSchema = async () => {
  const result = await pool.query("SELECT to_regclass('public.calls') AS calls_table");
  if (!result.rows[0]?.calls_table) return;

  await pool.query(`
    ALTER TABLE public.calls
      ADD COLUMN IF NOT EXISTS callee_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS call_type TEXT DEFAULT 'audio',
      ADD COLUMN IF NOT EXISTS channel_name TEXT,
      ADD COLUMN IF NOT EXISTS started_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS ended_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS duration_seconds INTEGER,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
  `);
  logger.info('✅ Migration de la table calls terminée');
};

/**
 * Exécute les migrations de la base de données
 */
const runMigrations = async () => {
  logger.info('⏳ Vérification des migrations de la base de données...');

  try {
    try {
      await ensureCallsSchema();
    } catch (error) {
      logger.error('❌ Erreur lors de la migration de la table calls:', error.message);
    }

    const sqlPath = path.join(__dirname, '..', '..', 'database_setup.sql');

    if (!fs.existsSync(sqlPath)) {
      logger.warn('⚠️  Fichier database_setup.sql non trouvé. Migration sautée.');
      return;
    }

    const sql = fs.readFileSync(sqlPath, 'utf8');
    await pool.query(sql);

    // Migration Collaboration
    const collabSqlPath = path.join(__dirname, '..', '..', 'scripts', 'migration_collaboration.sql');
    if (fs.existsSync(collabSqlPath)) {
      const collabSql = fs.readFileSync(collabSqlPath, 'utf8');
      await pool.query(collabSql);
      logger.info('✅ Migration Collaboration terminée');
    }

    // Migration School
    const schoolSqlPath = path.join(__dirname, '..', '..', 'scripts', 'migration_school.sql');
    if (fs.existsSync(schoolSqlPath)) {
      const schoolSql = fs.readFileSync(schoolSqlPath, 'utf8');
      await pool.query(schoolSql);
      logger.info('✅ Migration School terminée');
    }

    // Migration School Details
    const schoolDetailsSqlPath = path.join(__dirname, '..', '..', 'scripts', 'migration_school_details.sql');
    if (fs.existsSync(schoolDetailsSqlPath)) {
      const detailsSql = fs.readFileSync(schoolDetailsSqlPath, 'utf8');
      await pool.query(detailsSql);
      logger.info('✅ Migration School Details terminée');
    }

    // Migration School Grades, attendance, resources and reports
    const schoolGradesSqlPath = path.join(__dirname, '..', '..', 'scripts', 'migration_school_grades.sql');
    if (fs.existsSync(schoolGradesSqlPath)) {
      const gradesSql = fs.readFileSync(schoolGradesSqlPath, 'utf8');
      await pool.query(gradesSql);
      logger.info('✅ Migration School Grades terminée');
    }

    const schoolDirectorySqlPath = path.join(__dirname, '..', '..', 'scripts', 'migration_school_directory.sql');
    if (fs.existsSync(schoolDirectorySqlPath)) {
      const schoolDirectorySql = fs.readFileSync(schoolDirectorySqlPath, 'utf8');
      await pool.query(schoolDirectorySql);
      logger.info('✅ Migration School Directory terminée');
    }

    const schoolFeatureMigrations = [
      ['migration_school_promoter_access.sql', 'School Promoter Access'],
      ['migration_school_lesson_preparations.sql', 'School Lesson Preparations'],
      ['migration_school_bulletins_certificates.sql', 'School Bulletins and Certificates'],
      ['migration_school_canteen_transport.sql', 'School Canteen and Transport']
    ];
    for (const [fileName, label] of schoolFeatureMigrations) {
      const migrationPath = path.join(__dirname, '..', '..', 'scripts', fileName);
      if (!fs.existsSync(migrationPath)) continue;
      await pool.query(fs.readFileSync(migrationPath, 'utf8'));
      logger.info(`✅ Migration ${label} terminée`);
    }

    const marketChatSqlPath = path.join(__dirname, '..', '..', 'scripts', 'migration_market_chat_media.sql');
    if (fs.existsSync(marketChatSqlPath)) {
      const marketChatSql = fs.readFileSync(marketChatSqlPath, 'utf8');
      await pool.query(marketChatSql);
      logger.info('✅ Migration Market Chat terminée');
    }

    const scheduledMessagesSqlPath = path.join(__dirname, '..', '..', 'scripts', 'migration_scheduled_messages.sql');
    if (fs.existsSync(scheduledMessagesSqlPath)) {
      await pool.query(fs.readFileSync(scheduledMessagesSqlPath, 'utf8'));
      logger.info('✅ Migration messages programmés terminée');
    }

    const messageReadsSqlPath = path.join(__dirname, '..', '..', 'scripts', 'migration_message_read_receipts.sql');
    if (fs.existsSync(messageReadsSqlPath)) {
      await pool.query(fs.readFileSync(messageReadsSqlPath, 'utf8'));
      logger.info('✅ Migration accusés de lecture terminée');
    }

    // Initialisation des tables admin et du compte admin principal
    const adminController = require('../controllers/admin.controller');
    await adminController.ensureAdminTables();
    await adminController.ensureScheduledUserDeletionsTable();
    const announcementController = require('../controllers/announcement.controller');
    await announcementController.ensureAnnouncementsTable();
    const employerController = require('../controllers/employer.controller');
    await employerController.ensureEmployerTables();

    logger.info('✅ Migrations et initialisation Admin terminées avec succès');
  } catch (error) {
    logger.error('❌ Erreur lors de l\'exécution des migrations:');
    logger.error(error.message);
    // On ne bloque pas forcément le démarrage si c'est juste une erreur de table déjà existante
    // mais avec IF NOT EXISTS cela devrait être fluide.
  }
};

module.exports = { ensureCallsSchema, runMigrations };
