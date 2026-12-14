const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const router = express.Router();
const upload = require('../config/multer');
const { requireLogin } = require('../middlewares/authMiddleware');
const postController = require('../controllers/postController');

const chunkUpload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => {
            const tmpDir = path.join(__dirname, '..', 'temp_chunks', '_tmp');
            fs.mkdirSync(tmpDir, { recursive: true });
            cb(null, tmpDir);
        },
        filename: (req, file, cb) => {
            cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}`);
        }
    }),
    limits: {
        fileSize: 2 * 1024 * 1024,
        files: 1
    }
});

router.get('/post', requireLogin, postController.getCreatePostPage);
router.post('/posts', requireLogin, express.json(), express.urlencoded({ extended: true }), upload.none(), postController.createPost);
router.delete('/posts/:id', requireLogin, postController.deletePost);
router.post('/posts/:id/delete', requireLogin, postController.deletePost);

router.post('/api/generate-caption',
    requireLogin,
    express.json(),
    express.urlencoded({ extended: true }),
    postController.generateCaption
);

router.post('/api/upload-chunk', requireLogin, (req, res, next) => {
    chunkUpload.single('chunk')(req, res, (err) => {
        if (err) {
            return res.status(400).json({ error: err.message });
        }
        next();
    });
}, postController.uploadChunk);

router.post('/api/merge-chunks',
    requireLogin,
    express.json(),
    express.urlencoded({ extended: true }),
    postController.mergeAndUploadImage
);

router.post('/api/upload-image', requireLogin, (req, res, next) => {
    upload.single('image')(req, res, (err) => {
        if (err) {
            return res.status(400).json({ error: err.message });
        }
        next();
    });
}, postController.uploadImage);

router.post('/api/delete-image',
    requireLogin,
    express.json(),
    express.urlencoded({ extended: true }),
    express.text({ type: ['text/*', 'application/json'] }),
    (req, res, next) => {
        upload.none()(req, res, () => {
            next();
        });
    },
    postController.deleteImage
);

module.exports = router;
