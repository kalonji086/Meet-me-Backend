const express = require('express');
const callController = require('../controllers/call.controller');
const { authenticate } = require('../middleware/auth.middleware');

const router = express.Router();

router.use(authenticate);
router.post('/', callController.createCall);
router.get('/history', callController.getCallHistory);
router.post('/:callId/token', callController.getCallToken);

module.exports = router;
