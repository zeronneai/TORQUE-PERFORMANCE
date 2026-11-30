// Winter Special, server side (NOT an endpoint). Client copy: src/lib/winter.js.
// $415/month subscription, 1 session per day (31 sessions per period), sold until Jan 31, 2027.
// The Stripe price is created once on first checkout and found again by its lookup_key,
// so nothing has to be set up by hand in Stripe.
export const WINTER_NAME = 'Winter Special';
export const WINTER_LOOKUP = 'torque_winter_special_415_monthly';
export const WINTER_SESSIONS = 31;
export const WINTER_SALES_END = new Date('2027-02-01T00:00:00-07:00');
export const WINTER_INFO = { sessions: WINTER_SESSIONS, name: WINTER_NAME, months: 1, billing_type: 'winter', term_months: null };

let cached = null;
export async function winterPriceId(stripe) {
  if (cached) return cached;
  const found = await stripe.prices.list({ lookup_keys: [WINTER_LOOKUP], active: true, limit: 1 });
  if (found.data[0]) return (cached = found.data[0].id);
  const product = await stripe.products.create({ name: 'Torque Winter Special', description: 'Unlimited training, 1 session per day, all age groups. Billed monthly.' });
  const price = await stripe.prices.create({
    product: product.id, currency: 'usd', unit_amount: 41500, recurring: { interval: 'month' },
    lookup_key: WINTER_LOOKUP, nickname: 'Winter Special $415/mo',
  });
  return (cached = price.id);
}

// True when a Stripe price id is the Winter Special price.
const seen = new Map();
export async function isWinterPrice(stripe, priceId) {
  if (!priceId || !priceId.startsWith('price_')) return false;
  if (seen.has(priceId)) return seen.get(priceId);
  let ok = false;
  try { ok = (await stripe.prices.retrieve(priceId)).lookup_key === WINTER_LOOKUP } catch { ok = false }
  seen.set(priceId, ok);
  return ok;
}
