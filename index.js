// Import Dependencies
const express = require('express');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const db = require('./dbPromise');
const bodyParser = require('body-parser');
const { Client } = require('ssh2');

// const { startWorker } = require('./transaction_status/workers/b2bWorker');
// startWorker(); // Start the B2B worker

const { startWorker: startB2BWorker } = require("./transaction_status/workers/b2bWorker");
const { startWorker: startReminderWorker } = require("./clients/pppoe/workers/reminderWorker");
const { startWorker: companySubscriptionsWorker } = require("./clients/pppoe/workers/companySubscriptionsWorker");

startB2BWorker();
startReminderWorker();
companySubscriptionsWorker();


require('dotenv').config();

// Define rate limiter
const limiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 50, // Max 50 requests per IP
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  trustProxy: false,
});

// const jwtSecret = process.env.JWT_SECRET;
// console.log("JWT Secret:", jwtSecret);

// Import Routes
const userRoutes = require('./userRoutes');
const paymentRoutes = require('./paymentRoutes');
const companyRoutes = require('./companyRoutes');
const voucherRoutes = require('./voucherRoutes');
const routerRoutes = require('./routerRoutes');
const ipPoolRoutes = require('./ipPoolRoutes');
const logsRoutes = require('./mikrotik_logs/logsRoutes');
const pppLogsRoutes = require('./mikrotik_logs/pppLogsRoutes');
const localLogRoutes = require('./localLogRoutes');
const myIpRoutes = require('./myIpRoutes');
const { shortenUrl, getOriginalUrl } = require('./urlShortener');
const bandwidthRoutes = require('./bandwidthRoutes');
const freeIPRoutes = require('./freeIPRoutes');


// Actual Stuff
const hotspotPlansRoutes = require('./hotspot/hotspotPlansRoutes');
const hotspotActionRoutes = require('./hotspot/actionRoutes.js');
const hotspotMpesaRoutes = require('./hotspot/mpesaRoutes.js');
const staticPlansRoutes = require('./staticplans/staticPlansRoutes');
const pppoePlansRoutes = require('./pppoeplans/pppoePlansRoutes');
const routerPlans = require('./pppoeplans/routerPlans');

// Client Routes
const staticClientsRoutes = require('./clients/static/allroutes');
const pppoeClientsRoutes = require('./clients/pppoe/allroutes');
const hotspotClientsRoutes = require('./clients/hotspot/allroutes');

// Voucher Routes
const hotspotVouchersRoutes = require('./vouchers/hotspot/allroutes');

// PPPOE Payment Routes
const pppoePaymentsRoutes = require('./pppoe_payments/payments');
const pppoePaymentsTestRoutes = require('./pppoe_payments/test');

// Reminder
const pppoeReminderRoute = require('./clients/pppoe/reminder');

// Brands
const brandRoutes = require('./brands/brandRoutes.js');

// Mikrotik PPPoE Users
const mikrotikPPPoEUserRoutes = require('./clients/pppoe/mikrotik/allRoutes.js');
const mikrotikImportClients = require('./clients/pppoe/mikrotik/importClient.js');

// SMS Logs
const systemLogsRoutes = require('./systemlogs/allroutes.js');

// Bulk SMS Routes
const bulkSMSRoutes = require('./bulksms/allRoutes.js');

// Check Transation Status Routes
const transactionStatusRoutes = require('./transaction_status/allRoutes.js');

// B2B Transaction Routes
const b2bTransactionRoutes = require('./transaction_status/b2bRoutes.js');

// All Paybill Transaction Routes
const allTransactionRoutes = require('./alltransactions/allRoutes.js');

// All Paybill Transaction Routes
const importPppoePlansLogs = require('./import_pppoe_plans_logs/allRoutes.js');

// Add, Connect & Disconnect Smart TV
const smarttvRoutes = require("./smarttv/allRoutes.js");

// Dashboard Total Users
const dashboardRoutes = require("./dashboardData.js");

// Company Plans
const companyPlansRoutes = require("./company_plans/allRoutes.js");

// Hotspot Management (sites + payments)
const hotspotManagementRoutes = require("./hotspot_management/allRoutes.js");

// PPPoE speed upgrade migration (per router)
const planMigrationRoutes = require("./plan_migration/allRoutes.js");


const app = express();
const port = 8000;

// Payment Processing
const axios = require('axios');

// Allow requests from any origin
app.use(cors({
    origin: '*',  // Allow all origins
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],  // Specify allowed methods
    credentials: true,  // Optional: Use this if your requests need to include cookies
}));

// Middleware to parse JSON bodies
app.use(bodyParser.json());

// Apply the rate limiting middleware to all requests
// app.use(limiter);

// Use the user management routes
app.use('/api', userRoutes);
// app.use(userRoutes);
app.use(paymentRoutes)
app.use(companyRoutes)
app.use(voucherRoutes)
app.use(routerRoutes)
app.use(ipPoolRoutes)
app.use(logsRoutes);
app.use(myIpRoutes);
app.use(pppLogsRoutes);
app.use(localLogRoutes);
app.use(bandwidthRoutes);
app.use(freeIPRoutes);


