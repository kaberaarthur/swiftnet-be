const express = require('express');
const router = express.Router();
const axios = require('axios');
const moment = require('moment');
const fs = require('fs');
const db = require('../dbPromise');
const redisClient = require("../services/redis");
const { verifyToken } = require('../systemFunctions');

const { logBasicAmount } = require('./b2bHelperRoutes'); // Import the helper function

// Import your functions
const {
  getSecurityCredential,
  generateDarajaAccessToken,
  getDarajaInitiatorPassword,
  getCustomerById,
  logTransactionError,
  waitForPaymentReceipt,
  sendSmsViaAfricastalking
} = require('./functions');

router.get('/hello', (req, res) => {
  res.json({ message: 'Hello from Node.js!' });
});

// POST endpoint to send BusinessPayBill request
router.post('/b2b-payment', async (req, res) => {
    const { company_id, paybill_no, account_no, amount } = req.body;
    // const password = await getDarajaInitiatorPassword(company_id);

    // Use the Swiftnet Company ID, To avoid changing for each company
    // const password = await getDarajaInitiatorPassword(2);

    const password = await getDarajaInitiatorPassword(2); // Get password for Swiftnet (company_id=2)

    console.log('Received B2B payment request using the Initiator Password:', password);

    if (!password) {
      return res.status(404).json({ error: 'Initiator password not found for company_id' });
    }

    try {
        const accessToken = await generateDarajaAccessToken();
        const securityCredential = getSecurityCredential(password);
        // const securityCredential = getSecurityCredential(")Tr-Jzp3SP28eKG");

        const payload = {
            Initiator: "Swiftnet",
            SecurityCredential: securityCredential,
            CommandID: "BusinessPayBill",
            SenderIdentifierType: "4",
            RecieverIdentifierType: "4",
            Amount: amount,
            PartyA: "4150219", // Your shortcode
            PartyB: String(paybill_no), // Receiver shortcode
            AccountReference: String(account_no),
            Requester: "254700000000",
            Remarks: "OK",
            QueueTimeOutURL: "https://swiftnetmain.twigasoft.xyz/b2b/b2b-result",
            ResultURL: "https://swiftnetmain.twigasoft.xyz/b2b/b2b-result"
        };

        const response = await axios.post(
            'https://api.safaricom.co.ke/mpesa/b2b/v1/paymentrequest',
            payload,
            {
                headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
                }
            }
            );

            res.status(200).json({
            status: 'success',
            data: response.data
        });

    } catch (error) {
        console.error('B2B Error:', error.response?.data || error.message);
        await logTransactionError('b2b_payment', error.message);
        res.status(500).json({ status: 'error', message: 'B2B request failed', error: error.response?.data || error.message });
    }
});


function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Parses Daraja's pipe/ampersand-delimited AccountBalance string, e.g.
// "Working Account|KES|700000.00|700000.00|0.00|0.00&Float Account|KES|0.00|0.00|0.00|0.00"
// into an array of { account, currency, total, available, reserved, uncleared }.
function parseAccountBalance(value) {
  if (!value) return [];

  return value.split('&').map((entry) => {
    const [account, currency, total, available, reserved, uncleared] = entry.split('|');
    return {
      account,
      currency,
      total: parseFloat(total),
      available: parseFloat(available),
      reserved: parseFloat(reserved),
      uncleared: parseFloat(uncleared),
    };
  });
}

