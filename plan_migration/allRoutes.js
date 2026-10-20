// PPPoE speed upgrade migration (Oct 2026)
//
// Moves clients one speed tier up (6→10, 10→15, 15→20, 20→30, 30→40), sets the new plan list
// prices and creates the 15Mbps weekly package - ONE ROUTER AT A TIME.
// Client plan_fee is never changed: clients get the higher speed at the price they already pay.
//
// Suggested order per router:
//   1. POST /plan-migration/backup               { router_id }          DB backup tables (once) + router backup
//   2. GET  /plan-migration/preview?router_id=5                         what will change, nothing is written
//   3. POST /plan-migration/run                  { router_id, step: "db", dry_run: true }  then dry_run: false
//   4. POST /plan-migration/run                  { router_id, step: "router", limit: 5 }   then repeat until remaining = 0
//   5. GET  /plan-migration/status?router_id=5
//   Undo: POST /plan-migration/rollback { router_id, step: "router" } then { router_id, step: "db" }
const express = require('express');
const { Client } = require('ssh2');
const moment = require('moment-timezone');
const db = require('../dbPromise');
const { verifyToken } = require('../systemFunctions');
const { sendSmsViaAfricastalking } = require('../transaction_status/functions');
const { getPlanCycleDays, getRenewalUnits, MONTH_DAYS } = require('../services/renewal');

const router = express.Router();

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const SPEED_SHIFT = { 6: 10, 10: 15, 15: 20, 20: 30, 30: 40 };
const NEW_PRICES = { 10: 1000, 15: 1500, 20: 2000, 30: 2500, 40: 3000 };
const WEEKLY_PACKAGE = { mbps: 15, price: 400, validity: 7 };

const BACKUP_PLANS_TABLE = 'pppoe_plans_pre_speed_upgrade';
const BACKUP_CLIENTS_TABLE = 'pppoe_clients_pre_speed_upgrade';
const ROUTER_BACKUP_NAME = 'pre_speed_upgrade';

const DEFAULT_ROUTER_BATCH = 100;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------
async function ensureTables() {
    await db.query(`
        CREATE TABLE IF NOT EXISTS plan_migration_log (
            id INT AUTO_INCREMENT PRIMARY KEY,
            client_id INT NOT NULL,
            router_id INT NOT NULL,
            secret VARCHAR(255),
            phone_number VARCHAR(50),
            company_id INT,
            old_plan_id INT, old_plan_name VARCHAR(255), old_rate_limit VARCHAR(255), old_mbps INT,
            new_plan_id INT, new_plan_name VARCHAR(255), new_rate_limit VARCHAR(255), new_mbps INT,
            plan_fee DECIMAL(10,2),
            db_status ENUM('pending','done') DEFAULT 'pending',
            router_status ENUM('pending','done','failed','rolled_back') DEFAULT 'pending',
            sms_status ENUM('pending','sent','failed','skipped') DEFAULT 'pending',
            error TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_client (client_id),
            KEY idx_router (router_id)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS plan_migration_plans (
            id INT AUTO_INCREMENT PRIMARY KEY,
            router_id INT NOT NULL,
            plan_id INT NOT NULL,
            action ENUM('created','price_changed') NOT NULL,
            old_price DECIMAL(10,2) NULL,
            new_price DECIMAL(10,2) NULL,
            template_plan_name VARCHAR(255) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uniq_plan_action (plan_id, action),
            KEY idx_router (router_id)
        )
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS plan_migration_events (
            id INT AUTO_INCREMENT PRIMARY KEY,
            router_id INT NULL,
            user_id INT NULL,
            action VARCHAR(50) NOT NULL,
            level ENUM('info','success','warning','error') DEFAULT 'info',
            message TEXT,
            details LONGTEXT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            KEY idx_router (router_id)
        )
    `);
}

// Activity log shown on the Speed Upgrade page. Never throws - logging must not break a migration.
async function logEvent(req, routerId, action, level, message, details = null) {
    try {
        await db.query(
            'INSERT INTO plan_migration_events (router_id, user_id, action, level, message, details) VALUES (?, ?, ?, ?, ?, ?)',
            [routerId || null, req?.userId || null, action, level, message, details ? JSON.stringify(details).slice(0, 60000) : null]
        );
    } catch (error) {
        console.error('Could not write plan migration event:', error.message);
    }
}