// Actual Stuff
app.use(hotspotPlansRoutes);

// This route handles customer related actions e.g buying a plan and logging in e.t.c
app.use('/hotspot-action', hotspotActionRoutes);
app.use('/hotspot-mpesa', hotspotMpesaRoutes);

app.use(staticPlansRoutes);
app.use(pppoePlansRoutes);
app.use(routerPlans);

// Clients Routes
app.use(staticClientsRoutes);
app.use(pppoeClientsRoutes);
app.use(hotspotClientsRoutes);

// Voucher Routes
app.use(hotspotVouchersRoutes);

// PPPOE Payments Routes
app.use(pppoePaymentsRoutes);
app.use(pppoePaymentsTestRoutes);

// Reminder
app.use(pppoeReminderRoute);

// Brands
app.use(brandRoutes);

// Import PPPoe Plans Logs
app.use(importPppoePlansLogs);

// Mikrotik PPPoE Users
app.use('/mikrotik', mikrotikPPPoEUserRoutes);
app.use('/mikrotik', mikrotikImportClients);

// System Logs Routes
app.use('/systemlogs', systemLogsRoutes);

// Bulk SMS Routes
app.use('/bulk-sms', bulkSMSRoutes);

// Transaction Status Routes
app.use('/transaction-status', transactionStatusRoutes);

// B2B Transaction Routes
app.use('/b2b', b2bTransactionRoutes);

// B2B Transaction Routes
app.use('/', allTransactionRoutes);

// Smart TV Routes
app.use('/smarttv', smarttvRoutes);

// Dashboard Data
app.use('/dashboard', dashboardRoutes);

// Dashboard Data
app.use('/company-plans', companyPlansRoutes);

// Hotspot Management (sites + payments)
app.use(hotspotManagementRoutes);

// PPPoE speed upgrade migration (per router)
app.use("/plan-migration", planMigrationRoutes);

// Home route
app.get('/', (req, res) => {
    res.send('Swiftnet is Alive!');
});


// Route to shorten a URL
app.post('/shorten', (req, res) => {
    const { originalUrl } = req.body;
    if (!originalUrl) return res.status(400).send('Original URL is required');

    shortenUrl(originalUrl, (err, shortUrl) => {
        if (err) return res.status(500).send('Error shortening URL');
        res.json({ shortUrl });
    });
});

// Route to redirect to the original URL using the short code
app.get('/:shortCode', (req, res) => {
    const { shortCode } = req.params;

    getOriginalUrl(shortCode, (err, originalUrl) => {
        if (err) return res.status(404).send('URL not found');
        res.redirect(originalUrl);
    });
});

// Function for Generating a Voucher Code
const generateVoucherCode = async (index, lastId) => {
    // Get the current month and day of the week
    const now = new Date();
    const months = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
    const days = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

    const monthLetter = months[now.getMonth()]; // e.g. "S" for September
    const dayLetter = days[now.getDay()]; // e.g. "M" for Monday

    // Generate a random uppercase letter
    const randomLetter = String.fromCharCode(65 + Math.floor(Math.random() * 26)); // "A" to "Z"

    // Create the code using the last ID plus the current index
    const numberPart = String(lastId + index).padStart(4, '0'); // Ensures it has 4 digits, e.g., "0001"

    // Combine everything
    return `${monthLetter}${dayLetter}${randomLetter}${numberPart}`; // e.g., "SMV0001"
};


// Handle Payment Requests
app.use(express.json());
app.set('trust proxy', true);

