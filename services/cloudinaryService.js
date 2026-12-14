const cloudinary = require('../config/cloudinary');

function uploadStreamOnce(buffer) {
    return new Promise((resolve, reject) => {
        cloudinary.uploader.upload_stream(
            {
                folder: 'mini-project/posts',
                resource_type: 'image',
                timeout: 120000
            },
            (error, result) => {
                if (error) {
                    return reject(error);
                }
                resolve(result);
            }
        ).end(buffer);
    });
}

function isTransientUploadError(error) {
    if (!error) return false;
    return (
        error.name === 'TimeoutError' ||
        error.http_code === 499 ||
        error.code === 'ECONNRESET' ||
        error.errno === 'ECONNRESET'
    );
}

async function uploadToCloudinary(buffer) {
    try {
        return await uploadStreamOnce(buffer);
    } catch (error) {
        if (!isTransientUploadError(error)) {
            throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return uploadStreamOnce(buffer);
    }
}

async function destroyCloudinaryImage(publicId) {
    if (!publicId) return;
    try {
        await cloudinary.uploader.destroy(publicId);
    } catch (cleanupError) {
        console.error('Image cleanup error:', cleanupError);
    }
}

module.exports = {
    uploadToCloudinary,
    destroyCloudinaryImage
};
