const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./dbPromise');
const axios = require("axios");
const { verifyToken } = require('./systemFunctions');
const redisClient = require('./services/redis');
const crypto = require('crypto');

const router = express.Router();

// ---------------------------------------------------------------------------
// Password security helpers
// ---------------------------------------------------------------------------

// Forgot-password codes live in Redis (not the users table) so they expire
// on their own and can only be guessed a few times.
const OTP_TTL_SECONDS = 5 * 60;
const OTP_MAX_ATTEMPTS = 5;
const otpKey = (phone) => `password_reset_otp:${String(phone).trim()}`;

function clientIp(req) {
    return (req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || '').replace('::ffff:', '');
}

// Write a password event to local_logs. `actor` is the user who did it (null
// for the forgot-password flow, where the account owner is the actor).
// A logging failure must never block the password change itself.
async function logPasswordEvent(req, { actorId, targetId, description }) {
    try {
        const [rows] = await db.execute(
            'SELECT id, name, user_type, company_id, company_username FROM users WHERE id = ?',
            [actorId || targetId]
        );
        const actor = rows[0] || {};
        await db.execute(
            `INSERT INTO local_logs
             (user_type, ip_address, description, company_id, company_username, user_id, name, router_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
            [
                actor.user_type || null,
                clientIp(req),
                description,
                actor.company_id || null,
                actor.company_username || null,
                actor.id || null,
                actor.name || null,
            ]
        );
    } catch (err) {
        console.error('Failed to write password log:', err.message);
    }
}

async function describeUser(userId) {
    const [rows] = await db.execute('SELECT id, name, email, user_type FROM users WHERE id = ?', [userId]);
    const u = rows[0];
    return u ? `${u.name} (${u.email}, ${u.user_type}, ID ${u.id})` : `user ID ${userId}`;
}

// Route to verify token and check expiration
router.get('/verify-token', (req, res) => {
    const token = req.headers['authorization'];

    if (!token) {
        return res.status(403).json({ message: 'No token provided' });
    }

    // Extract the token from the 'Authorization' header
    const bearerToken = token.split(' ')[1];  // Assuming the token is prefixed with 'Bearer'

    jwt.verify(bearerToken, process.env.JWT_SECRET, (err, decoded) => {
        if (err) {
            return res.status(500).json({ message: 'Failed to authenticate token' });
        }

        // Calculate the remaining time until token expiration
        const now = Math.floor(Date.now() / 1000);  // Current time in seconds
        const expiresIn = decoded.exp - now;  // Remaining seconds until expiration

        res.json({
            message: 'Token is valid',
            userId: decoded.id,
            expiresIn: expiresIn,  // Time in seconds until the token expires
            expiresAt: new Date(decoded.exp * 1000).toISOString()  // Expiration time in ISO format
        });
    });
});

// Test Route
router.get('/message', (req, res) => {
    res.send('Hello, this is your message!');
});

function generateRandomNumber() {
  return Math.floor(Math.random() * 100) + 1;
}

// Helper function to generate a unique username
const generateUniqueUsername = async (company_name, maxRetries = 10) => {
    const baseUsername = `@${company_name.toLowerCase().replace(/\s+/g, '')}`;
    let username = baseUsername;
    let attempts = 0;

    while (attempts < maxRetries) {
        const [result] = await db.execute('SELECT COUNT(*) AS count FROM companies WHERE username = ?', [username]);
        if (result[0].count === 0) return username;
        username = `${baseUsername}${generateRandomNumber()}`;
        attempts++;
    }
    throw new Error('Unable to generate unique username after maximum retries');
};

// Signup route
router.post('/signup', async (req, res) => {
    let connection; // Declare connection variable for transaction
    
    try {
        const { name, email, phone, password, company_name } = req.body;

        // Input validation
        if (!name || !email || !phone || !password || !company_name) {
            return res.status(400).json({ message: 'All fields are required' });
        }
        if (password.length < 8) {
            return res.status(400).json({ message: 'Password must be at least 8 characters long' });
        }

        // Get a connection from the pool
        connection = await db.getConnection();
        
        // Begin transaction
        await connection.beginTransaction();

        // Check if user already exists
        const [existingUsers] = await connection.execute('SELECT * FROM users WHERE email = ?', [email]);
        if (existingUsers.length > 0) {
            await connection.rollback();
            return res.status(400).json({ message: 'Email already in use' });
        }

        const company_username = await generateUniqueUsername(company_name);

        // Insert company into companies table
        // Fetch default values from company with id = 2
        const [defaultCompanyRows] = await connection.execute(
            'SELECT africas_talking_key, africas_talking_username, africas_talking_sender_id, mpesa_initiator_password FROM companies WHERE id = ?',
            [2]
        );

        if (defaultCompanyRows.length === 0) {
            await connection.rollback();
            return res.status(500).json({ message: 'Default company config not found' });
        }

        const defaultCompany = defaultCompanyRows[0];

        // Insert new company using default values from id = 2
        const [companyResult] = await connection.execute(
            `INSERT INTO companies 
                (company_name, username, active, phone_number, logo, address, 
                africas_talking_key, africas_talking_username, africas_talking_sender_id, mpesa_initiator_password)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                company_name,
                company_username,
                0,
                phone,
                'default.png',
                'Nairobi',
                defaultCompany.africas_talking_key,
                defaultCompany.africas_talking_username,
                defaultCompany.africas_talking_sender_id,
                defaultCompany.mpesa_initiator_password
            ]
        );

        const companyId = companyResult.insertId;

        // Hash the password
        const hashedPassword = await bcrypt.hash(password, 8);
        const defaultUserType = 'editor';

        // Insert user into users table using the company ID
        const [userResult] = await connection.execute(
            'INSERT INTO users (name, email, phone, password, user_type, company_id, company_username, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [name, email, phone, hashedPassword, defaultUserType, companyId, company_username, 1]
        );

        const newUserId = userResult.insertId;

        // Create a token with user_type and token_version included
        const token = jwt.sign(
            { id: newUserId, user_type: defaultUserType, company_id: companyId, token_version: 1 },
            process.env.JWT_SECRET,
            { expiresIn: '365d' }
        );

        // Fetch the newly registered user details
        const [userResults] = await connection.execute(
            'SELECT id, name, email, phone, user_type, company_id, company_username, active FROM users WHERE id = ?',
            [newUserId]
        );

        const user = userResults[0];

        // Commit the transaction
        await connection.commit();

        // Respond with user details and token
        res.status(201).json({
            message: 'User registered successfully',
            token,
            user
        });

    } catch (error) {
        console.error('Signup error:', error);
        if (connection) {
            await connection.rollback(); // Rollback if error occurs
        }
        res.status(500).json({ message: 'An error occurred during signup' });
    } finally {
        if (connection) {
            connection.release(); // Release the connection back to the pool
        }
    }
});

