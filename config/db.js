const mongoose = require('mongoose');

const connectDB = async () => {
    try {
        mongoose.set('sanitizeFilter', true);
        await mongoose.connect(process.env.MONGO_URI);
        console.log("MongoDB Connected");
    } catch (err) {
        console.log("MongoDB Error:", err);
    }
};

module.exports = connectDB;
