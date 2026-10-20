// Shared PPPoE renewal pricing.
// Monthly plans can be renewed per month (fee), per week (fee / 4) or per day (fee / 30).
// Weekly plans can be renewed per week (fee) or per day (fee / validity days).
// Rates are rounded up to whole shillings and any remainder smaller than a day's rate is lost.
const moment = require('moment-timezone');

const MONTH_DAYS = 30;
const WEEK_DAYS = 7;

// Plans with a validity below 28 (e.g. the 7 day weekly package) are treated as short plans,
// everything else (30 days, 720 hours, empty) is treated as a monthly plan.
function getPlanCycleDays(plan) {
    const validity = Number(plan?.plan_validity);
    if (validity >= 1 && validity < 28) return validity;
    if (/week/i.test(plan?.plan_name || '')) return WEEK_DAYS;
    return MONTH_DAYS;
}

function getRenewalUnits(planFee, cycleDays) {
    const fee = Number(planFee);

    if (cycleDays >= 28) {
        return [
            { period: 'month', days: MONTH_DAYS, price: Math.ceil(fee) },
            { period: 'week', days: WEEK_DAYS, price: Math.ceil(fee / 4) },
            { period: 'day', days: 1, price: Math.ceil(fee / MONTH_DAYS) },
        ];
    }

    return [
        { period: 'week', days: cycleDays, price: Math.ceil(fee) },
        { period: 'day', days: 1, price: Math.ceil(fee / cycleDays) },
    ];
}

// Greedy split of an amount into months, then weeks, then days.
function computeExtension({ planFee, cycleDays, amountPaid }) {
    const units = getRenewalUnits(planFee, cycleDays);
    let remaining = Math.floor(Number(amountPaid));
    let totalDays = 0;
    const breakdown = [];

    for (const unit of units) {
        if (!unit.price) continue;
        const count = Math.floor(remaining / unit.price);
        if (count > 0) {
            breakdown.push({ period: unit.period, count });
            totalDays += count * unit.days;
            remaining -= count * unit.price;
        }
    }

    return {
        totalDays,
        breakdown,
        leftover: remaining,
        minimumAmount: units[units.length - 1].price,
        rates: Object.fromEntries(units.map(u => [u.period, u.price])),
    };
}

// Price and days for an explicit choice, e.g. { period: 'week', count: 2 } (used by STK push).
function priceForPeriod({ planFee, cycleDays, period, count = 1 }) {
    const units = getRenewalUnits(planFee, cycleDays);
    const unit = units.find(u => u.period === period) || units[0];
    const n = Math.max(1, Math.floor(Number(count) || 1));

    return {
        period: unit.period,
        count: n,
        amount: unit.price * n,
        totalDays: unit.days * n,
        breakdown: [{ period: unit.period, count: n }],
    };
}

// New end date: extend from the current end date, or from now if already expired.
function computeNewEndDate(currentEndDate, totalDays) {
    const now = moment.tz('Africa/Nairobi');
    const currentEnd = currentEndDate ? moment.tz(currentEndDate, 'Africa/Nairobi') : null;
    const base = currentEnd && currentEnd.isAfter(now) ? currentEnd : now;
    return base.clone().add(totalDays, 'days');
}

function describeBreakdown(breakdown) {
    return breakdown
        .map(({ period, count }) => `${count} ${period}${count > 1 ? 's' : ''}`)
        .join(', ');
}

function formatExpiry(date) {
    return moment.tz(date, 'Africa/Nairobi').format('ddd DD MMM YYYY, hh:mm A');
}

function buildRenewalSms({ amountPaid, planName, breakdown, newEndDate }) {
    return `Payment of Kes ${Number(amountPaid).toLocaleString('en-KE')} received. ` +
        `Your ${planName} internet has been extended by ${describeBreakdown(breakdown)}. ` +
        `Next expiry: ${formatExpiry(newEndDate)}. Thank you.`;
}

module.exports = {
    MONTH_DAYS,
    WEEK_DAYS,
    getPlanCycleDays,
    getRenewalUnits,
    computeExtension,
    priceForPeriod,
    computeNewEndDate,
    describeBreakdown,
    formatExpiry,
    buildRenewalSms,
};