// Sign-in route
router.post('/signin', async (req, res) => {
    try {
        const { email, password } = req.body;

        // Check if user exists and is not deleted
        const [results] = await db.execute('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL', [email]);
        
        if (results.length === 0) {
            return res.status(400).json({ message: 'User not found' });
        }

        const user = results[0];

        if (user.active === 0) {
            return res.status(400).json({ message: 'Your account is inactive, contact your Admin.' });
        }

        console.log("User Data: ", user);

        // Check password
        const isPasswordValid = await bcrypt.compare(password, user.password);
        if (!isPasswordValid) {
            return res.status(401).json({ message: 'Invalid password' });
        }

        console.log("JWT Secret Used: ", process.env.JWT_SECRET);

        // Create and return a token with user_type and token_version included
        const token = jwt.sign(
            { id: user.id, user_type: user.user_type, company_id: user.company_id, token_version: user.token_version },
            process.env.JWT_SECRET,
            { expiresIn: '365d' }
        );

        // Remove password from user object before sending the response
        const { password: userPassword, ...userWithoutPassword } = user;

        res.json({
            message: 'Sign-in successful',
            token,
            user: userWithoutPassword,
        });
    } catch (error) {
        console.error('Sign-in error:', error);
        res.status(500).json({ message: 'An error occurred during sign-in' });
    }
});

