const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const userModel = require('../models/user');
const { uploadToCloudinary, destroyCloudinaryImage } = require('../services/cloudinaryService');

const ALLOWED_AVATAR_MIME_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif'
]);

const JWT_SECRET = process.env.JWT_SECRET;

const getRegisterPage = (req, res) => {
    res.render('register');
};

const registerUser = async (req, res) => {
    try {
        const { username, email, password } = req.body;

        if (
            typeof username !== 'string' ||
            typeof email !== 'string' ||
            typeof password !== 'string' ||
            !username.trim() ||
            !email.trim() ||
            !password
        ) {
            return res.status(400).json({
                success: false,
                message: "All fields are required",
            });
        }
        const normalizedEmail = email.trim().toLowerCase();

        const existingUser = await userModel.findOne({
            email: normalizedEmail,
        });
        if (existingUser) {
            return res.status(409).json({
                success: false,
                message: "Username or email already registered",
            });
        }

        const salt = await bcrypt.genSalt(12);
        const hashedPassword = await bcrypt.hash(password, salt);

        const user = await userModel.create({
            username: username.trim(),
            email: email.trim().toLowerCase(),
            password: hashedPassword,
        });

        const token = jwt.sign(
            { id: user._id },
            JWT_SECRET,
            { expiresIn: "7d" }
        );

        return res.cookie("token", token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            sameSite: "lax",
            maxAge: 7 * 24 * 60 * 60 * 1000,
        }).status(201).json({
            success: true,
            message: "User registered successfully",
        });

    } catch (error) {
        console.error("Register error:", error);

        if (error.code === 11000) {
            return res.status(409).json({
                success: false,
                message: "Username or email already registered",
            });
        }

        return res.status(500).json({
            success: false,
            message: "Internal server error",
        });
    }
};

const getLoginPage = (req, res) => {
    res.render('login');
};

const loginUser = async (req, res) => {
    try {
        const { email, password } = req.body;

        if (
            typeof email !== 'string' ||
            typeof password !== 'string' ||
            !email.trim() ||
            !password
        ) {
            return res.status(400).json({
                success: false,
                message: 'Email and password are required'
            });
        }

        const user = await userModel.findOne({
            email: email.trim().toLowerCase()
        }).select('+password');

        if (!user || typeof user.password !== 'string' || !user.password) {
            return res.status(401).json({
                success: false,
                message: 'Invalid email or password'
            });
        }

        const isMatch = await bcrypt.compare(
            password,
            user.password
        );

        if (!isMatch) {
            return res.status(401).json({
                success: false,
                message: 'Invalid email or password'
            });
        }

        const token = jwt.sign(
            { id: user._id },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        return res.cookie('token', token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax',
            maxAge: 7 * 24 * 60 * 60 * 1000
        }).redirect('/');

    } catch (error) {
        console.error('Login error:', error);

        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

const logoutUser = (req, res) => {
    try {
        res.clearCookie('token', {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'lax'
        });
        return res.redirect('/');
    } catch (error) {
        console.error('Logout error:', error);

        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

const updateAvatar = async (req, res) => {
    try {
        if (!req.id) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }

        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ success: false, message: 'No image file provided' });
        }

        if (!ALLOWED_AVATAR_MIME_TYPES.has(req.file.mimetype)) {
            return res.status(400).json({
                success: false,
                message: 'Only JPG, PNG, WEBP and GIF images are allowed'
            });
        }

        const user = await userModel.findById(req.id).select('profileImagePublicId').lean();
        if (!user) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const oldPublicId = user.profileImagePublicId || '';

        let processedBuffer;
        try {
            processedBuffer = await sharp(req.file.buffer)
                .rotate()
                .resize(400, 400, { fit: 'cover' })
                .webp({ quality: 82 })
                .toBuffer();
        } catch (sharpErr) {
            return res.status(400).json({ success: false, message: 'Invalid or corrupt image file' });
        }

        let uploadResult;
        try {
            uploadResult = await uploadToCloudinary(processedBuffer, 'mini-project/avatars');
        } catch (uploadErr) {
            console.error('Avatar Cloudinary upload error:', uploadErr);
            return res.status(502).json({ success: false, message: 'Failed to upload image' });
        }

        const newUrl = uploadResult?.secure_url || uploadResult?.url;
        const newPublicId = uploadResult?.public_id;
        if (!newUrl || !newPublicId) {
            if (newPublicId) {
                await destroyCloudinaryImage(newPublicId);
            }
            return res.status(502).json({ success: false, message: 'Failed to upload image' });
        }

        try {
            const updatedUser = await userModel.findByIdAndUpdate(
                req.id,
                { profileImage: newUrl, profileImagePublicId: newPublicId },
                { returnDocument: 'after' }
            );
            if (!updatedUser) {
                await destroyCloudinaryImage(newPublicId);
                return res.status(500).json({ success: false, message: 'Failed to update profile image' });
            }
        } catch (dbErr) {
            console.error('Avatar DB update error:', dbErr);
            await destroyCloudinaryImage(newPublicId);
            return res.status(500).json({ success: false, message: 'Failed to update profile image' });
        }

        if (oldPublicId && oldPublicId !== newPublicId) {
            try {
                await destroyCloudinaryImage(oldPublicId);
            } catch (cleanupErr) {
                console.error('Old avatar cleanup error:', cleanupErr);
            }
        }

        return res.status(200).json({ success: true, profileImage: newUrl });
    } catch (error) {
        console.error('Update avatar error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error' });
    }
};

module.exports = {
    getRegisterPage,
    registerUser,
    getLoginPage,
    loginUser,
    logoutUser,
    updateAvatar
};