// POST endpoint to query the M-Pesa Account Balance
router.post('/account-balance', async (req, res) => {
  const password = await getDarajaInitiatorPassword(2); // Swiftnet's own credentials (company_id=2)

  if (!password) {
    return res.status(404).json({ error: 'Initiator password not found for company_id' });
  }

  try {
    const accessToken = await generateDarajaAccessToken();
    const securityCredential = getSecurityCredential(password);

    const payload = {
      Initiator: "Swiftnet",
      SecurityCredential: securityCredential,
      CommandID: "AccountBalance",
      PartyA: "4150219", // Your shortcode
      IdentifierType: "4",
      Remarks: "Account balance query",
      QueueTimeOutURL: "https://swiftnetmain.twigasoft.xyz/b2b/balance-result",
      ResultURL: "https://swiftnetmain.twigasoft.xyz/b2b/balance-result"
    };

    const response = await axios.post(
      'https://api.safaricom.co.ke/mpesa/accountbalance/v1/query',
      payload,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const { ConversationID } = response.data;

    if (!ConversationID) {
      return res.status(502).json({
        status: 'error',
        message: 'Daraja did not return a ConversationID to track this request',
        data: response.data
      });
    }

    console.log('Account balance request accepted by Daraja, polling for callback:', ConversationID);

    // Daraja processes this asynchronously and posts the real answer to
    // /b2b/balance-result later. Poll Redis (populated by that callback) for up
    // to ~3 minutes, checking every 5 seconds, before giving up.
    const redisKey = `balance_result:${ConversationID}`;
    let result = null;

    for (let attempt = 0; attempt < 36; attempt++) {
      const cached = await redisClient.get(redisKey);
      if (cached) {
        result = JSON.parse(cached);
        break;
      }
      if (attempt < 35) await sleep(5000);
    }

    if (!result) {
      return res.status(504).json({
        status: 'timeout',
        message: 'Timed out waiting for the account balance callback from Daraja',
        conversationId: ConversationID
      });
    }

    if (String(result.ResultCode) !== '0') {
      return res.status(502).json({
        status: 'error',
        message: result.ResultDesc || 'Account balance query failed',
        data: result
      });
    }

    const resultParameters = result.ResultParameters?.ResultParameter || [];
    const accountBalanceParam = resultParameters.find((p) => p.Key === 'AccountBalance');

    res.status(200).json({
      status: 'success',
      conversationId: ConversationID,
      completedAt: resultParameters.find((p) => p.Key === 'BOCompletedTime')?.Value || null,
      balances: parseAccountBalance(accountBalanceParam?.Value)
    });

  } catch (error) {
    console.error('Account Balance Error:', error.response?.data || error.message);
    await logTransactionError('account_balance', error.response?.data || error.message);
    res.status(500).json({ status: 'error', message: 'Account balance request failed', error: error.response?.data || error.message });
  }
});

// Store Callback from Daraja
// Safaricom IPs to allow
const allowedIps = [
  '196.201.214.200',
  '196.201.214.206',
  '196.201.213.114',
  '196.201.214.207',
  '196.201.214.208',
  '196.201.213.44',
  '196.201.212.127',
  '196.201.212.138',
  '196.201.212.129',
  '196.201.212.136',
  '196.201.212.74',
  '196.201.212.69',

  // Localhost (for development/testing)
  // '127.0.0.1',
  // '::1'
];

// Helper to normalize IPs (removes ::ffff: if present)
function normalizeIp(ip) {
  return ip.replace('::ffff:', '');
}

router.post('/b2b-result', async (req, res) => {
  console.log('Start Processing B2B result callback');

  // IP validation
  const rawIp =
    req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
  const clientIp = normalizeIp(rawIp);

  // console.log(`➡️ Incoming callback from IP: ${clientIp}`);
  // console.log("➡️ Raw body:", JSON.stringify(req.body, null, 2)); // full payload

  if (!allowedIps.includes(clientIp)) {
    console.warn(`Rejected B2B callback from disallowed IP: ${clientIp}`);
    return res.status(403).json({ message: 'Forbidden: IP not allowed' });
  }

  try {
    const result = req.body.Result;
    if (!result) {
      return res.status(400).json({ message: 'Invalid payload' });
    }

    console.log('✅ Valid B2B callback received:', JSON.stringify(req.body, null, 2));

    logBasicAmount(req.body); // Call the helper function to log BasicAmount

    // Debug TransactionID + ConversationID
    // console.log(`📦 Enqueuing TransactionID=${result.TransactionID}, ConversationID=${result.ConversationID}`);

    // Just enqueue into Redis, don’t touch DB directly
    await redisClient.lPush("b2b_callbacks", JSON.stringify(result));

    // console.log(`Enqueued B2B result: ${result.TransactionID || 'N/A'}`);

    // Always ACK quickly
    res.status(200).json({ message: 'B2B result accepted' });
  } catch (err) {
    console.error('Error queuing B2B result:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// Callback for AccountBalance queries. Unlike /b2b-result (a generic queue
// consumed later by a worker), this is keyed by ConversationID in Redis so
// the specific /account-balance request that's still polling can find its
// own answer even if several balance checks are in flight at once.
router.post('/balance-result', async (req, res) => {
  console.log('Start Processing Account Balance result callback');

  const rawIp =
    req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip;
  const clientIp = normalizeIp(rawIp);

  if (!allowedIps.includes(clientIp)) {
    console.warn(`Rejected Account Balance callback from disallowed IP: ${clientIp}`);
    return res.status(403).json({ message: 'Forbidden: IP not allowed' });
  }

  try {
    const result = req.body.Result;
    if (!result || !result.ConversationID) {
      return res.status(400).json({ message: 'Invalid payload' });
    }

    console.log('✅ Valid Account Balance callback received:', JSON.stringify(req.body, null, 2));

    // 10 minute TTL - comfortably longer than the ~3 minute poll window on
    // the request side, in case Daraja is slow to call back.
    await redisClient.set(
      `balance_result:${result.ConversationID}`,
      JSON.stringify(result),
      { EX: 600 }
    );

    res.status(200).json({ message: 'Account balance result accepted' });
  } catch (err) {
    console.error('Error storing Account Balance result:', err);
    res.status(500).json({ message: 'Internal server error' });
  }
});

// GET endpoint to fetch the last recorded Working Account balance
router.get('/last-working-balance', async (req, res) => {
  try {
    const [rows] = await db.execute(
      'SELECT debit_party_account_balance FROM pppoe_b2b_payments WHERE debit_party_account_balance IS NOT NULL ORDER BY id DESC LIMIT 1'
    );

    if (rows.length === 0 || !rows[0].debit_party_account_balance) {
      return res.status(404).json({ error: 'No balance record found' });
    }

    // Format: "Working Account|KES|91.00|91.00|0.00|0.00"
    const parts = rows[0].debit_party_account_balance.split('|');
    const balance = Math.round(parseFloat(parts[2]));

    res.status(200).json({ balance });
  } catch (error) {
    console.error('Error fetching last working account balance:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET endpoint for the "check-bal" page - reads the JSON history written by the
// balance-monitor.py cron job (every 5 minutes, pruned to the last 24 hours).
// Superadmin-only: this is Swiftnet's own platform-wide M-Pesa balance, not
// scoped to any one company.
const BALANCE_HISTORY_FILE = '/root/py-cron/swiftnet-python-cron/balance_history.json';

router.get('/balance-history', verifyToken, async (req, res) => {
  if (req.userType !== 'superadmin') {
    return res.status(403).json({ error: 'You are not authorized to make this request' });
  }

  try {
    if (!fs.existsSync(BALANCE_HISTORY_FILE)) {
      return res.status(200).json([]);
    }

    const raw = fs.readFileSync(BALANCE_HISTORY_FILE, 'utf8');
    const history = JSON.parse(raw);

    // Newest first for display
    res.status(200).json(Array.isArray(history) ? [...history].reverse() : []);
  } catch (error) {
    console.error('Error reading balance history:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;