// Route to get user details
router.get('/user', verifyToken, async (req, res) => {
    try {
        const userId = req.userId;

        const [results] = await db.execute(
            'SELECT id, name, email, phone, user_type, company_id, company_username, active FROM users WHERE id = ?', 
            [userId]
        );

        if (results.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        const user = results[0];
        res.json(user);
    } catch (error) {
        console.error('Error fetching user details:', error);
        res.status(500).json({ message: 'An error occurred while retrieving user details' });
    }
});

// Protected route example
router.get('/protected', verifyToken, (req, res) => {
    res.json({
        message: 'This is a protected route',
        userId: req.userId,
    });
});


// Route to get all users or a specific user by ID, filtered by company_id
router.get('/users/:id?', verifyToken, async (req, res) => {
    const userId = req.params.id;
    const companyId = req.companyId; // Use camelCase consistently

    console.log("Company ID: ", companyId);

    // Check if user is superadmin
    if (req.userType !== 'admin' && req.userType !== 'superadmin') {
        return res.status(403).json({
            message: 'Access denied: Admin or Superadmin privileges required'
        });
    }

    try {
        if (userId) {
            const [result] = await db.execute(
                'SELECT id, name, email, phone, user_type, company_id, company_username, active FROM users WHERE id = ? AND company_id = ? AND deleted_at IS NULL',
                [userId, companyId]
            );

            if (result.length === 0) {
                return res.status(404).json({ message: 'User not found or does not belong to your company' });
            }

            res.json(result[0]);
        } else {
            const [result] = await db.execute(
                'SELECT id, name, email, phone, user_type, company_id, company_username, active FROM users WHERE company_id = ? AND deleted_at IS NULL',
                [companyId]
            );
            
            res.json(result);
        }
    } catch (err) {
        res.status(500).json({ 
            message: 'Database query error', 
            error: err.message 
        });
    }
});

// Route to toggle the active status of a specific user by ID
router.patch('/users/:id/toggle-active', verifyToken, async (req, res) => {
    const userId = req.params.id;
    const companyId = req.companyId; // Extracted from token by verifyToken middleware

    // Check if user is admin
    if (req.userType !== 'admin') {
        return res.status(403).json({ 
            message: 'Access denied: Admin privileges required' 
        });
    }

    try {
        // Step 1: Fetch the user to verify company_id and get current active status
        const [userResult] = await db.execute(
            'SELECT company_id, active FROM users WHERE id = ?',
            [userId]
        );

        if (userResult.length === 0) {
            return res.status(404).json({ 
                message: 'User not found' 
            });
        }

        const user = userResult[0];

        // Step 2: Verify company_id matches
        if (user.company_id !== companyId) {
            return res.status(403).json({ 
                message: 'User does not belong to your company' 
            });
        }

        // Step 3: Toggle the active status
        const newActiveStatus = user.active === 1 ? 0 : 1;

        // Step 4: Update the user's active status and invalidate existing tokens
        await db.execute(
            'UPDATE users SET active = ?, token_version = token_version + 1 WHERE id = ?',
            [newActiveStatus, userId]
        );

        // Step 5: Fetch and return the updated user data
        const [updatedUserResult] = await db.execute(
            'SELECT id, name, email, phone, user_type, company_id, company_username, active FROM users WHERE id = ?',
            [userId]
        );

        res.json({
            message: 'User active status updated successfully',
            user: updatedUserResult[0]
        });

    } catch (err) {
        res.status(500).json({ 
            message: 'Database query error', 
            error: err.message 
        });
    }
});

// Route to edit a user's details
router.patch('/users/:id', verifyToken, async (req, res) => {
    const userId = req.params.id;
    const companyId = req.companyId;

    if (req.userType !== 'admin' && req.userType !== 'superadmin') {
        return res.status(403).json({ message: 'Access denied: Admin privileges required' });
    }

    const { name, email, phone, user_type } = req.body;
    const allowedTypes = ['manager', 'editor', 'admin'];
    if (user_type && !allowedTypes.includes(user_type)) {
        return res.status(400).json({ message: 'Invalid user type' });
    }

    try {
        const [userResult] = await db.execute(
            'SELECT company_id FROM users WHERE id = ? AND deleted_at IS NULL',
            [userId]
        );

        if (userResult.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (req.userType === 'admin' && userResult[0].company_id !== companyId) {
            return res.status(403).json({ message: 'User does not belong to your company' });
        }

        if (email) {
            const [emailCheck] = await db.execute(
                'SELECT id FROM users WHERE email = ? AND id != ?',
                [email, userId]
            );
            if (emailCheck.length > 0) {
                return res.status(400).json({ message: 'Email already in use' });
            }
        }

        await db.execute(
            'UPDATE users SET name = COALESCE(?, name), email = COALESCE(?, email), phone = COALESCE(?, phone), user_type = COALESCE(?, user_type) WHERE id = ?',
            [name || null, email || null, phone || null, user_type || null, userId]
        );

        const [updatedUser] = await db.execute(
            'SELECT id, name, email, phone, user_type, company_id, company_username, active FROM users WHERE id = ?',
            [userId]
        );

        res.json({ message: 'User updated successfully', user: updatedUser[0] });
    } catch (err) {
        res.status(500).json({ message: 'Database query error', error: err.message });
    }
});

// Route to soft delete a user
router.delete('/users/:id', verifyToken, async (req, res) => {
    const userId = req.params.id;
    const companyId = req.companyId;

    if (req.userType !== 'admin' && req.userType !== 'superadmin') {
        return res.status(403).json({ message: 'Access denied: Admin privileges required' });
    }

    if (parseInt(userId) === req.userId) {
        return res.status(400).json({ message: 'You cannot delete your own account' });
    }

    try {
        const [userResult] = await db.execute(
            'SELECT company_id, deleted_at FROM users WHERE id = ?',
            [userId]
        );

        if (userResult.length === 0 || userResult[0].deleted_at !== null) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (req.userType === 'admin' && userResult[0].company_id !== companyId) {
            return res.status(403).json({ message: 'User does not belong to your company' });
        }

        await db.execute(
            'UPDATE users SET deleted_at = NOW(), active = 0, token_version = token_version + 1 WHERE id = ?',
            [userId]
        );

        res.json({ message: 'User deleted successfully' });
    } catch (err) {
        res.status(500).json({ message: 'Database query error', error: err.message });
    }
});

// Route to list soft-deleted users in the company
router.get('/users-deleted', verifyToken, async (req, res) => {
    const companyId = req.companyId;

    if (req.userType !== 'admin' && req.userType !== 'superadmin') {
        return res.status(403).json({ message: 'Access denied: Admin privileges required' });
    }

    try {
        const query = req.userType === 'superadmin'
            ? 'SELECT id, name, email, phone, user_type, company_id, company_username, deleted_at FROM users WHERE deleted_at IS NOT NULL'
            : 'SELECT id, name, email, phone, user_type, company_id, company_username, deleted_at FROM users WHERE deleted_at IS NOT NULL AND company_id = ?';
        const params = req.userType === 'superadmin' ? [] : [companyId];
        const [result] = await db.execute(query, params);
        res.json(result);
    } catch (err) {
        res.status(500).json({ message: 'Database query error', error: err.message });
    }
});

// Route to restore a soft-deleted user
router.post('/users/:id/restore', verifyToken, async (req, res) => {
    const userId = req.params.id;
    const companyId = req.companyId;

    if (req.userType !== 'admin' && req.userType !== 'superadmin') {
        return res.status(403).json({ message: 'Access denied: Admin privileges required' });
    }

    try {
        const [userResult] = await db.execute(
            'SELECT company_id, deleted_at FROM users WHERE id = ?',
            [userId]
        );

        if (userResult.length === 0 || userResult[0].deleted_at === null) {
            return res.status(404).json({ message: 'Deleted user not found' });
        }

        if (req.userType === 'admin' && userResult[0].company_id !== companyId) {
            return res.status(403).json({ message: 'User does not belong to your company' });
        }

        await db.execute(
            'UPDATE users SET deleted_at = NULL, active = 1, token_version = token_version + 1 WHERE id = ?',
            [userId]
        );

        const [restoredUser] = await db.execute(
            'SELECT id, name, email, phone, user_type, company_id, company_username, active FROM users WHERE id = ?',
            [userId]
        );

        res.json({ message: 'User restored successfully', user: restoredUser[0] });
    } catch (err) {
        res.status(500).json({ message: 'Database query error', error: err.message });
    }
});

// Route for admin to reset a user's password
router.post('/users/:id/reset-password', verifyToken, async (req, res) => {
    const userId = req.params.id;
    const companyId = req.companyId;
    const { newPassword } = req.body;

    if (req.userType !== 'admin' && req.userType !== 'superadmin') {
        return res.status(403).json({ message: 'Access denied: Admin privileges required' });
    }

    if (!newPassword || newPassword.length < 8) {
        return res.status(400).json({ message: 'New password must be at least 8 characters long' });
    }

    try {
        const [userResult] = await db.execute(
            'SELECT company_id, user_type FROM users WHERE id = ? AND deleted_at IS NULL',
            [userId]
        );

        if (userResult.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (req.userType === 'admin' && userResult[0].company_id !== companyId) {
            return res.status(403).json({ message: 'User does not belong to your company' });
        }

        // Only a superadmin may reset a superadmin's password.
        if (userResult[0].user_type === 'superadmin' && req.userType !== 'superadmin') {
            return res.status(403).json({ message: "Only a superadmin can reset a superadmin's password" });
        }

        const hashedPassword = await bcrypt.hash(newPassword, 8);
        // Bumping token_version logs the user out of every existing session.
        await db.execute(
            'UPDATE users SET password = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?',
            [hashedPassword, userId]
        );

        const [actorRows] = await db.execute('SELECT name FROM users WHERE id = ?', [req.userId]);
        await logPasswordEvent(req, {
            actorId: req.userId,
            description: `${actorRows[0]?.name || `User ID ${req.userId}`} (${req.userType}) reset the password for ${await describeUser(userId)}`,
        });

        res.json({ message: 'Password reset successfully' });
    } catch (err) {
        res.status(500).json({ message: 'Database query error', error: err.message });
    }
});

const AFRICASTALKING_API_URL = "https://api.africastalking.com/version1/messaging/bulk";
const AFRICASTALKING_API_KEY = "atsk_9cfc317182ef7086d1c0c7c4445f2a95fa4578a005917a45f5b9921539ae0fd1cde536d2";
const AFRICASTALKING_USERNAME = "Swiftnet_sms";
const SENDER_ID = "SwiftKenya";


// POST endpoint for sending OTP
router.post("/send-otp", async (req, res) => {
    const phoneNumber = String(req.body?.phoneNumber || '').trim();

    if (!phoneNumber) {
        return res.status(400).json({ success: false, message: "Phone number is required" });
    }

    try {
        const [rows] = await db.query(
            "SELECT id FROM users WHERE phone = ? AND deleted_at IS NULL",
            [phoneNumber]
        );

        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: "This phone number is not registered" });
        }

        // A reset must target exactly one account.
        if (rows.length > 1) {
            return res.status(409).json({ success: false, message: "Several accounts use this phone number. Please contact support to reset your password." });
        }

        await sendOtp(phoneNumber, rows[0].id, res);
    } catch (error) {
        console.error("Database error:", error);
        return res.status(500).json({ success: false, message: "Database query error" });
    }
});

