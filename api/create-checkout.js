import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { handleTeamCheckout } from './_team.js';
import { winterPriceId, WINTER_SALES_END } from './_winter.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const SUCCESS_URL = 'https://app.torquebaseball.us/?payment=success';
const CANCEL_URL  = 'https://app.torquebaseball.us';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Torque Team monthly subscription (separate flow, needs an active package).
  if (req.body?.kind === 'team') {
    try {
      return await handleTeamCheckout(req, res, { stripe, supabase });
    } catch (err) {
      console.error('[create-checkout] team error:', err.message);
      return res.status(500).json({ error: 'Could not start checkout.' });
    }
  }

  let { userId, kidName, priceId, sibling, billingType } = req.body;

  // Winter Special: monthly subscription at $415, sold until Jan 31, 2027. No sibling coupon.
  const winter = billingType === 'winter' || priceId === 'winter';
  if (winter) {
    if (new Date() >= WINTER_SALES_END) return res.status(400).json({ error: 'The Winter Special is no longer available.' });
    try { priceId = await winterPriceId(stripe); billingType = 'winter'; sibling = false; }
    catch (e) { console.error('[create-checkout] winter price:', e.message); return res.status(500).json({ error: 'Could not start checkout.' }); }
  }
  if (!userId || !kidName || !priceId) {
    return res.status(400).json({ error: 'Missing required fields: userId, kidName, priceId' });
  }

  try {
    const ref = encodeURIComponent(`${userId}__${kidName}__${priceId}`);

    // One-time upfront payments (no autopay): 'annual' (12-month lump sum) and 'stand'
    // (month-to-month, renewed manually). 'm6'/'m12' stay recurring subscriptions.
    // Webhook keys expiry off priceId (PRICE_INFO.months), NOT session.mode — must stay in sync.
    const mode = (billingType === 'annual' || billingType === 'stand') ? 'payment' : 'subscription';   // 'winter' = subscription

    const sessionParams = {
      mode,
      line_items:          [{ price: priceId, quantity: 1 }],
      client_reference_id: ref,
      success_url:         SUCCESS_URL,
      cancel_url:          CANCEL_URL,
    };

    if (winter) {
      sessionParams.subscription_data = { metadata: { torque_package: 'Winter Special', kid_name: kidName } };
    } else if (sibling) {
      // Locks 50% sibling coupon — hides the promo-code field so it can't be removed.
      // Never set both discounts and allow_promotion_codes (Stripe rejects it).
      sessionParams.discounts = [{ coupon: 'A5V5CD9F' }];
    } else {
      // First child: allow promo codes (e.g. MLBSUMMER). Works in both payment + subscription mode.
      sessionParams.allow_promotion_codes = true;
    }

    const session = await stripe.checkout.sessions.create(sessionParams);
    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error('[create-checkout] Error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}
