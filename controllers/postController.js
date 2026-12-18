const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const sharp = require('sharp');
const { GoogleGenAI } = require('@google/genai');
const PostModel = require('../models/post');
const UserModel = require('../models/user');
const PendingUploadModel = require('../models/PendingUpload');
const { uploadToCloudinary, destroyCloudinaryImage } = require('../services/cloudinaryService');

let cachedFileTypeFromBuffer = null;
async function detectFileType(buffer) {
    if (!cachedFileTypeFromBuffer) {
        ({ fileTypeFromBuffer: cachedFileTypeFromBuffer } = await import('file-type'));
    }
    return cachedFileTypeFromBuffer(buffer);
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

function isQuotaOrTokenError(err) {
    if (!err) return false;
    if (err.status === 429 || err.statusCode === 429) return true;
    const msg = [err.message, err.statusText, typeof err === 'string' ? err : '']
        .filter(Boolean)
        .join(' ');
    return /quota|resource_exhausted|token|rate.?limit/i.test(msg);
}

const generateCaptionWithFallback = async (imageBuffer) => {
    const models = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
    const prompt = 'Generate 1 short, catchy social media caption (max 15-20 words, plain text, no hashtag spam).';
    const inlineData = {
        data: imageBuffer.toString('base64'),
        mimeType: 'image/webp'
    };

    let lastError = null;
    for (const model of models) {
        try {
            const config = {
                maxOutputTokens: 45
            };
            if (model === 'gemini-3.8-flash') {
                config.thinkingConfig = {
                    thinkingBudget: 0
                };
            }
            let timeoutId;
            const timeoutPromise = new Promise((_, reject) => {
                timeoutId = setTimeout(() => {
                    const timeoutErr = new Error(`Gemini request timed out for ${model}`);
                    timeoutErr.status = 504;
                    timeoutErr.code = 'CAPTION_TIMEOUT';
                    reject(timeoutErr);
                }, 12000);
            });
            const response = await Promise.race([
                ai.models.generateContent({
                    model,
                    contents: [
                        { inlineData },
                        prompt
                    ],
                    config
                }),
                timeoutPromise
            ]).finally(() => {
                clearTimeout(timeoutId);
            });
            const text = response?.text?.trim();
            if (text) {
                return text;
            }
        } catch (err) {
            lastError = err;
            console.warn(`Gemini model ${model} failed, attempting next fallback:`, err.message || err);
        }
    }
    throw lastError || new Error('Caption generation failed');
};

const getFeed = async (req, res) => {
    try {
        const currentUserId = req.id ? String(req.id) : null;
        const isValidUserId = Boolean(req.id && mongoose.Types.ObjectId.isValid(req.id));
        const myPostsPromise = isValidUserId
            ? PostModel.find({ username: req.id })
                .sort({ date: -1 })
                .populate('username', 'username')
                .lean()
            : Promise.resolve([]);

        const allPostsPromise = PostModel.find()
            .sort({ date: -1 })
            .populate('username', 'username')
            .limit(50)
            .lean();

        const currentUserPromise = isValidUserId
            ? UserModel.findById(req.id).select('username email profileImage').lean()
            : Promise.resolve(null);

        const [myPosts, allPosts, currentUser] = await Promise.all([
            myPostsPromise,
            allPostsPromise,
            currentUserPromise
        ]);
        const activeView = req.query.view === 'my-posts' ? 'my-posts' : 'universe';

        res.render('home', {
            myPosts,
            allPosts,
            currentUserId,
            currentUser,
            activeView
        });

    } catch (error) {
        console.error('Feed error:', error);
        res.status(500).send('Unable to load posts');
    }
};

const getCreatePostPage = async (req, res) => {
    try {
        if (req.id) {
            const leftovers = await PendingUploadModel.find({ userId: req.id }).lean();
            if (leftovers.length > 0) {
                await Promise.all(
                    leftovers.map(async (item) => {
                        const isReferenced = await PostModel.exists({ publicId: item.publicId });
                        if (!isReferenced) {
                            await destroyCloudinaryImage(item.publicId);
                        }
                        untrackPendingUpload(req.id, item.publicId);
                    })
                );
                await PendingUploadModel.deleteMany({ userId: req.id });
            }
        }
    } catch (err) {
        console.error('PendingUpload cleanup error on GET /post:', err);
    }
    res.render('post');
};

const TEMP_CHUNKS_ROOT = path.join(__dirname, '..', 'temp_chunks');
const VALID_UPLOAD_ID = /^[a-zA-Z0-9_-]{1,100}$/;
const MAX_CHUNKS = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const CHUNK_TTL_MS = 15 * 60 * 1000;

// Track unpublished Cloudinary publicIds per userId so users can only delete their own pending uploads
const pendingUploads = new Map();

function trackPendingUpload(userId, publicId) {
    if (!userId || !publicId) return;
    const key = String(userId);
    if (!pendingUploads.has(key)) {
        pendingUploads.set(key, new Set());
    }
    pendingUploads.get(key).add(publicId);
}

function untrackPendingUpload(userId, publicId) {
    if (!userId || !publicId) return;
    const key = String(userId);
    const set = pendingUploads.get(key);
    if (set) {
        set.delete(publicId);
        if (set.size === 0) {
            pendingUploads.delete(key);
        }
    }
}

function isPendingUploadOwnedBy(userId, publicId) {
    if (!userId || !publicId) return false;
    const set = pendingUploads.get(String(userId));
    return Boolean(set && set.has(publicId));
}

async function cleanupStaleTempChunks() {
    const cutoff = Date.now() - CHUNK_TTL_MS;
    let entries;
    try {
        entries = await fs.promises.readdir(TEMP_CHUNKS_ROOT, { withFileTypes: true });
    } catch (err) {
        if (err.code === 'ENOENT') return;
        throw err;
    }

    for (const entry of entries) {
        const entryPath = path.join(TEMP_CHUNKS_ROOT, entry.name);
        if (entry.isDirectory()) {
            const subEntries = await fs.promises.readdir(entryPath, { withFileTypes: true }).catch(() => []);
            for (const subEntry of subEntries) {
                const subPath = path.join(entryPath, subEntry.name);
                const stat = await fs.promises.stat(subPath).catch(() => null);
                if (stat && stat.mtimeMs < cutoff) {
                    await fs.promises.rm(subPath, { recursive: true, force: true }).catch(() => {});
                }
            }
            if (entry.name !== '_tmp') {
                const remaining = await fs.promises.readdir(entryPath).catch(() => []);
                const stat = await fs.promises.stat(entryPath).catch(() => null);
                if (remaining.length === 0 && stat && stat.mtimeMs < cutoff) {
                    await fs.promises.rmdir(entryPath).catch(() => {});
                }
            }
            continue;
        }

        const stat = await fs.promises.stat(entryPath).catch(() => null);
        if (stat && stat.mtimeMs < cutoff) {
            await fs.promises.rm(entryPath, { recursive: true, force: true }).catch(() => {});
        }
    }
}

cleanupStaleTempChunks().catch((err) => {
    console.error('Startup temp_chunks cleanup error:', err);
});
setInterval(() => {
    cleanupStaleTempChunks().catch((err) => {
        console.error('Periodic temp_chunks cleanup error:', err);
    });
}, CHUNK_TTL_MS).unref();

const uploadChunk = async (req, res) => {
    try {
        if (!req.file || !req.file.path) {
            return res.status(400).json({ error: 'No chunk file provided' });
        }

        const userId = req.id ? String(req.id) : '';
        if (!userId || !VALID_UPLOAD_ID.test(userId)) {
            await fs.promises.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Invalid user ID' });
        }

        const { uploadId, chunkIndex } = req.body || {};
        if (!uploadId || typeof uploadId !== 'string' || !VALID_UPLOAD_ID.test(uploadId)) {
            await fs.promises.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Invalid uploadId' });
        }

        const parsedIndex = Number(chunkIndex);
        if (!Number.isInteger(parsedIndex) || parsedIndex < 0 || parsedIndex >= MAX_CHUNKS || !/^\d+$/.test(String(chunkIndex))) {
            await fs.promises.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Invalid chunkIndex' });
        }

        const chunkDir = path.join(TEMP_CHUNKS_ROOT, userId, uploadId);
        await fs.promises.mkdir(chunkDir, { recursive: true });

        const targetPath = path.join(chunkDir, `chunk_${parsedIndex}`);
        await fs.promises.rename(req.file.path, targetPath);

        return res.status(200).json({ success: true, chunkIndex: parsedIndex });
    } catch (error) {
        if (req.file && req.file.path) {
            await fs.promises.unlink(req.file.path).catch(() => {});
        }
        console.error('Chunk upload error:', error);
        return res.status(500).json({ error: 'Failed to store chunk' });
    }
};

const mergeAndUploadImage = async (req, res) => {
    let chunkDir = null;
    try {
        const userId = req.id ? String(req.id) : '';
        if (!userId || !VALID_UPLOAD_ID.test(userId)) {
            return res.status(400).json({ error: 'Invalid user ID' });
        }

        const { uploadId, totalChunks, autoCaption } = req.body || {};

        if (!uploadId || typeof uploadId !== 'string' || !VALID_UPLOAD_ID.test(uploadId)) {
            return res.status(400).json({ error: 'Invalid uploadId' });
        }

        const parsedTotal = Number(totalChunks);
        if (!Number.isInteger(parsedTotal) || parsedTotal < 1 || parsedTotal > MAX_CHUNKS) {
            return res.status(400).json({ error: 'Invalid totalChunks' });
        }

        chunkDir = path.join(TEMP_CHUNKS_ROOT, userId, uploadId);

        const chunkPaths = Array.from({ length: parsedTotal }, (_, i) =>
            path.join(chunkDir, `chunk_${i}`)
        );
        let chunkBuffers;
        try {
            chunkBuffers = await Promise.all(
                chunkPaths.map((chunkPath) => fs.promises.readFile(chunkPath))
            );
        } catch (readErr) {
            await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
            chunkDir = null;
            if (readErr.code === 'ENOENT') {
                return res.status(400).json({ error: 'Missing one or more upload chunks' });
            }
            throw readErr;
        }
        const mergedBuffer = Buffer.concat(chunkBuffers);

        await fs.promises.rm(chunkDir, { recursive: true, force: true });
        chunkDir = null;

        if (!mergedBuffer.length || mergedBuffer.length > MAX_FILE_BYTES) {
            return res.status(400).json({ error: 'Uploaded image is empty or exceeds 10 MB limit' });
        }

        const detectedType = await detectFileType(mergedBuffer);
        if (!detectedType || !ALLOWED_MIME_TYPES.has(detectedType.mime)) {
            return res.status(400).json({ error: 'Only JPG, PNG and WEBP images are allowed' });
        }

        let compressedBuffer;
        try {
            compressedBuffer = await sharp(mergedBuffer)
                .rotate()
                .resize({ width: 1200, height: 2400, fit: 'inside', withoutEnlargement: true })
                .webp({ quality: 82 })
                .toBuffer();
        } catch (sharpErr) {
            return res.status(400).json({ error: 'Invalid or corrupt image file' });
        }

        if (compressedBuffer.length > MAX_FILE_BYTES) {
            return res.status(400).json({ error: 'Processed image exceeds 10 MB limit' });
        }

        const shouldAutoCaption = autoCaption === 'true' || autoCaption === true;

        let uploadResult;
        let caption = "";
        let captionError = null;

        if (shouldAutoCaption) {
            const geminiBufferPromise = sharp(mergedBuffer)
                .rotate()
                .resize({ width: 384, withoutEnlargement: true })
                .webp({ quality: 65 })
                .toBuffer();

            const [cloudinaryRes, captionRes] = await Promise.all([
                uploadToCloudinary(compressedBuffer),
                geminiBufferPromise.then(buf => generateCaptionWithFallback(buf)).catch(err => {
                    console.error('Gemini auto-caption error in mergeAndUploadImage:', err);
                    const isTokenOut = isQuotaOrTokenError(err);
                    captionError = {
                        status: isTokenOut ? 429 : 502,
                        message: 'Caption failed',
                        detail: isTokenOut ? 'There is no token' : 'Generation failed'
                    };
                    return "";
                })
            ]);

            uploadResult = cloudinaryRes;
            caption = captionRes || "";
        } else {
            uploadResult = await uploadToCloudinary(compressedBuffer);
        }

        if (req.aborted || res.destroyed) {
            if (uploadResult && uploadResult.public_id) {
                await destroyCloudinaryImage(uploadResult.public_id);
            }
            return;
        }

        trackPendingUpload(req.id, uploadResult.public_id);
        await PendingUploadModel.create({ userId: req.id, publicId: uploadResult.public_id });

        return res.status(200).json({
            imageUrl: uploadResult.secure_url || uploadResult.url,
            publicId: uploadResult.public_id,
            caption,
            ...(captionError ? { captionError } : {})
        });
    } catch (error) {
        if (chunkDir) {
            await fs.promises.rm(chunkDir, { recursive: true, force: true }).catch(() => {});
        }
        console.error('Merge and upload error:', error);
        return res.status(500).json({ error: 'Failed to process and upload image' });
    }
};

const uploadImage = async (req, res) => {
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ error: 'No image file provided' });
        }

        const compressedBuffer = await sharp(req.file.buffer)
            .rotate()
            .resize({ width: 1200, height: 2400, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 82 })
            .toBuffer();

        const shouldAutoCaption = req.body && req.body.autoCaption === 'true';

        let uploadResult;
        let caption = "";
        let captionError = null;

        if (shouldAutoCaption) {
            const geminiBufferPromise = sharp(req.file.buffer)
                .rotate()
                .resize({ width: 384, withoutEnlargement: true })
                .webp({ quality: 65 })
                .toBuffer();

            const [cloudinaryRes, captionRes] = await Promise.all([
                uploadToCloudinary(compressedBuffer),
                geminiBufferPromise.then(buf => generateCaptionWithFallback(buf)).catch(err => {
                    console.error('Gemini auto-caption error in uploadImage:', err);
                    const isTokenOut = isQuotaOrTokenError(err);
                    captionError = {
                        status: isTokenOut ? 429 : 502,
                        message: 'Caption failed',
                        detail: isTokenOut ? 'There is no token' : 'Generation failed'
                    };
                    return "";
                })
            ]);

            uploadResult = cloudinaryRes;
            caption = captionRes || "";
        } else {
            uploadResult = await uploadToCloudinary(compressedBuffer);
        }

        if (req.aborted || res.destroyed) {
            if (uploadResult && uploadResult.public_id) {
                await destroyCloudinaryImage(uploadResult.public_id);
            }
            return;
        }

        trackPendingUpload(req.id, uploadResult.public_id);
        await PendingUploadModel.create({ userId: req.id, publicId: uploadResult.public_id });

        return res.status(200).json({
            imageUrl: uploadResult.secure_url || uploadResult.url,
            publicId: uploadResult.public_id,
            caption,
            ...(captionError ? { captionError } : {})
        });
    } catch (error) {
        console.error('Image upload error:', error);
        return res.status(500).json({ error: 'Failed to process and upload image' });
    }
};