// Middleware for Processing Payment
// Utility function for delay (10 seconds)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Function to check if CheckoutRequestID exists in the payments table
const checkForPayment = async (
    CheckoutRequestID,
    company_id,
    company_username,
    router_id,
    router_name,
    plan_id,
    plan_name,
    plan_validity,
    mac_address,
    phone_number,
    shared_users
) => {
    try {
        // First, check if the payment exists with the given CheckoutRequestID
        const [results] = await db.query(
            'SELECT * FROM payments WHERE CheckoutRequestID = ?',
            [CheckoutRequestID]
        );

        if (results.length > 0) {
            // Log the MpesaReceiptNumber field from the first result row
            const MpesaReceiptNumber = results[0].MpesaReceiptNumber;
            console.log(`MpesaReceiptNumber: ${MpesaReceiptNumber}`);

            // Update the payment if it exists
            const updatePayment = `
                UPDATE payments
                SET company_id = ?, company_username = ?, router_id = ?, router_name = ?, plan_id = ?, plan_name = ?, plan_validity = ?, mac_address = ?, phone_number = ?, usedStatus = ?
                WHERE CheckoutRequestID = ?
            `;
            await db.query(updatePayment, [
                company_id,
                company_username,
                router_id,
                router_name,
                plan_id,
                plan_name,
                plan_validity,
                mac_address,
                phone_number,
                "used",
                CheckoutRequestID,
            ]);

            // Count rows in hotspot_vouchers and generate a voucher code
            const [countResult] = await db.query(
                'SELECT COUNT(*) as total FROM hotspot_vouchers'
            );
            const totalRows = countResult[0].total;

            const voucherCode = await generateVoucherCode(1, totalRows);

            // Insert into hotspot_vouchers, including shared_users as total_users
            const insertQuery = `
                INSERT INTO hotspot_vouchers (
                    router_id, router_name, plan_name, plan_id, plan_validity, company_username, company_id, voucher_code, mpesa_code, mac_address, phone_number, total_users
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;
            await db.query(insertQuery, [
                router_id,
                router_name,
                plan_name,
                plan_id,
                plan_validity,
                company_username,
                company_id,
                voucherCode,
                MpesaReceiptNumber,
                mac_address,
                phone_number,
                shared_users, // Insert shared_users as total_users
            ]);

            console.log('Voucher code generated and stored:', voucherCode);
            return {
                voucherCode,
                status: 'success',
            };
        } else {
            return {
                status: 200,
                message:
                    'We did not receive your payment on time, Contact Admin for Help.',
            };
        }
    } catch (err) {
        console.error('Database query error:', err);
        return {
            status: 200,
            message: "We couldn't process your payment. Contact Admin for Help!",
        };
    }
};

// POST endpoint: payment-request-pro
app.post('/payment-request-pro', async (req, res) => {
    const { phone_number, company_id, company_username, router_id, router_name, plan_id, mac_address } = req.body;

    try {
        // Query the hotspot_plans table for the actual plan details
        const [planResults] = await db.query(
            'SELECT plan_price, plan_validity, plan_name, router_name, router_id, shared_users FROM hotspot_plans WHERE id = ?',
            [plan_id]
        );

        if (planResults.length === 0) {
            return res.status(400).json({ error: "Error processing payment, cannot find the specified plan." });
        }

        // Destructure the necessary fields from the plan query results
        const { plan_price, plan_validity, plan_name, router_name, router_id, shared_users } = planResults[0];
        const amount = Math.floor(plan_price); // Assign plan_price to amount

        // Query the payhero_settings table
        const [payheroResults] = await db.query(
            'SELECT callback_url, channel_id, payhero_token FROM payhero_settings WHERE company_id = ?',
            [company_id]
        );

        if (payheroResults.length === 0) {
            return res.status(400).json({ error: "Error processing payment, cannot find payhero settings" });
        }

        const { callback_url, channel_id, payhero_token } = payheroResults[0];

        const paymentPayload = {
            amount,
            phone_number,
            channel_id: Number(channel_id),
            provider: "m-pesa",
            external_reference: "INV-009",
            callback_url
        };

        const headers = {
            'Content-Type': 'application/json',
            'Authorization': `${payhero_token}`
        };

        try {
            // Make a POST request to the external payment service
            const paymentResponse = await axios.post(
                'https://backend.payhero.co.ke/api/v2/payments',
                paymentPayload,
                { headers }
            );

            const { success, status, reference, CheckoutRequestID } = paymentResponse.data;

            // SQL query to insert the payment response into the paymentrequests table
            const insertPaymentRequest = `
                INSERT INTO paymentrequests (success, status, reference, CheckoutRequestID, company_id, company_username, router_id, router_name, plan_id, plan_name, plan_validity, mac_address, phone_number)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            `;

            await db.query(insertPaymentRequest, [
                success, status, reference, CheckoutRequestID,
                company_id, company_username, router_id, router_name,
                plan_id, plan_name, plan_validity, mac_address, phone_number
            ]);

            if (success && CheckoutRequestID) {
                let paymentData = null;
                for (let attempt = 0; attempt < 6; attempt++) {
                    console.log(`Checking payment for CheckoutRequestID: ${CheckoutRequestID}, Attempt: ${attempt + 1}`);

                    // Check for payment in the 'payments' table
                    paymentData = await checkForPayment(
                        CheckoutRequestID, company_id, company_username,
                        router_id, router_name, plan_id, plan_name,
                        plan_validity, mac_address, phone_number, shared_users
                    );

                    if (paymentData && paymentData.voucherCode) {
                        return res.status(200).json({
                            message: 'Payment request processed successfully',
                            voucherCode: paymentData.voucherCode
                        });
                    }

                    // Wait for 10 seconds before the next attempt
                    await delay(10000);
                }

                // If no payment record is found after 6 tries, return failure
                return res.status(200).json({
                    status: 'failure',
                    message: 'Payment not found after multiple attempts.'
                });
            } else {
                // Handle case where the initial payment request fails
                return res.status(200).json({
                    status: 'failure',
                    message: paymentResponse.data.error_message || 'Payment request failed.'
                });
            }
        } catch (error) {
            console.error('Error making payment request:', error);
            return res.status(500).json({ error: 'An error occurred while processing the payment request.' });
        }
    } catch (err) {
        console.error('Error querying database:', err);
        return res.status(500).json({ error: 'Error processing payment request.', errorDetails: err.message || err });
    }
});


// Start the server
app.listen(port, () => {
    console.log(`Server is running on http://localhost:${port}`);
});
