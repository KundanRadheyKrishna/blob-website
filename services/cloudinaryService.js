const cloudinary = require('../config/cloudinary');

function uploadStreamOnce(buffer, folder = 'mini-project/posts') {
    return new Promise((resolve, reject) => {
        cloudinary.uploader.upload_stream(
            {
                folder,
                resource_type: 'image',
                timeout: 25000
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

async function uploadToCloudinary(buffer, folder = 'mini-project/posts') {
    try {
        return await uploadStreamOnce(buffer, folder);
    } catch (error) {
        if (!isTransientUploadError(error)) {
            throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return uploadStreamOnce(buffer, folder);
    }
}

async function destroyCloudinaryImage(publicId) {
    if (!publicId || typeof publicId !== 'string') return null;

    const cleanId = publicId.trim().replace(/\.[a-z0-9]+$/i, '');
    if (!cleanId.startsWith('mini-project/posts/') && !cleanId.startsWith('mini-project/avatars/')) {
        return null;
    }

    try {
        const result = await cloudinary.uploader.destroy(cleanId, {
            resource_type: 'image',
            invalidate: true
        });
        if (result && result.result !== 'ok' && result.result !== 'not found') {
            console.warn('Unexpected Cloudinary destroy response:', { publicId: cleanId, result });
        }
        return result;
    } catch (cleanupError) {
        console.error('Image cleanup error:', cleanupError);
        return null;
    }
}

module.exports = {
    uploadToCloudinary,
    destroyCloudinaryImage
};