const generateCaption = async (req, res) => {
    try {
        const imageUrl = req.body?.imageUrl;
        if (!imageUrl || typeof imageUrl !== 'string') {
            return res.status(400).json({ error: 'Image URL is required' });
        }

        let parsedUrl;
        try {
            parsedUrl = new URL(imageUrl);
        } catch {
            return res.status(400).json({ error: 'Invalid image URL' });
        }

        const expectedCloudName = process.env.CLOUDINARY_CLOUD_NAME || 'ldlvptw2';
        if (
            parsedUrl.protocol !== 'https:' ||
            parsedUrl.hostname !== 'res.cloudinary.com' ||
            !parsedUrl.pathname.startsWith(`/${expectedCloudName}/`)
        ) {
            return res.status(400).json({ error: 'Invalid image URL' });
        }

        const imgResponse = await fetch(imageUrl, { signal: AbortSignal.timeout(10000) });
        if (!imgResponse.ok) {
            return res.status(400).json({ error: 'Unable to fetch image from URL' });
        }

        const arrayBuf = await imgResponse.arrayBuffer();
        const geminiBuffer = await sharp(Buffer.from(arrayBuf))
            .rotate()
            .resize({ width: 384, withoutEnlargement: true })
            .webp({ quality: 65 })
            .toBuffer();

        const caption = await generateCaptionWithFallback(geminiBuffer);
        return res.status(200).json({ success: true, caption });
    } catch (error) {
        console.error('Generate caption error:', error);
        const isTokenOut = isQuotaOrTokenError(error);
        return res.status(isTokenOut ? 429 : 502).json({
            success: false,
            message: 'Caption failed',
            detail: isTokenOut ? 'There is no token' : 'Generation failed'
        });
    }
};

