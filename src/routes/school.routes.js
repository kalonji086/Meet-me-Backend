const express = require('express');
const router = express.Router();
const schoolController = require('../controllers/school.extended.controller');
const schoolDirectoryController = require('../controllers/schoolDirectory.controller');
const schoolAccessController = require('../controllers/schoolAccess.controller');
const schoolBulletinsController = require('../controllers/school.bulletins.controller');
const schoolCanteenTransportController = require('../controllers/school.canteen-transport.controller');
const schoolLessonPreparationController = require('../controllers/schoolLessonPreparation.controller');
const schoolLibraryController = require('../controllers/schoolLibrary.controller');
const schoolHomeworkController = require('../controllers/schoolHomework.controller');
const schoolCommunityController = require('../controllers/schoolCommunity.controller');
const schoolTransferController = require('../controllers/schoolTransfer.controller');
const uploadController = require('../controllers/upload.controller');
const { rateLimiter } = require('../middleware/error.middleware');
const {
  authenticate,
  authenticateSchoolSession,
  authenticateSchoolPrincipal,
  authenticateSchoolAccess,
  authorizeSchoolRoles,
  requireSchoolModule,
  authorizeDelegatedTask,
  isAdmin
} = require('../middleware/auth.middleware');
const schoolCodeLoginLimiter = rateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const schoolDirectorySearchLimiter = rateLimiter({ windowMs: 15 * 60 * 1000, max: 20 });
const schoolProposalLimiter = rateLimiter({ windowMs: 60 * 60 * 1000, max: 5 });
const schoolClaimLimiter = rateLimiter({ windowMs: 60 * 60 * 1000, max: 3 });
const schoolAdmissionLimiter = rateLimiter({ windowMs: 60 * 60 * 1000, max: 10 });
const setSchoolUploadIdentity = (req, res, next) => {
  if (req.schoolSession) req.userId = req.schoolSession.principalId;
  if (!req.userId) return res.status(403).json({ success: false, error: 'Session scolaire invalide.' });
  return next();
};

// Routes privées (Utilisateurs connectés)
router.post('/request', authenticate, schoolController.submitSchoolRequest);
router.get('/status', authenticate, schoolController.getSchoolStatus);
router.get('/dashboard', authenticate, schoolController.getSchoolDashboardData);
router.get('/settings', authenticate, schoolController.getSchoolSettings);
router.put('/settings', authenticate, schoolController.updateSchoolSettings);

// Sub-modules École existants
router.get('/students', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'), requireSchoolModule('students'), schoolController.getStudents);
router.post('/students', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('students'), schoolController.addStudent);
router.delete('/students/:id', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('students'), schoolController.deleteStudent);
router.get('/classes', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'), requireSchoolModule('classes'), schoolController.getClasses);
router.post('/classes', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('classes'), schoolController.addClass);
router.delete('/classes/:id', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('classes'), schoolController.deleteClass);
router.get('/schedules', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'), requireSchoolModule('schedules'), schoolController.getSchedules);
router.get('/schedules/teachers', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('schedules'), schoolController.getScheduleTeachers);
router.post('/schedules', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('schedules'), schoolController.addSchedule);
router.get('/fees', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('fees'), schoolController.getFees);
router.post('/fees', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('fees'), schoolController.addFeeInvoice);
router.get('/account-requests', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('account-requests'), schoolController.getAccountRequests);
router.post('/account-requests', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('account-requests'), schoolController.addAccountRequest);
router.get('/parents', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('parents'), schoolController.getSchoolParents);
router.post('/parents', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('parents'), schoolController.addSchoolParent);
router.delete('/parents/:id', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('parents'), schoolController.deactivateSchoolParent);

// Nouvelles fonctionnalités : Gestion des matières
router.get('/subjects', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'enseignant', 'professeur'), requireSchoolModule('subjects'), schoolController.getSubjects);
router.post('/subjects', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('subjects'), schoolController.addSubject);

// Nouvelles fonctionnalités : Notes et évaluations
router.get('/evaluations', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'enseignant', 'professeur'), requireSchoolModule('evaluations'), schoolController.getEvaluations);
router.post('/evaluations', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'enseignant', 'professeur'), requireSchoolModule('evaluations'), schoolController.addEvaluation);
router.get('/evaluations/:evaluationId/grades', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'enseignant', 'professeur'), requireSchoolModule('evaluations'), schoolController.getEvaluationGrades);
router.post('/evaluations/:evaluationId/grades', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'enseignant', 'professeur'), requireSchoolModule('evaluations'), schoolController.addEvaluationGrades);