// Send a forgot-password code by SMS. The code is kept in Redis for
// OTP_TTL_SECONDS and is NEVER returned in the response - only the phone's
// owner can see it.
const sendOtp = async (phoneNumber, userId, res) => {
    const otp = String(crypto.randomInt(100000, 1000000)); // 6-digit code
    const message = `Your OTP is: ${otp}. It expires in 5 minutes.`;

    try {
        await axios.post(
            AFRICASTALKING_API_URL,
            {
                username: AFRICASTALKING_USERNAME,
                message,
                senderId: SENDER_ID,
                phoneNumbers: [phoneNumber],
            },
            {
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    apiKey: AFRICASTALKING_API_KEY,
                },
            }
        );

        await redisClient.set(
            otpKey(phoneNumber),
            JSON.stringify({ userId, otp, attempts: 0 }),
            { EX: OTP_TTL_SECONDS }
        );
        // Clear any old never-expiring code left in the users table.
        await db.query("UPDATE users SET otp = NULL WHERE id = ?", [userId]);

        res.json({ success: true, message: "OTP sent successfully" });
    } catch (error) {
        console.error("Error sending OTP:", error.response?.data || error.message);
        res.status(500).json({
            success: false,
            message: "Failed to send OTP",
        });
    }
};

// POST endpoint for resetting password
router.post("/reset-password", async (req, res) => {
    const phoneNumber = String(req.body?.phoneNumber || '').trim();
    const otp = String(req.body?.otp || '').trim();
    const { password } = req.body || {};

    if (!phoneNumber || !otp || !password) {
        return res.status(400).json({ success: false, message: "Phone number, OTP, and password are required" });
    }

    if (String(password).length < 8) {
        return res.status(400).json({ success: false, message: "New password must be at least 8 characters long" });
    }

    try {
        const key = otpKey(phoneNumber);
        const stored = await redisClient.get(key);

        if (!stored) {
            return res.status(400).json({ success: false, message: "This code has expired or was never sent. Please request a new one." });
        }

        const entry = JSON.parse(stored);

        if (entry.otp !== otp) {
            entry.attempts = (entry.attempts || 0) + 1;
            if (entry.attempts >= OTP_MAX_ATTEMPTS) {
                await redisClient.del(key);
                return res.status(400).json({ success: false, message: "Too many wrong codes. Please request a new one." });
            }
            await redisClient.set(key, JSON.stringify(entry), { KEEPTTL: true });
            return res.status(400).json({ success: false, message: "Invalid OTP" });
        }

        // Code is correct - use it up so it can't be replayed.
        await redisClient.del(key);

        const hashedPassword = await bcrypt.hash(password, 8);
        // Bumping token_version logs the account out of every existing session.
        await db.query(
            "UPDATE users SET password = ?, otp = NULL, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?",
            [hashedPassword, entry.userId]
        );

        await logPasswordEvent(req, {
            targetId: entry.userId,
            description: `Password for ${await describeUser(entry.userId)} was reset with an SMS code sent to ${phoneNumber}`,
        });

        res.json({ success: true, message: "Password reset successfully" });
    } catch (error) {
        console.error("Database error:", error);
        res.status(500).json({ success: false, message: "Database query error" });
    }
});

