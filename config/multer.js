const multer = require('multer');

const storage = multer.memoryStorage();

function createImageUpload(allowedTypes, errorMessage) {
    return multer({
        storage: storage,
        limits: {
            fileSize: 5 * 1024 * 1024,
            files: 1
        },
        fileFilter: (req, file, cb) => {
            if (allowedTypes.includes(file.mimetype)) {
                cb(null, true);
            } else {
                cb(new Error(errorMessage));
            }
        }
    });
}

const upload = createImageUpload(
    ['image/jpeg', 'image/png', 'image/webp'],
    'Only JPG, PNG and WEBP images are allowed'
);

upload.avatarUpload = createImageUpload(
    ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
    'Only JPG, PNG, WEBP and GIF images are allowed'
);

module.exports = upload;