// Nouvelles fonctionnalités : Gestion des présences
router.get('/attendance', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'prefet', 'enseignant'), requireSchoolModule('attendance'), schoolController.getAttendance);
router.post('/attendance', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'enseignant'), requireSchoolModule('attendance'), schoolController.recordAttendance);
router.get('/attendance/stats', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'prefet', 'enseignant'), requireSchoolModule('attendance'), schoolController.getAttendanceStats);

// Nouvelles fonctionnalités : Ressources pédagogiques
router.get('/resources', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'), requireSchoolModule('resources'), schoolController.getResources);
router.post('/resources', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'), requireSchoolModule('resources'), schoolController.addResource);

// Nouvelles fonctionnalités : Rapports et analytics
router.get('/reports', authenticateSchoolAccess, authorizeSchoolRoles('directeur', 'prefet'), requireSchoolModule('reports'), schoolController.getSchoolReports);
router.get('/export', authenticateSchoolAccess, authorizeSchoolRoles('directeur'), requireSchoolModule('export'), schoolController.exportSchoolData);

// Login Universel par Code (Public)
router.post('/login-by-code', schoolCodeLoginLimiter, schoolController.loginByCode);
router.get('/portal/dashboard', authenticateSchoolSession, schoolController.getSchoolPortalDashboard);
router.get('/library/mine', authenticateSchoolSession, schoolLibraryController.getMyLibrary);
router.post('/library/access-requests', authenticateSchoolSession, schoolLibraryController.requestLibraryAccess);
router.get('/library/books', authenticate, schoolLibraryController.getLibraryBooksForPromoter);
router.post('/library/books', authenticate, schoolLibraryController.createLibraryBook);
router.delete('/library/books/:bookId', authenticate, schoolLibraryController.deactivateLibraryBook);
router.get('/library/access-requests', authenticate, schoolLibraryController.getLibraryAccessRequests);
router.put('/library/access-requests/:requestId', authenticate, schoolLibraryController.reviewLibraryAccessRequest);
router.get('/homework/mine', authenticateSchoolSession, schoolHomeworkController.listMyHomework);
router.get(
  '/homework/classes',
  authenticateSchoolAccess,
  authorizeSchoolRoles('enseignant', 'professeur'),
  requireSchoolModule('homework'),
  schoolHomeworkController.listTeacherClasses
);
router.get(
  '/homework',
  authenticateSchoolAccess,
  authorizeSchoolRoles('enseignant', 'professeur'),
  requireSchoolModule('homework'),
  schoolHomeworkController.listTeacherHomework
);
router.post(
  '/homework',
  authenticateSchoolAccess,
  authorizeSchoolRoles('enseignant', 'professeur'),
  requireSchoolModule('homework'),
  schoolHomeworkController.createHomework
);
router.get('/directory/search', authenticate, schoolDirectorySearchLimiter, schoolDirectoryController.searchSchools);
router.post('/directory/proposals', authenticate, schoolProposalLimiter, schoolDirectoryController.proposeSchool);
router.put('/directory/proposals/:proposalId', authenticate, isAdmin, schoolDirectoryController.reviewSchoolProposal);
router.post('/directory/:schoolRef/admissions', authenticate, schoolAdmissionLimiter, schoolDirectoryController.submitSchoolAdmission);
router.get('/admissions/mine', authenticate, schoolDirectoryController.getMySchoolAdmissions);
router.get('/admissions/notifications', authenticate, schoolDirectoryController.getMyAdmissionNotifications);
router.put('/admissions/notifications/:notificationId/read', authenticate, schoolDirectoryController.markAdmissionNotificationRead);
router.get(
  '/admissions/inbox',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur'),
  requireSchoolModule('admissions'),
  schoolDirectoryController.getSchoolAdmissionInbox
);
router.put(
  '/admissions/:applicationId/decision',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur'),
  requireSchoolModule('admissions'),
  schoolDirectoryController.decideSchoolAdmission
);
router.put('/admissions/:applicationId/respond', authenticate, schoolDirectoryController.respondToSchoolAdmission);
router.post('/directory/:schoolRef/claim', authenticate, schoolClaimLimiter, schoolDirectoryController.submitSchoolClaim);
router.get('/directory/:schoolRef/claim-status', authenticate, schoolDirectoryController.getSchoolClaimStatus);
router.put('/directory/claims/:claimId', authenticate, isAdmin, schoolDirectoryController.reviewSchoolClaim);

// Promoteur : accès du personnel, délégations et fins de travail
router.get('/access/overview', authenticate, schoolAccessController.getPromoterOverview);
router.put('/access/staff/:staffId/modules', authenticate, schoolAccessController.replaceStaffModules);
router.post('/access/tasks', authenticate, schoolAccessController.createTaskDelegation);
router.get('/access/tasks', authenticate, schoolAccessController.listTaskDelegations);
router.patch('/access/tasks/:taskId', authenticate, schoolAccessController.updateTaskDelegation);
router.get(
  '/access/tasks/mine',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'),
  requireSchoolModule('access-tasks'),
  schoolAccessController.listMyTaskDelegations
);
router.patch(
  '/access/tasks/:taskId/status',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'),
  requireSchoolModule('access-tasks'),
  authorizeDelegatedTask,
  schoolAccessController.updateMyTaskStatus
);
router.post('/access/staff/:staffId/termination', authenticate, schoolAccessController.scheduleStaffTermination);
router.delete('/access/staff/:staffId/termination', authenticate, schoolAccessController.cancelStaffTermination);
router.get('/access/admin/staff-terminations', authenticate, isAdmin, schoolAccessController.listPendingStaffTerminations);
router.delete('/access/admin/staff/:staffId', authenticate, isAdmin, schoolAccessController.confirmStaffDeletion);

// Bulletins et certificats scolaires ; configuration et génération pour le personnel,
// lecture des documents publiés pour l'élève ou son parent.
router.get(
  '/bulletins/config',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'),
  requireSchoolModule('documents'),
  schoolBulletinsController.getBulletinConfiguration
);
router.put(
  '/bulletins/config',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur'),
  requireSchoolModule('documents'),
  schoolBulletinsController.updateBulletinConfiguration
);
router.get(
  '/bulletins/eligible-students',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'),
  requireSchoolModule('documents'),
  schoolBulletinsController.listBulletinEligibleStudents
);
router.post(
  '/bulletins/generate',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'),
  requireSchoolModule('documents'),
  schoolBulletinsController.generateStudentBulletin
);
router.put(
  '/bulletins/:bulletinId/publish',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur'),
  requireSchoolModule('documents'),
  schoolBulletinsController.publishStudentBulletin
);
router.get('/bulletins/mine', authenticateSchoolSession, schoolBulletinsController.getMyPublishedBulletins);
router.post(
  '/certificates',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur'),
  requireSchoolModule('documents'),
  schoolBulletinsController.issueSchoolCertificate
);
router.get(
  '/certificates',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'),
  requireSchoolModule('documents'),
  schoolBulletinsController.listSchoolCertificates
);
router.get('/certificates/mine', authenticateSchoolSession, schoolBulletinsController.getMySchoolCertificates);

// Cantine et transport : les parents déclarent leur transaction, l'école la vérifie.
router.get('/canteen/meals', authenticateSchoolSession, schoolCanteenTransportController.getPublishedMeals);
router.post('/canteen/orders', authenticateSchoolSession, schoolCanteenTransportController.createCanteenOrder);
router.get('/canteen/orders/mine', authenticateSchoolSession, schoolCanteenTransportController.getMyOrders);
router.post('/canteen/orders/:orderId/payments', authenticateSchoolSession, schoolCanteenTransportController.submitOrderPayment);
router.get('/canteen/payments/mine', authenticateSchoolSession, schoolCanteenTransportController.getMyPaymentDeclarations);
router.get('/transport/available', authenticateSchoolSession, schoolCanteenTransportController.getAvailableTransport);
router.post('/transport/requests', authenticateSchoolSession, schoolCanteenTransportController.createTransportRequest);
router.get('/transport/requests/mine', authenticateSchoolSession, schoolCanteenTransportController.getMyTransportRequests);
router.post('/transport/requests/:requestId/payments', authenticateSchoolSession, schoolCanteenTransportController.submitTransportPayment);

router.post(
  '/canteen/menu',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('canteen'),
  schoolCanteenTransportController.createMenuItem
);
router.get(
  '/canteen/menu',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('canteen'),
  schoolCanteenTransportController.getMenuItems
);
router.put(
  '/canteen/menu/:menuItemId',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('canteen'),
  schoolCanteenTransportController.updateMenuItem
);
router.put(
  '/canteen/menu/:menuItemId/publish',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('canteen'),
  schoolCanteenTransportController.publishMenuItem
);
router.get(
  '/canteen/orders',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('canteen'),
  schoolCanteenTransportController.getSchoolOrders
);
router.put(
  '/canteen/orders/:orderId/status',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('canteen'),
  schoolCanteenTransportController.updateOrderStatus
);
router.post(
  '/transport/services',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transport'),
  schoolCanteenTransportController.createTransportService
);
router.get(
  '/transport/services',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transport'),
  schoolCanteenTransportController.getTransportServices
);
router.put(
  '/transport/services/:serviceId',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transport'),
  schoolCanteenTransportController.updateTransportService
);
router.get(
  '/transport/requests',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transport'),
  schoolCanteenTransportController.getTransportRequests
);
router.put(
  '/transport/requests/:requestId/status',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transport'),
  schoolCanteenTransportController.updateTransportRequestStatus
);
router.get(
  '/payments/declarations',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('payments'),
  schoolCanteenTransportController.getPaymentDeclarations
);
router.put(
  '/payments/declarations/:paymentId/review',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('payments'),
  schoolCanteenTransportController.reviewPaymentDeclaration
);

// Cahier de préparation : les enseignants soumettent, direction/préfecture examinent.
router.get(
  '/preparations/review-inbox',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.reviewInbox
);
router.get(
  '/preparations',
  authenticateSchoolAccess,
  authorizeSchoolRoles('enseignant', 'professeur'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.listPreparations
);
router.post(
  '/preparations',
  authenticateSchoolAccess,
  authorizeSchoolRoles('enseignant', 'professeur'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.createPreparation
);
router.get(
  '/preparations/:preparationId',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.getPreparation
);
router.put(
  '/preparations/:preparationId/draft',
  authenticateSchoolAccess,
  authorizeSchoolRoles('enseignant', 'professeur'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.updateDraft
);
router.post(
  '/preparations/:preparationId/revisions',
  authenticateSchoolAccess,
  authorizeSchoolRoles('enseignant', 'professeur'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.createRevision
);
router.post(
  '/preparations/:preparationId/submit',
  authenticateSchoolAccess,
  authorizeSchoolRoles('enseignant', 'professeur'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.submitPreparation
);
router.put(
  '/preparations/:preparationId/review',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.reviewPreparation
);
router.get(
  '/preparations/:preparationId/history',
  authenticateSchoolAccess,
  authorizeSchoolRoles('directeur', 'prefet', 'enseignant', 'professeur'),
  requireSchoolModule('preparations'),
  schoolLessonPreparationController.getPreparationHistory
);

router.get('/community', authenticateSchoolPrincipal, schoolCommunityController.getSchoolCommunity);
router.get('/community/announcements', authenticateSchoolPrincipal, schoolCommunityController.getAnnouncements);
router.post(
  '/community/announcements',
  authenticateSchoolPrincipal,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('announcements'),
  schoolCommunityController.createAnnouncement
);
router.put(
  '/community/announcements/:announcementId',
  authenticateSchoolPrincipal,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('announcements'),
  schoolCommunityController.updateAnnouncement
);
router.post(
  '/community/announcements/:announcementId/read',
  authenticateSchoolPrincipal,
  schoolCommunityController.markAnnouncementRead
);
router.get('/community/meetings', authenticateSchoolPrincipal, schoolCommunityController.getMeetings);
router.post(
  '/community/meetings',
  authenticateSchoolPrincipal,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('meetings'),
  schoolCommunityController.createMeeting
);
router.delete(
  '/community/meetings/:meetingId',
  authenticateSchoolPrincipal,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('meetings'),
  schoolCommunityController.cancelMeeting
);
router.post(
  '/community/groups',
  authenticateSchoolPrincipal,
  schoolCommunityController.createSchoolGroup
);
router.get(
  '/community/groups/:groupId/members',
  authenticateSchoolPrincipal,
  schoolCommunityController.getSchoolGroupMembers
);
router.post(
  '/community/groups/:groupId/members',
  authenticateSchoolPrincipal,
  schoolCommunityController.addSchoolGroupMember
);
router.delete(
  '/community/groups/:groupId/members/:principalType/:principalId',
  authenticateSchoolPrincipal,
  schoolCommunityController.removeSchoolGroupMember
);
router.delete(
  '/community/groups/:groupId',
  authenticateSchoolPrincipal,
  schoolCommunityController.deleteSchoolGroup
);
router.get(
  '/community/groups/:groupId/messages',
  authenticateSchoolPrincipal,
  schoolCommunityController.getGroupMessages
);
router.post(
  '/community/groups/:groupId/messages',
  authenticateSchoolPrincipal,
  schoolCommunityController.sendGroupMessage
);
router.post(
  '/community/groups/:groupId/read',
  authenticateSchoolPrincipal,
  schoolCommunityController.markGroupRead
);
router.post(
  '/community/groups/:groupId/messages/:messageId/reactions',
  authenticateSchoolPrincipal,
  schoolCommunityController.toggleGroupReaction
);
router.post(
  '/community/upload',
  authenticateSchoolPrincipal,
  setSchoolUploadIdentity,
  uploadController.uploadMiddleware.singleFile,
  uploadController.uploadFile
);
router.get('/community/regulation', authenticateSchoolPrincipal, schoolCommunityController.getRegulation);
router.put(
  '/community/regulation',
  authenticate,
  schoolCommunityController.saveRegulation
);
router.delete(
  '/community/regulation',
  authenticate,
  schoolCommunityController.deleteRegulation
);
router.post(
  '/community/regulation/read',
  authenticateSchoolPrincipal,
  schoolCommunityController.markRegulationRead
);

router.get(
  '/transfers/options',
  authenticateSchoolPrincipal,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transfers'),
  schoolTransferController.getTransferOptions
);
router.get(
  '/transfers/schools/:schoolId/classes',
  authenticateSchoolPrincipal,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transfers'),
  schoolTransferController.getDestinationClasses
);
router.get(
  '/transfers',
  authenticateSchoolPrincipal,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transfers'),
  schoolTransferController.getTransferRequests
);
router.post(
  '/transfers',
  authenticateSchoolPrincipal,
  authorizeSchoolRoles('directeur', 'prefet'),
  requireSchoolModule('transfers'),
  schoolTransferController.createTransferRequest
);
router.put(
  '/transfers/:transferId/review',
  authenticate,
  schoolTransferController.reviewTransferRequest
);

// Route Admin d'approbation
router.put('/approve/:requestId', authenticate, isAdmin, schoolController.approveSchoolRequest);

module.exports = router;