// Create-user route
router.post('/create-user', verifyToken, async (req, res) => {
    try {
        const { name, email, phone, password, company_username } = req.body;
        const companyId = req.companyId;

        // Input validation
        if (!name || !email || !phone || !password || !company_username) {
            return res.status(400).json({ message: 'All fields are required' });
        }
        if (password.length < 8) {
            return res.status(400).json({ message: 'Password must be at least 8 characters long' });
        }

        // Check if user is admin
        if (req.userType !== 'admin' && req.userType !== 'superadmin') {
            return res.status(403).json({ 
                message: 'Access denied: Admin privileges required' 
            });
        }

        // Check if user already exists
        const [existingUsers] = await db.execute(
            'SELECT * FROM users WHERE email = ?',
            [email]
        );
        if (existingUsers.length > 0) {
            return res.status(400).json({ message: 'Email already in use' });
        }

        // Check if company exists and matches the provided username
        const [companyCheck] = await db.execute(
            'SELECT * FROM companies WHERE id = ? AND username = ?',
            [companyId, company_username]
        );
        if (companyCheck.length === 0) {
            return res.status(400).json({ 
                message: 'Company ID and username do not match or company does not exist' 
            });
        }

        // Hash the password
        const hashedPassword = await bcrypt.hash(password, 8);
        const defaultUserType = 'manager';

        // Insert user into users table
        const [userResult] = await db.execute(
            'INSERT INTO users (name, email, phone, password, user_type, company_id, company_username, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            [name, email, phone, hashedPassword, defaultUserType, companyId, company_username, 1]
        );

        // Respond with success message only
        res.status(201).json({
            message: 'User created successfully', user: userResult
        });

    } catch (error) {
        console.error('Create user error:', error);
        res.status(500).json({ message: 'An error occurred during user creation' });
    }
});

