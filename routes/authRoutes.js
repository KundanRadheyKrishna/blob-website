const express = require('express');
const multer = require('multer');
const router = express.Router();
const upload = require('../config/multer');
const { requireLogin } = require('../middlewares/authMiddleware');
const authController = require('../controllers/authController');

router.get('/register', authController.getRegisterPage);
router.post('/register', authController.registerUser);
router.get('/login', authController.getLoginPage);
router.post('/login', authController.loginUser);
router.post('/logout', authController.logoutUser);

router.post('/api/update-avatar', requireLogin, (req, res, next) => {
    upload.avatarUpload.single('avatar')(req, res, (err) => {
        if (err) {
            if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({ success: false, message: 'Image must be 5 MB or smaller' });
            }
            return res.status(400).json({ success: false, message: err.message || 'Invalid image upload' });
        }
        next();
    });
}, authController.updateAvatar);

module.exports = router;