const deleteImage = async (req, res) => {
    try {
        let publicId = req.body?.publicId || req.query?.publicId;
        if (!publicId && typeof req.body === 'string') {
            try {
                const parsed = JSON.parse(req.body);
                publicId = parsed.publicId;
            } catch (e) {}
        }

        if (!publicId || typeof publicId !== 'string' || !publicId.startsWith('mini-project/posts/')) {
            return res.status(400).json({ error: 'Invalid publicId' });
        }

        const isOwned = isPendingUploadOwnedBy(req.id, publicId) ||
            Boolean(await PendingUploadModel.exists({ userId: req.id, publicId }));
        if (!isOwned) {
            return res.status(403).json({ error: 'Unauthorized to delete this image' });
        }

        const isReferenced = await PostModel.exists({ publicId });
        if (isReferenced) {
            return res.status(409).json({ error: 'Cannot delete image referenced by an existing post' });
        }

        await destroyCloudinaryImage(publicId);
        untrackPendingUpload(req.id, publicId);
        await PendingUploadModel.deleteOne({ publicId });

        return res.status(200).json({ success: true });
    } catch (error) {
        console.error('Delete image error:', error);
        return res.status(500).json({ error: 'Failed to delete image' });
    }
};

const createPost = async (req, res) => {
    const isJson = Boolean(req.headers.accept?.includes('application/json') || req.is('application/json'));
    try {
        const content = req.body.content;
        const autoCaption = req.body?.autoCaption === 'true' || req.body?.autoCaption === true;

        if (autoCaption && (typeof content !== 'string' || !content.trim())) {
            if (isJson) {
                return res.status(400).json({ error: 'Caption is required when auto-caption is enabled' });
            }
            return res.status(400).send('Caption is required when auto-caption is enabled');
        }

        // Validate post content
        if (
            typeof content !== 'string' ||
            !content.trim() ||
            content.trim().length > 2000
        ) {
            if (isJson) {
                return res.status(400).json({ error: 'Invalid post content' });
            }
            return res.status(400).send('Invalid post content');
        }

        const imageUrl = req.body.imageUrl || null;
        const publicId = req.body.publicId || null;

        if (publicId || imageUrl) {
            if (!publicId || typeof publicId !== 'string' || !publicId.startsWith('mini-project/posts/')) {
                return isJson
                    ? res.status(400).json({ error: 'Invalid publicId' })
                    : res.status(400).send('Invalid publicId');
            }

            const isOwned = isPendingUploadOwnedBy(req.id, publicId) ||
                Boolean(await PendingUploadModel.exists({ userId: req.id, publicId }));
            if (!isOwned) {
                return isJson
                    ? res.status(403).json({ error: 'Unauthorized to use this image' })
                    : res.status(403).send('Unauthorized to use this image');
            }

            let parsedImageUrl;
            try {
                if (typeof imageUrl !== 'string') {
                    throw new Error('Missing imageUrl');
                }
                parsedImageUrl = new URL(imageUrl);
            } catch {
                return isJson
                    ? res.status(400).json({ error: 'Invalid imageUrl' })
                    : res.status(400).send('Invalid imageUrl');
            }

            if (
                parsedImageUrl.protocol !== 'https:' ||
                parsedImageUrl.hostname !== 'res.cloudinary.com' ||
                !parsedImageUrl.pathname.includes(publicId)
            ) {
                return isJson
                    ? res.status(400).json({ error: 'Invalid imageUrl' })
                    : res.status(400).send('Invalid imageUrl');
            }
        }

        // Save post details in MongoDB
        if (req.aborted || res.destroyed) return;
        const createdPost = await PostModel.create({
            content: content.trim(),
            username: [req.id],
            imageUrl: imageUrl || null,
            publicId: publicId || null
        });

        await UserModel.findByIdAndUpdate(req.id, {
            $push: { post: createdPost._id }
        });

        if (publicId) {
            untrackPendingUpload(req.id, publicId);
            await PendingUploadModel.deleteOne({ publicId });
        }

        if (isJson) {
            return res.status(200).json({ redirectUrl: '/' });
        }
        return res.redirect(303, '/');

    } catch (error) {
        console.error('Post creation error:', error);
        if (isJson) {
            return res.status(500).json({ error: 'Unable to create post' });
        }
        return res.status(500).send('Unable to create post');
    }
};

