const dns = require('node:dns');
dns.setDefaultResultOrder('ipv4first');

require('dotenv').config();
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const connectDB = require('./config/db');
const { attachUser } = require('./middlewares/authMiddleware');

const indexRoutes = require('./routes/indexRoutes');
const authRoutes = require('./routes/authRoutes');
const postRoutes = require('./routes/postRoutes');

const app = express();

// Security Headers (Helmet + CSP)
app.use(
    helmet({
        contentSecurityPolicy: {
            directives: {
                upgradeInsecureRequests: process.env.NODE_ENV === 'production' ? [] : null,
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com"],
                styleSrc: ["'self'", "'unsafe-inline'"],
                imgSrc: ["'self'", "data:", "blob:", "https://res.cloudinary.com"],
                connectSrc: ["'self'", "data:", "blob:", "https://res.cloudinary.com"],
            },
        },
    })
);

// Rate Limiters
const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many authentication attempts, please try again later.' }
});

const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' }
});

// Connect to MongoDB
connectDB();

// View Engine & Static Assets
app.use(express.static(path.join(__dirname, 'public')));
app.set('view engine', 'ejs');

// Body Parsing & Cookies
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
app.use(cookieParser());

// Global Auth Context Middleware
app.use(attachUser);

// Rate Limiting on Auth, Merge & AI Caption Routes
app.post(['/login', '/register'], authLimiter);
app.post(['/api/merge-chunks', '/api/generate-caption'], apiLimiter);

// Route Mounting
app.use('/', indexRoutes);
app.use('/', authRoutes);
app.use('/', postRoutes);

// Global Error Handler
app.use((err, req, res, next) => {
    console.error('Unhandled error:', err);
    const status = err.status || err.statusCode || 500;
    const isProd = process.env.NODE_ENV === 'production';
    const message = isProd ? 'Internal server error' : (err.message || 'Internal server error');
    if (req.originalUrl?.startsWith('/api') || req.headers.accept?.includes('application/json') || req.is('application/json')) {
        return res.status(status).json({
            error: message,
            ...(isProd ? {} : { stack: err.stack })
        });
    }
    return res.status(status).send(message);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