// Add this new route after your existing routes

// Route to change user's password
router.post('/change-password', verifyToken, async (req, res) => {
    try {
        const userId = req.userId; // Get user ID from the token
        const { currentPassword, newPassword } = req.body;

        // Input validation
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ message: 'Current password and new password are required' });
        }
        if (newPassword.length < 8) {
            return res.status(400).json({ message: 'New password must be at least 8 characters long' });
        }

        // Fetch the user from the database
        const [userResults] = await db.execute(
            'SELECT * FROM users WHERE id = ?',
            [userId]
        );

        if (userResults.length === 0) {
            return res.status(404).json({ message: 'User not found' });
        }

        const user = userResults[0];

        // Verify current password
        const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
        if (!isPasswordValid) {
            return res.status(401).json({ message: 'Current password is incorrect' });
        }

        // Hash the new password
        const hashedNewPassword = await bcrypt.hash(newPassword, 8);

        // Update the password and bump token_version, which logs this account
        // out of every other session (e.g. anyone who had the old password).
        const newTokenVersion = (Number(user.token_version) || 0) + 1;
        await db.execute(
            'UPDATE users SET password = ?, token_version = ? WHERE id = ?',
            [hashedNewPassword, newTokenVersion, userId]
        );

        await logPasswordEvent(req, {
            actorId: userId,
            description: `${user.name} (${user.user_type}) changed their own password`,
        });

        // Fresh token for this session so the user who just changed it stays logged in.
        const token = jwt.sign(
            { id: user.id, user_type: user.user_type, company_id: user.company_id, token_version: newTokenVersion },
            process.env.JWT_SECRET,
            { expiresIn: '365d' }
        );

        res.json({ message: 'Password changed successfully', token });
    } catch (error) {
        console.error('Change password error:', error);
        res.status(500).json({ message: 'An error occurred while changing the password' });
    }
});

module.exports = router;