async function tableExists(name) {
    const [rows] = await db.query(
        'SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
        [name]
    );
    return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Access: superadmin, or admin of the company that owns the router
// ---------------------------------------------------------------------------
async function loadRouterWithAccess(req, res) {
    const routerId = Number(req.body?.router_id ?? req.query?.router_id);
    if (!routerId) {
        res.status(400).json({ success: false, message: 'router_id is required' });
        return null;
    }

    const [rows] = await db.query('SELECT * FROM routers WHERE id = ?', [routerId]);
    if (rows.length === 0) {
        res.status(404).json({ success: false, message: `Router ${routerId} not found` });
        return null;
    }

    const routerRow = rows[0];
    const allowed = req.userType === 'superadmin' ||
        (req.userType === 'admin' && Number(routerRow.company_id) === Number(req.company_id));

    if (!allowed) {
        res.status(403).json({ success: false, message: 'Only superadmin or the router owner admin can run this migration' });
        return null;
    }

    return routerRow;
}

// ---------------------------------------------------------------------------
// Plan helpers
// ---------------------------------------------------------------------------
// "10M/10M", "10240k/10240k", "10000k", rate_limit = 10240 (k), or "10Mbps" in the name
function detectMbps(plan) {
    const fromToken = (value) => {
        const m = String(value || '').trim().match(/^(\d+(?:\.\d+)?)\s*([kKmMgG])?/);
        if (!m) return null;
        const n = Number(m[1]);
        const unit = (m[2] || 'k').toLowerCase();
        if (unit === 'g') return n * 1000;
        if (unit === 'm') return n;
        return Math.round(n % 1024 === 0 ? n / 1024 : n / 1000);
    };

    return fromToken(plan.rate_limit_string) ||
        fromToken(plan.rate_limit) ||
        (() => {
            const m = String(plan.plan_name || '').match(/(\d+)\s*m/i);
            return m ? Number(m[1]) : null;
        })();
}

// Scales the max-limit part of a rate limit string, e.g. "30M/30M" → "40M/40M"
function scaleRateString(rateString, ratio) {
    const maxLimit = String(rateString || '').trim().split(/\s+/)[0];
    return maxLimit.replace(/\d+(?:\.\d+)?/g, (n) => String(Math.round(Number(n) * ratio)));
}

// "30Mbps" → "40Mbps", "Home 30M" → "Home 40M"
function deriveName(templateName, templateMbps, mbps) {
    if (templateMbps === mbps) return String(templateName);
    const name = String(templateName).replace(new RegExp(`${templateMbps}(?=\\s*m)`, 'i'), String(mbps));
    return name === templateName ? `${mbps}Mbps` : name;
}

// Prefer a plan with the same brand and type as the client's current plan
function pickPlan(candidates, reference) {
    if (!candidates || candidates.length === 0) return null;
    return candidates.find(p => p.brand == reference.brand && p.type == reference.type) ||
        candidates.find(p => p.type == reference.type) ||
        candidates[0];
}

// Reads the router's plans and clients and works out every change, without writing anything
async function analyze(conn, routerId) {
    const [plans] = await conn.query('SELECT * FROM pppoe_plans WHERE router_id = ? ORDER BY id', [routerId]);

    const monthlyBySpeed = {};
    const unknownPlans = [];
    let weeklyPlan = null;

    for (const plan of plans) {
        if (getPlanCycleDays(plan) < 28) {
            if (!weeklyPlan && detectMbps(plan) === WEEKLY_PACKAGE.mbps) weeklyPlan = plan;
            continue;
        }
        const mbps = detectMbps(plan);
        if (!mbps) { unknownPlans.push({ id: plan.id, plan_name: plan.plan_name, rate_limit_string: plan.rate_limit_string }); continue; }
        (monthlyBySpeed[mbps] = monthlyBySpeed[mbps] || []).push(plan);
    }

    const takenNames = new Set(plans.map(p => String(p.plan_name).toLowerCase()));
    const existingSpeeds = Object.keys(monthlyBySpeed).map(Number);
    const toCreate = [];

    const nearestTemplate = (mbps) => {
        if (existingSpeeds.length === 0) return null;
        const nearest = existingSpeeds.reduce((a, b) => Math.abs(b - mbps) < Math.abs(a - mbps) ? b : a);
        return monthlyBySpeed[nearest][0];
    };

    const newPlanFrom = (template, mbps, price, validity, nameSuffix = '') => {
        const templateMbps = detectMbps(template);
        const ratio = mbps / templateMbps;
        let name = `${deriveName(template.plan_name, templateMbps, mbps)}${nameSuffix}`;
        while (takenNames.has(name.toLowerCase())) name = `${name}_new`;
        takenNames.add(name.toLowerCase());
        const rateNumber = Number(template.rate_limit);
        return {
            mbps,
            plan_name: name,
            rate_limit: Number.isFinite(rateNumber) && rateNumber > 0 ? Math.round(rateNumber * ratio) : mbps * 1024,
            rate_limit_string: scaleRateString(template.rate_limit_string || `${mbps}M/${mbps}M`, ratio),
            plan_price: price,
            plan_validity: validity,
            pool_name: template.pool_name,
            company_id: template.company_id,
            company_username: template.company_username,
            type: template.type,
            brand: template.brand,
            template_plan_name: template.plan_name,
        };
    };

    // Speeds clients will move to that do not exist on this router yet (e.g. 40Mbps)
    const neededSpeeds = new Set(
        Object.entries(SPEED_SHIFT).filter(([from]) => monthlyBySpeed[from]).map(([, to]) => to)
    );
    for (const mbps of neededSpeeds) {
        if (!monthlyBySpeed[mbps]) {
            const template = nearestTemplate(mbps);
            if (template) toCreate.push(newPlanFrom(template, mbps, NEW_PRICES[mbps], template.plan_validity));
        }
    }

    // Weekly package, created on every router
    if (!weeklyPlan) {
        const base = monthlyBySpeed[WEEKLY_PACKAGE.mbps]?.[0] || nearestTemplate(WEEKLY_PACKAGE.mbps);
        if (base) toCreate.push(newPlanFrom(base, WEEKLY_PACKAGE.mbps, WEEKLY_PACKAGE.price, WEEKLY_PACKAGE.validity, '_Weekly'));
    }

    // List price changes for monthly plans
    const priceChanges = [];
    for (const [mbps, price] of Object.entries(NEW_PRICES)) {
        for (const plan of monthlyBySpeed[mbps] || []) {
            if (Number(plan.plan_price) !== price) {
                priceChanges.push({ plan_id: plan.id, plan_name: plan.plan_name, old_price: Number(plan.plan_price), new_price: price });
            }
        }
    }

    // Clients that have not been migrated yet
    const [clients] = await conn.query(`
        SELECT c.* FROM pppoe_clients c
        LEFT JOIN plan_migration_log l ON l.client_id = c.id
        WHERE c.router_id = ? AND l.id IS NULL
    `, [routerId]);

    const plansById = Object.fromEntries(plans.map(p => [p.id, p]));
    const clientMoves = [];
    const skipped = [];

    for (const client of clients) {
        const oldPlan = plansById[Number(client.plan_id)];
        if (!oldPlan) { skipped.push({ client_id: client.id, secret: client.secret, reason: `plan_id ${client.plan_id} not found on this router` }); continue; }
        if (getPlanCycleDays(oldPlan) < 28) { skipped.push({ client_id: client.id, secret: client.secret, reason: 'on a weekly plan' }); continue; }

        const oldMbps = detectMbps(oldPlan);
        const newMbps = SPEED_SHIFT[oldMbps];
        if (!newMbps) { skipped.push({ client_id: client.id, secret: client.secret, reason: `no upgrade defined for ${oldMbps ?? 'unknown'}Mbps (${oldPlan.plan_name})` }); continue; }

        const target = pickPlan(monthlyBySpeed[newMbps], oldPlan) || toCreate.find(p => p.mbps === newMbps && p.plan_validity === oldPlan.plan_validity);
        if (!target) { skipped.push({ client_id: client.id, secret: client.secret, reason: `no ${newMbps}Mbps plan could be found or created` }); continue; }

        clientMoves.push({
            client,
            old_plan: oldPlan,
            old_mbps: oldMbps,
            new_mbps: newMbps,
            new_plan: target,
        });
    }

    const duplicates = Object.entries(monthlyBySpeed)
        .filter(([, list]) => list.length > 1)
        .map(([mbps, list]) => ({ mbps: Number(mbps), plans: list.map(p => `${p.id}:${p.plan_name}`) }));

    return { plans, monthlyBySpeed, weeklyPlan, toCreate, priceChanges, clientMoves, skipped, unknownPlans, duplicates };
}

function summarizeAnalysis(a) {
    const moves = {};
    for (const m of a.clientMoves) {
        const key = `${m.old_plan.plan_name} (${m.old_mbps}Mbps) → ${m.new_plan.plan_name} (${m.new_mbps}Mbps)`;
        moves[key] = (moves[key] || 0) + 1;
    }
    return {
        plans_found: Object.fromEntries(Object.entries(a.monthlyBySpeed).map(([mbps, list]) => [`${mbps}Mbps`, list.map(p => ({ id: p.id, plan_name: p.plan_name, plan_price: p.plan_price }))])),
        weekly_plan: a.weeklyPlan ? { id: a.weeklyPlan.id, plan_name: a.weeklyPlan.plan_name } : null,
        plans_to_create: a.toCreate.map(({ template_plan_name, ...p }) => ({ ...p, copied_from: template_plan_name })),
        price_changes: a.priceChanges,
        client_moves: moves,
        clients_to_move: a.clientMoves.length,
        clients_skipped: a.skipped,
        plans_with_unknown_speed: a.unknownPlans,
        warnings: a.duplicates.map(d => `Several ${d.mbps}Mbps plans on this router (${d.plans.join(', ')}); clients go to the one matching their brand/type.`),
    };
}

// ---------------------------------------------------------------------------
// SSH helpers - one connection per router, many commands
// ---------------------------------------------------------------------------
function withSSH(routerRow, work) {
    return new Promise((resolve, reject) => {
        const conn = new Client();
        let finished = false;

        const exec = (command, timeoutMs = 20000) => new Promise((res, rej) => {
            conn.exec(command, (err, stream) => {
                if (err) return rej(err);
                let out = '';
                const timer = setTimeout(() => { stream.close(); rej(new Error(`Timed out: ${command}`)); }, timeoutMs);
                stream.on('data', (d) => { out += d.toString(); });
                stream.stderr.on('data', (d) => { out += d.toString(); });
                stream.on('close', () => { clearTimeout(timer); res(out.trim()); });
            });
        });

        conn.on('ready', async () => {
            try {
                const result = await work(exec);
                finished = true;
                conn.end();
                resolve(result);
            } catch (e) {
                finished = true;
                conn.end();
                reject(e);
            }
        }).on('error', (err) => {
            if (!finished) reject(new Error(`SSH connection failed: ${err.message}`));
        }).connect({
            host: routerRow.ip_address,
            port: routerRow.port || 22,
            username: routerRow.username,
            password: routerRow.router_secret,
            readyTimeout: 25000,
            keepaliveInterval: 10000,
        });
    });
}

// Escapes a value for use inside double quotes in a RouterOS command
const ros = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$');

const profileExists = async (exec, name) =>
    (await exec(`:put [:len [/ppp profile find name="${ros(name)}"]]`)).split(/\s+/).pop() !== '0';

function setProfileCommand(secret, profile, kick) {
    const s = ros(secret);
    const kickPart = kick ? ` /ppp active remove [find name="${s}"];` : '';
    return `:if ([:len [/ppp secret find name="${s}"]] = 0) do={:put "MISSING"} else={/ppp secret set [find name="${s}"] profile="${ros(profile)}";${kickPart} :put "OK"}`;
}

function buildUpgradeSms(row) {
    const fee = Number(row.plan_fee);
    if (!(fee > 0)) {
        return `Good news! Your internet speed has been upgraded from ${row.old_mbps}Mbps to ${row.new_mbps}Mbps at no extra cost.`;
    }
    const units = getRenewalUnits(fee, MONTH_DAYS);
    const rate = (period) => units.find(u => u.period === period).price.toLocaleString('en-KE');
    return `Good news! Your internet speed has been upgraded from ${row.old_mbps}Mbps to ${row.new_mbps}Mbps at no extra cost. ` +
        `Your monthly fee remains Kes ${fee.toLocaleString('en-KE')}. ` +
        `You can now also renew weekly at Kes ${rate('week')} or daily at Kes ${rate('day')}.`;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Backup: DB tables (created once, covers all routers) + optional router backup
router.post('/backup', verifyToken, async (req, res) => {
    if (req.userType !== 'superadmin' && !req.body?.router_id) {
        return res.status(403).json({ success: false, message: 'Only superadmin can back up without a router_id' });
    }

    try {
        await ensureTables();
        const result = { database: {}, router: null };

        let routerRow = null;
        if (req.body?.router_id) {
            routerRow = await loadRouterWithAccess(req, res);
            if (!routerRow) return;
        }

        for (const [table, source] of [[BACKUP_PLANS_TABLE, 'pppoe_plans'], [BACKUP_CLIENTS_TABLE, 'pppoe_clients']]) {
            if (await tableExists(table)) {
                result.database[table] = 'already exists, left untouched';
            } else {
                await db.query(`CREATE TABLE ${table} AS SELECT * FROM ${source}`);
                const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total FROM ${table}`);
                result.database[table] = `created with ${total} rows`;
            }
        }

        if (routerRow) {
            const stamp = moment.tz('Africa/Nairobi').format('YYYYMMDD_HHmm');
            const name = `${ROUTER_BACKUP_NAME}_${stamp}`;
            result.router = await withSSH(routerRow, async (exec) => ({
                system_backup: (await exec(`/system backup save name=${name} dont-encrypt=yes`, 60000)) || `${name}.backup saved`,
                ppp_export: (await exec(`/ppp export file=${name}_ppp`, 60000)) || `${name}_ppp.rsc saved`,
            }));
            result.router.files = [`${name}.backup`, `${name}_ppp.rsc`];
        }

        await logEvent(req, routerRow?.id, 'backup', 'success',
            `Backup done. DB: ${Object.values(result.database).join('; ')}${result.router ? `. Router files: ${result.router.files.join(', ')}` : ''}`,
            result);
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('Plan migration backup failed:', error);
        await logEvent(req, req.body?.router_id, 'backup', 'error', `Backup failed: ${error.message}`);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Preview: nothing is written
router.get('/preview', verifyToken, async (req, res) => {
    try {
        await ensureTables();
        const routerRow = await loadRouterWithAccess(req, res);
        if (!routerRow) return;

        const a = await analyze(db, routerRow.id);
        await logEvent(req, routerRow.id, 'preview', 'info',
            `Preview: ${a.clientMoves.length} clients to move, ${a.toCreate.length} plans to create, ${a.priceChanges.length} price changes, ${a.skipped.length} skipped`);
        res.json({ success: true, router: { id: routerRow.id, name: routerRow.router_name }, ...summarizeAnalysis(a) });
    } catch (error) {
        console.error('Plan migration preview failed:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

async function runDbStep(routerRow, { dryRun, force }) {
    const routerId = routerRow.id;

    if (!(await tableExists(BACKUP_PLANS_TABLE)) || !(await tableExists(BACKUP_CLIENTS_TABLE))) {
        throw Object.assign(new Error('Run POST /plan-migration/backup first'), { status: 400 });
    }

    const [[{ already }]] = await db.query('SELECT COUNT(*) AS already FROM plan_migration_log WHERE router_id = ?', [routerId]);
    if (already > 0 && !force) {
        throw Object.assign(new Error(`DB step already done for router ${routerId} (${already} clients logged). Pass force: true to migrate clients added since.`), { status: 409 });
    }

    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();

        // 1. Create missing plans (e.g. 40Mbps and the weekly package)
        const first = await analyze(conn, routerId);
        const created = [];
        for (const p of first.toCreate) {
            const [result] = await conn.query(`
                INSERT INTO pppoe_plans
                (plan_name, rate_limit, rate_limit_string, plan_price, pool_name, plan_validity, router_id, company_id, company_username, type, brand)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [p.plan_name, p.rate_limit, p.rate_limit_string, p.plan_price, p.pool_name, p.plan_validity, routerId, p.company_id, p.company_username, p.type, p.brand]);

            await conn.query(
                `INSERT INTO plan_migration_plans (router_id, plan_id, action, new_price, template_plan_name) VALUES (?, ?, 'created', ?, ?)`,
                [routerId, result.insertId, p.plan_price, p.template_plan_name]
            );
            created.push({ id: result.insertId, plan_name: p.plan_name, plan_price: p.plan_price, plan_validity: p.plan_validity });
        }

        // 2. Re-read now that every target plan exists
        const a = await analyze(conn, routerId);

        // 3. New list prices (client plan_fee is NOT touched)
        for (const change of a.priceChanges) {
            await conn.query(
                `INSERT IGNORE INTO plan_migration_plans (router_id, plan_id, action, old_price, new_price) VALUES (?, ?, 'price_changed', ?, ?)`,
                [routerId, change.plan_id, change.old_price, change.new_price]
            );
            await conn.query('UPDATE pppoe_plans SET plan_price = ? WHERE id = ?', [change.new_price, change.plan_id]);
        }

        // 4. Snapshot old → new for every client, then apply from the snapshot (never double-shifts)
        for (const m of a.clientMoves) {
            await conn.query(`
                INSERT IGNORE INTO plan_migration_log
                (client_id, router_id, secret, phone_number, company_id,
                 old_plan_id, old_plan_name, old_rate_limit, old_mbps,
                 new_plan_id, new_plan_name, new_rate_limit, new_mbps, plan_fee)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                m.client.id, routerId, m.client.secret, m.client.phone_number, m.client.company_id,
                m.old_plan.id, m.client.plan_name, m.client.rate_limit, m.old_mbps,
                m.new_plan.id, m.new_plan.plan_name, m.new_plan.rate_limit_string, m.new_mbps, m.client.plan_fee,
            ]);
        }

        const [update] = await conn.query(`
            UPDATE pppoe_clients c
            JOIN plan_migration_log l ON l.client_id = c.id
            SET c.plan_id = l.new_plan_id, c.plan_name = l.new_plan_name, c.rate_limit = l.new_rate_limit,
                l.db_status = 'done'
            WHERE l.router_id = ? AND l.db_status = 'pending'
        `, [routerId]);

        const summary = {
            plans_created: created,
            price_changes: a.priceChanges,
            clients_moved: a.clientMoves.length,
            rows_updated: update.affectedRows,
            clients_skipped: a.skipped,
        };

        if (dryRun) {
            await conn.rollback();
            return { dry_run: true, ...summary, note: 'Rolled back - nothing was saved' };
        }

        await conn.commit();
        return { dry_run: false, ...summary, next: 'Run step "router" for this router' };
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

// Makes sure every profile the clients need exists on the router, copying pool settings from an existing one
async function ensureProfiles(exec, routerId, rows) {
    // Plans this migration created (e.g. 40Mbps, weekly package) - the weekly one has no clients yet
    const [createdPlans] = await db.query(`
        SELECT p.plan_name, p.rate_limit_string, mp.template_plan_name
        FROM plan_migration_plans mp JOIN pppoe_plans p ON p.id = mp.plan_id
        WHERE mp.router_id = ? AND mp.action = 'created'
    `, [routerId]);

    const needed = new Map();
    for (const r of rows) needed.set(r.new_plan_name, { rate: r.new_rate_limit || `${r.new_mbps}M/${r.new_mbps}M`, template: null });
    for (const p of createdPlans) needed.set(p.plan_name, { rate: p.rate_limit_string, template: p.template_plan_name });

    const fallbackTemplates = [...new Set(rows.map(r => r.old_plan_name))];
    const results = {};

    for (const [name, info] of needed) {
        if (await profileExists(exec, name)) { results[name] = 'exists'; continue; }

        let template = null;
        for (const candidate of [info.template, ...fallbackTemplates].filter(Boolean)) {
            if (await profileExists(exec, candidate)) { template = candidate; break; }
        }

        const copy = template ? ` copy-from="${ros(template)}"` : '';
        const output = await exec(`/ppp profile add${copy} name="${ros(name)}" rate-limit="${ros(info.rate)}"`);
        results[name] = (await profileExists(exec, name))
            ? `created${template ? ` from ${template}` : ''}`
            : `FAILED: ${output}`;
    }

    return results;
}

async function runRouterStep(routerRow, { dryRun, limit, kick, sendSms, retryFailed, req }) {
    const routerId = routerRow.id;
    const [rows] = await db.query(`
        SELECT * FROM plan_migration_log
        WHERE router_id = ? AND db_status = 'done' AND router_status IN (?)
        ORDER BY id LIMIT ?
    `, [routerId, retryFailed ? ['pending', 'failed'] : ['pending'], limit]);

    if (rows.length === 0) {
        return { processed: 0, remaining: 0, message: retryFailed ? 'No pending or failed clients on this router.' : 'Nothing pending on this router. Run step "db" first, use retry_failed for failed clients, or it is already complete.' };
    }

    if (dryRun) {
        return {
            dry_run: true,
            clients: rows.length,
            sample_commands: rows.slice(0, 10).map(r => setProfileCommand(r.secret, r.new_plan_name, kick)),
        };
    }

    const outcome = { done: 0, failed: 0, sms_sent: 0, sms_failed: 0, failures: [] };

    await logEvent(req, routerId, 'router_batch', 'info', `Connecting to ${routerRow.router_name} (${routerRow.ip_address}) for ${rows.length} clients`);

    const profiles = await withSSH(routerRow, async (exec) => {
        const profileResults = await ensureProfiles(exec, routerId, rows);
        for (const [name, state] of Object.entries(profileResults)) {
            if (state !== 'exists') {
                await logEvent(req, routerId, 'profile', state.startsWith('FAILED') ? 'error' : 'success', `Profile ${name}: ${state}`);
            }
        }

        for (const row of rows) {
            if (String(profileResults[row.new_plan_name] || '').startsWith('FAILED')) {
                await db.query(`UPDATE plan_migration_log SET router_status = 'failed', error = ? WHERE id = ?`,
                    [`Profile ${row.new_plan_name} missing on router`, row.id]);
                outcome.failed++;
                outcome.failures.push({ client_id: row.client_id, secret: row.secret, error: 'profile missing' });
                await logEvent(req, routerId, 'client', 'error', `${row.secret}: profile ${row.new_plan_name} missing on router`);
                continue;
            }

            let output;
            try {
                output = await exec(setProfileCommand(row.secret, row.new_plan_name, kick));
            } catch (e) {
                output = e.message;
            }

            if (/(^|\n)OK$/.test(output)) {
                await db.query(`UPDATE plan_migration_log SET router_status = 'done', error = NULL WHERE id = ?`, [row.id]);
                outcome.done++;
                let smsNote = 'SMS skipped';

                if (sendSms && row.phone_number) {
                    try {
                        await sendSmsViaAfricastalking({ message: buildUpgradeSms(row), phone: row.phone_number, companyId: row.company_id });
                        await db.query(`UPDATE plan_migration_log SET sms_status = 'sent' WHERE id = ?`, [row.id]);
                        outcome.sms_sent++;
                        smsNote = 'SMS sent';
                    } catch (smsError) {
                        // SMS failures are ignored, the upgrade itself has succeeded
                        await db.query(`UPDATE plan_migration_log SET sms_status = 'failed' WHERE id = ?`, [row.id]);
                        outcome.sms_failed++;
                        smsNote = `SMS failed (${smsError.message})`;
                    }
                } else {
                    await db.query(`UPDATE plan_migration_log SET sms_status = 'skipped' WHERE id = ?`, [row.id]);
                }
                await logEvent(req, routerId, 'client', 'success',
                    `${row.secret}: ${row.old_plan_name} → ${row.new_plan_name} (${row.old_mbps}→${row.new_mbps}Mbps), ${smsNote}`);
            } else {
                const error = output === 'MISSING' ? 'PPP secret not found on router' : output;
                await db.query(`UPDATE plan_migration_log SET router_status = 'failed', error = ? WHERE id = ?`, [error, row.id]);
                outcome.failed++;
                outcome.failures.push({ client_id: row.client_id, secret: row.secret, error });
                await logEvent(req, routerId, 'client', 'error', `${row.secret}: ${error}`);
            }
        }

        return profileResults;
    });

    const [[{ remaining }]] = await db.query(`
        SELECT COUNT(*) AS remaining FROM plan_migration_log
        WHERE router_id = ? AND db_status = 'done' AND router_status = 'pending'
    `, [routerId]);

    return { dry_run: false, profiles, processed: rows.length, ...outcome, remaining };
}

function describeRun(step, r) {
    if (step === 'db') {
        return `${r.dry_run ? 'DB dry run (nothing saved)' : 'DB step saved'}: ${r.clients_moved} clients moved, ` +
            `${r.plans_created.length} plans created, ${r.price_changes.length} prices changed, ${r.clients_skipped.length} skipped`;
    }
    if (r.dry_run) return `Router dry run: ${r.clients} clients would be changed`;
    if (!r.processed) return r.message;
    return `Router batch: ${r.done} done, ${r.failed} failed, ${r.sms_sent} SMS sent, ${r.remaining} remaining`;
}

// Run one step for one router
router.post('/run', verifyToken, async (req, res) => {
    const { step, dry_run = false, force = false, limit = DEFAULT_ROUTER_BATCH, kick = true, send_sms = true, retry_failed = false } = req.body || {};

    if (!['db', 'router'].includes(step)) {
        return res.status(400).json({ success: false, message: 'step must be "db" or "router"' });
    }

    try {
        await ensureTables();
        const routerRow = await loadRouterWithAccess(req, res);
        if (!routerRow) return;

        const result = step === 'db'
            ? await runDbStep(routerRow, { dryRun: Boolean(dry_run), force: Boolean(force) })
            : await runRouterStep(routerRow, {
                dryRun: Boolean(dry_run),
                limit: Math.max(1, Number(limit) || DEFAULT_ROUTER_BATCH),
                kick: Boolean(kick),
                sendSms: Boolean(send_sms),
                retryFailed: Boolean(retry_failed),
                req,
            });

        await logEvent(req, routerRow.id, `run_${step}`, result.failed ? 'warning' : 'success', describeRun(step, result), result);
        res.json({ success: true, router: { id: routerRow.id, name: routerRow.router_name }, step, ...result });
    } catch (error) {
        console.error(`Plan migration step ${step} failed:`, error);
        await logEvent(req, req.body?.router_id, `run_${step}`, 'error', `Step "${step}"${dry_run ? ' (dry run)' : ''} failed: ${error.message || error}`);
        res.status(error.status || 500).json({ success: false, message: error.message || String(error) });
    }
});

// Progress for one router
router.get('/status', verifyToken, async (req, res) => {
    try {
        await ensureTables();
        const routerRow = await loadRouterWithAccess(req, res);
        if (!routerRow) return;

        const [counts] = await db.query(`
            SELECT db_status, router_status, sms_status, COUNT(*) AS total
            FROM plan_migration_log WHERE router_id = ?
            GROUP BY db_status, router_status, sms_status
        `, [routerRow.id]);
        const [failures] = await db.query(`
            SELECT client_id, secret, old_plan_name, new_plan_name, error, updated_at
            FROM plan_migration_log WHERE router_id = ? AND router_status = 'failed'
        `, [routerRow.id]);
        const [plans] = await db.query(`
            SELECT mp.action, mp.plan_id, p.plan_name, mp.old_price, mp.new_price
            FROM plan_migration_plans mp LEFT JOIN pppoe_plans p ON p.id = mp.plan_id
            WHERE mp.router_id = ?
        `, [routerRow.id]);

        res.json({ success: true, router: { id: routerRow.id, name: routerRow.router_name }, counts, plans, failures });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Rollback one router. Do step "router" first, then step "db".
router.post('/rollback', verifyToken, async (req, res) => {
    const { step, limit = 1000, kick = true } = req.body || {};

    if (!['db', 'router'].includes(step)) {
        return res.status(400).json({ success: false, message: 'step must be "router" (first) or "db"' });
    }

    try {
        await ensureTables();
        const routerRow = await loadRouterWithAccess(req, res);
        if (!routerRow) return;
        const routerId = routerRow.id;

        if (step === 'router') {
            const [rows] = await db.query(`
                SELECT * FROM plan_migration_log WHERE router_id = ? AND router_status IN ('done','failed') ORDER BY id LIMIT ?
            `, [routerId, Math.max(1, Number(limit) || 1000)]);

            const outcome = { restored: 0, failed: 0, failures: [] };
            await logEvent(req, routerId, 'rollback_router', 'warning', `Rolling back ${rows.length} clients on ${routerRow.router_name}`);
            await withSSH(routerRow, async (exec) => {
                for (const row of rows) {
                    let output;
                    try { output = await exec(setProfileCommand(row.secret, row.old_plan_name, Boolean(kick))); } catch (e) { output = e.message; }

                    if (/(^|\n)OK$/.test(output)) {
                        await db.query(`UPDATE plan_migration_log SET router_status = 'rolled_back', error = NULL WHERE id = ?`, [row.id]);
                        outcome.restored++;
                        await logEvent(req, routerId, 'client', 'warning', `${row.secret}: restored to ${row.old_plan_name}`);
                    } else {
                        await db.query(`UPDATE plan_migration_log SET error = ? WHERE id = ?`, [`rollback: ${output}`, row.id]);
                        outcome.failed++;
                        outcome.failures.push({ client_id: row.client_id, secret: row.secret, error: output });
                        await logEvent(req, routerId, 'client', 'error', `${row.secret}: rollback failed - ${output}`);
                    }
                }
            });

            await logEvent(req, routerId, 'rollback_router', outcome.failed ? 'error' : 'success',
                `Router rollback: ${outcome.restored} restored, ${outcome.failed} failed`, outcome);

            return res.json({ success: true, step, ...outcome, next: outcome.failed ? 'Fix failures and retry' : 'Run rollback step "db"' });
        }

        // step === 'db'
        const [[{ onRouter }]] = await db.query(
            `SELECT COUNT(*) AS onRouter FROM plan_migration_log WHERE router_id = ? AND router_status = 'done'`, [routerId]);
        if (onRouter > 0) {
            return res.status(409).json({ success: false, message: `${onRouter} clients are still upgraded on the router. Run rollback step "router" first.` });
        }

        const conn = await db.getConnection();
        try {
            await conn.beginTransaction();

            const [clients] = await conn.query(`
                UPDATE pppoe_clients c JOIN plan_migration_log l ON l.client_id = c.id
                SET c.plan_id = l.old_plan_id, c.plan_name = l.old_plan_name, c.rate_limit = l.old_rate_limit
                WHERE l.router_id = ?
            `, [routerId]);

            const [prices] = await conn.query(`
                UPDATE pppoe_plans p JOIN plan_migration_plans mp ON mp.plan_id = p.id AND mp.action = 'price_changed'
                SET p.plan_price = mp.old_price
                WHERE mp.router_id = ?
            `, [routerId]);

            // Remove plans this migration created, unless clients have been put on them since
            const [createdPlans] = await conn.query(`
                SELECT mp.plan_id, p.plan_name,
                       (SELECT COUNT(*) FROM pppoe_clients c WHERE c.plan_id = mp.plan_id) AS clients
                FROM plan_migration_plans mp LEFT JOIN pppoe_plans p ON p.id = mp.plan_id
                WHERE mp.router_id = ? AND mp.action = 'created'
            `, [routerId]);
            const keptPlans = [];
            for (const p of createdPlans) {
                if (p.clients > 0) { keptPlans.push(p); continue; }
                await conn.query('DELETE FROM pppoe_plans WHERE id = ?', [p.plan_id]);
            }

            await conn.query('DELETE FROM plan_migration_log WHERE router_id = ?', [routerId]);
            await conn.query(
                `DELETE FROM plan_migration_plans WHERE router_id = ? AND NOT (action = 'created' AND plan_id IN (?))`,
                [routerId, keptPlans.length ? keptPlans.map(p => p.plan_id) : [0]]
            );

            await conn.commit();
            await logEvent(req, routerId, 'rollback_db', 'success',
                `DB rollback: ${clients.affectedRows} clients restored, ${prices.affectedRows} plan prices restored, ${createdPlans.length - keptPlans.length} created plans deleted`);
            res.json({
                success: true,
                step,
                clients_restored: clients.affectedRows,
                plan_prices_restored: prices.affectedRows,
                plans_deleted: createdPlans.length - keptPlans.length,
                plans_kept_because_in_use: keptPlans,
                note: 'New router profiles (e.g. 40Mbps) are left on the router; they are unused and harmless.',
            });
        } catch (error) {
            await conn.rollback();
            throw error;
        } finally {
            conn.release();
        }
    } catch (error) {
        console.error(`Plan migration rollback ${step} failed:`, error);
        await logEvent(req, req.body?.router_id, `rollback_${step}`, 'error', `Rollback "${step}" failed: ${error.message || error}`);
        res.status(500).json({ success: false, message: error.message || String(error) });
    }
});

// ---------------------------------------------------------------------------
// Read-only endpoints for the Speed Upgrade page
// ---------------------------------------------------------------------------

// The logged in user, as the server sees the token
router.get('/me', verifyToken, async (req, res) => {
    try {
        const [rows] = await db.query('SELECT id, name, email, user_type, company_id FROM users WHERE id = ?', [req.userId]);
        const user = rows[0] || { id: req.userId, user_type: req.userType, company_id: req.company_id };
        res.json({
            success: true,
            user,
            can_migrate: ['superadmin', 'admin'].includes(req.userType),
            scope: req.userType === 'superadmin' ? 'all routers' : 'routers of your company',
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// Every router the user may migrate, with progress counts
router.get('/overview', verifyToken, async (req, res) => {
    if (!['superadmin', 'admin'].includes(req.userType)) {
        return res.status(403).json({ success: false, message: 'Only superadmin or admin can view the migration' });
    }

    try {
        await ensureTables();
        const scoped = req.userType !== 'superadmin';
        const [routers] = await db.query(
            `SELECT id, router_name, ip_address, company_id FROM routers ${scoped ? 'WHERE company_id = ?' : ''} ORDER BY router_name`,
            scoped ? [req.company_id] : []
        );

        const [clientCounts] = await db.query('SELECT router_id, COUNT(*) AS total FROM pppoe_clients GROUP BY router_id');
        const [logCounts] = await db.query(`
            SELECT router_id,
                   COUNT(*) AS logged,
                   SUM(router_status = 'pending') AS pending,
                   SUM(router_status = 'done') AS upgraded,
                   SUM(router_status = 'failed') AS failed,
                   SUM(router_status = 'rolled_back') AS rolled_back,
                   SUM(sms_status = 'sent') AS sms_sent,
                   SUM(sms_status = 'failed') AS sms_failed
            FROM plan_migration_log GROUP BY router_id
        `);
        const [planCounts] = await db.query(`
            SELECT router_id, SUM(action = 'created') AS created, SUM(action = 'price_changed') AS repriced
            FROM plan_migration_plans GROUP BY router_id
        `);
        const [lastEvents] = await db.query(`
            SELECT e.router_id, e.action, e.level, e.message, e.created_at
            FROM plan_migration_events e
            JOIN (SELECT router_id, MAX(id) AS id FROM plan_migration_events WHERE router_id IS NOT NULL GROUP BY router_id) m ON m.id = e.id
        `);
        const [backups] = await db.query(`
            SELECT router_id, MAX(created_at) AS at FROM plan_migration_events
            WHERE action = 'backup' AND level = 'success' AND router_id IS NOT NULL GROUP BY router_id
        `);

        const byRouter = (list) => Object.fromEntries(list.map(r => [r.router_id, r]));
        const clientsBy = byRouter(clientCounts), logBy = byRouter(logCounts), plansBy = byRouter(planCounts);
        const eventBy = byRouter(lastEvents), backupBy = byRouter(backups);
        const n = (v) => Number(v || 0);

        const rows = routers.map((r) => {
            const l = logBy[r.id] || {};
            const counts = {
                clients: n(clientsBy[r.id]?.total),
                logged: n(l.logged), pending: n(l.pending), upgraded: n(l.upgraded), failed: n(l.failed),
                rolled_back: n(l.rolled_back), sms_sent: n(l.sms_sent), sms_failed: n(l.sms_failed),
                plans_created: n(plansBy[r.id]?.created), plans_repriced: n(plansBy[r.id]?.repriced),
            };

            let phase = 'not_started';
            if (counts.rolled_back > 0 && counts.upgraded === 0 && counts.pending === 0) phase = 'rolled_back';
            else if (counts.logged > 0 && counts.pending === 0 && counts.failed === 0) phase = 'complete';
            else if (counts.failed > 0 && counts.pending === 0) phase = 'needs_attention';
            else if (counts.upgraded > 0 || counts.failed > 0) phase = 'router_in_progress';
            else if (counts.logged > 0 || counts.plans_created > 0 || counts.plans_repriced > 0) phase = 'db_done';

            return {
                ...r,
                ...counts,
                phase,
                router_backup_at: backupBy[r.id]?.at || null,
                last_event: eventBy[r.id] || null,
            };
        });

        const sum = (key) => rows.reduce((t, r) => t + r[key], 0);
        res.json({
            success: true,
            backup_tables: {
                [BACKUP_PLANS_TABLE]: await tableExists(BACKUP_PLANS_TABLE),
                [BACKUP_CLIENTS_TABLE]: await tableExists(BACKUP_CLIENTS_TABLE),
            },
            totals: {
                routers: rows.length,
                routers_complete: rows.filter(r => r.phase === 'complete').length,
                routers_started: rows.filter(r => r.phase !== 'not_started').length,
                clients: sum('clients'),
                logged: sum('logged'),
                upgraded: sum('upgraded'),
                pending: sum('pending'),
                failed: sum('failed'),
                sms_sent: sum('sms_sent'),
                sms_failed: sum('sms_failed'),
                plans_created: sum('plans_created'),
            },
            config: { speed_shift: SPEED_SHIFT, new_prices: NEW_PRICES, weekly_package: WEEKLY_PACKAGE },
            routers: rows,
        });
    } catch (error) {
        console.error('Plan migration overview failed:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Activity log (newest first) and the latest client changes. Pass after_id to only get new events.
router.get('/events', verifyToken, async (req, res) => {
    if (!['superadmin', 'admin'].includes(req.userType)) {
        return res.status(403).json({ success: false, message: 'Only superadmin or admin can view the migration' });
    }

    try {
        await ensureTables();
        const routerId = Number(req.query.router_id) || null;
        const afterId = Number(req.query.after_id) || 0;
        const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
        const scoped = req.userType !== 'superadmin';

        if (routerId) {
            const routerRow = await loadRouterWithAccess(req, res);
            if (!routerRow) return;
        }

        const where = ['e.id > ?'];
        const params = [afterId];
        if (routerId) { where.push('e.router_id = ?'); params.push(routerId); }
        if (scoped) {
            where.push('(e.router_id IN (SELECT id FROM routers WHERE company_id = ?) OR e.user_id = ?)');
            params.push(req.company_id, req.userId);
        }

        const [events] = await db.query(`
            SELECT e.id, e.router_id, r.router_name, e.action, e.level, e.message, e.created_at,
                   u.name AS user_name, u.email AS user_email
            FROM plan_migration_events e
            LEFT JOIN users u ON u.id = e.user_id
            LEFT JOIN routers r ON r.id = e.router_id
            WHERE ${where.join(' AND ')}
            ORDER BY e.id DESC LIMIT ?
        `, [...params, limit]);

        let clients = [];
        if (routerId) {
            [clients] = await db.query(`
                SELECT client_id, secret, old_plan_name, new_plan_name, old_mbps, new_mbps, plan_fee,
                       router_status, sms_status, error, updated_at
                FROM plan_migration_log WHERE router_id = ?
                ORDER BY (router_status = 'failed') DESC, updated_at DESC LIMIT 100
            `, [routerId]);
        }

        res.json({ success: true, events, clients });
    } catch (error) {
        console.error('Plan migration events failed:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

module.exports = router;