function extractCloudinaryPublicId(imageUrl) {
    if (!imageUrl || typeof imageUrl !== 'string') return null;

    const cleanUrl = imageUrl.split('?')[0].split('#')[0].trim();
    const marker = 'mini-project/posts/';
    const idx = cleanUrl.indexOf(marker);
    if (idx === -1) return null;

    const afterMarker = cleanUrl.slice(idx);
    const cleanId = afterMarker.replace(/\.[a-z0-9]+$/i, '');
    return cleanId.startsWith(marker) && cleanId.length > marker.length ? cleanId : null;
}

const deletePost = async (req, res) => {
    const isJson = Boolean(req.headers.accept?.includes('application/json') || req.is('application/json'));
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return isJson
                ? res.status(400).json({ error: 'Invalid post ID' })
                : res.status(400).send('Invalid post ID');
        }

        const post = await PostModel.findById(id);
        if (!post) {
            return isJson
                ? res.status(404).json({ error: 'Post not found' })
                : res.status(404).send('Post not found');
        }

        const isOwner =
            (Array.isArray(post.username) && post.username.some((ownerId) => String(ownerId) === String(req.id))) ||
            (post.user && String(post.user) === String(req.id));
        if (!isOwner) {
            return isJson
                ? res.status(403).json({ error: 'Forbidden' })
                : res.status(403).send('Forbidden');
        }

        const targetPublicId = post.publicId || extractCloudinaryPublicId(post.imageUrl);
        if (targetPublicId) {
            try {
                await destroyCloudinaryImage(targetPublicId);
                untrackPendingUpload(req.id, targetPublicId);
            } catch (cloudinaryErr) {
                console.error('Cloudinary cleanup error during deletePost:', cloudinaryErr);
            }
        }

        await PostModel.findByIdAndDelete(post._id);
        await UserModel.updateMany({ post: post._id }, { $pull: { post: post._id } });

        if (isJson) {
            return res.status(200).json({ success: true, deletedId: String(post._id) });
        }
        return res.redirect(303, '/');
    } catch (error) {
        console.error('Delete post error:', error);
        if (isJson) {
            return res.status(500).json({ error: 'Unable to delete post' });
        }
        return res.status(500).send('Unable to delete post');
    }
};

module.exports = {
    getFeed,
    getCreatePostPage,
    getPostPage: getCreatePostPage,
    uploadImage,
    uploadChunk,
    mergeAndUploadImage,
    generateCaption,
    deleteImage,
    createPost,
    deletePost,
    destroyCloudinaryImage,
    extractCloudinaryPublicId
};
