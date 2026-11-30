import Stripe from 'stripe';
import { createClient } from '@supabase/supabase-js';
import { teamCheckoutCompleted, teamInvoicePaid, teamSubUpdated, teamPaymentFailed } from './_team.js';
import { isWinterPrice, WINTER_INFO } from './_winter.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.VITE_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export const config = { api: { bodyParser: false } };

async function getRawBody(readable) {
  const chunks = [];
  for await (const chunk of readable) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

// Sessions + initial expiry window per price ID.
//   months: how far out expires_at is set on the FIRST checkout.session.completed.
//     stand (month-to-month, one-time)  → 1   m6/m12 (subscription) → 1 (then invoice.payment_succeeded resets +1 each cycle)
//     annual (one-time lump sum)         → 12
// NOTE: billing type is encoded by the priceId itself (each billing type has its own price ID),
// so we no longer infer expiry from session.mode — see checkout.session.completed handler.
// billing_type/term_months added so every membership can record its plan at write
// time (see checkout.session.completed, invoice.payment_succeeded, verify-payment).
//   stand  → month-to-month, term_months null   m6 → 6   m12 → 12   annual → 12 (prepaid)
// Sessions per package as set in the app (Families > Manage). Used on renewals.
const APP_PACKAGE_SESSIONS = { 'Package A': 4, 'Package AA': 8, 'Package AAA': 12, 'Package MLB': 20, 'Winter Special': 31 };

const PRICE_INFO = {
  // PACKAGE A (live)
  'price_1Tk92RAPTWbxe0YyE8zgXLet': { sessions: 4,  name: 'Package A',   months: 1,  billing_type: 'stand',  term_months: null }, // stand (one-time)
  'price_1TLqDdAPTWbxe0YytEOlF7ZH': { sessions: 4,  name: 'Package A',   months: 1,  billing_type: 'stand',  term_months: null }, // stand — legacy recurring — kept for existing subs
  'price_1TLqDmAPTWbxe0YyqbHEcuFr': { sessions: 4,  name: 'Package A',   months: 1,  billing_type: 'm6',     term_months: 6    }, // m6
  'price_1TLqDmAPTWbxe0YysigUumPn': { sessions: 4,  name: 'Package A',   months: 1,  billing_type: 'm12',    term_months: 12   }, // m12
  'price_1TLqDlAPTWbxe0YyljY5WD6Y': { sessions: 4,  name: 'Package A',   months: 12, billing_type: 'annual', term_months: 12   }, // annual
  // PACKAGE AA (live)
  'price_1Tk92RAPTWbxe0Yy4zaPZkvx': { sessions: 8,  name: 'Package AA',  months: 1,  billing_type: 'stand',  term_months: null }, // stand (one-time)
  'price_1TLqDgAPTWbxe0Yy7yaP3VX3': { sessions: 8,  name: 'Package AA',  months: 1,  billing_type: 'stand',  term_months: null }, // stand — legacy recurring — kept for existing subs
  'price_1TLqDkAPTWbxe0YyZu4hFrI3': { sessions: 8,  name: 'Package AA',  months: 1,  billing_type: 'm6',     term_months: 6    }, // m6
  'price_1TLqDjAPTWbxe0YyTsqaUdt5': { sessions: 8,  name: 'Package AA',  months: 1,  billing_type: 'm12',    term_months: 12   }, // m12
  'price_1TLqDkAPTWbxe0YykcsrB50f': { sessions: 8,  name: 'Package AA',  months: 12, billing_type: 'annual', term_months: 12   }, // annual
  // PACKAGE AAA (live)
  'price_1Tk92RAPTWbxe0YyM8hl6j9s': { sessions: 12, name: 'Package AAA', months: 1,  billing_type: 'stand',  term_months: null }, // stand (one-time)
  'price_1TLqDhAPTWbxe0YyXXJQZrh7': { sessions: 12, name: 'Package AAA', months: 1,  billing_type: 'stand',  term_months: null }, // stand — legacy recurring — kept for existing subs
  'price_1TLqDkAPTWbxe0YydXEB3YqT': { sessions: 12, name: 'Package AAA', months: 1,  billing_type: 'm6',     term_months: 6    }, // m6
  'price_1TLqDjAPTWbxe0YyuyUujCu4': { sessions: 12, name: 'Package AAA', months: 1,  billing_type: 'm12',    term_months: 12   }, // m12
  'price_1TLqDkAPTWbxe0Yy8UHtMvEJ': { sessions: 12, name: 'Package AAA', months: 12, billing_type: 'annual', term_months: 12   }, // annual
  // PACKAGE MLB (live)
  'price_1Tk92SAPTWbxe0YyRaxsup9N': { sessions: 20, name: 'Package MLB', months: 1,  billing_type: 'stand',  term_months: null }, // stand (one-time)
  'price_1TLqDdAPTWbxe0YydO64XMLw': { sessions: 20, name: 'Package MLB', months: 1,  billing_type: 'stand',  term_months: null }, // stand — legacy recurring — kept for existing subs
  'price_1TLqDlAPTWbxe0YyEIZi7YR5': { sessions: 20, name: 'Package MLB', months: 1,  billing_type: 'm6',     term_months: 6    }, // m6
  'price_1TLqDjAPTWbxe0YyVQxRaHFs': { sessions: 20, name: 'Package MLB', months: 1,  billing_type: 'm12',    term_months: 12   }, // m12
  'price_1TLqDjAPTWbxe0Yy6fRLwlFM': { sessions: 20, name: 'Package MLB', months: 12, billing_type: 'annual', term_months: 12   }, // annual
};

function addMonths(unixTs, months) {
  const d = new Date(unixTs * 1000);
  d.setMonth(d.getMonth() + months);
  return d.toISOString();
}

// ── Admin email alert via Resend REST API ────────────────────────────────────
async function sendAlert({ subject, parentId, kidName, priceId, sessionId, errorMsg }) {
  const to     = process.env.ADMIN_ALERT_EMAIL;
  const apiKey = process.env.RESEND_API_KEY;
  if (!to || !apiKey) {
    console.warn('[webhook] sendAlert skipped — ADMIN_ALERT_EMAIL or RESEND_API_KEY not set');
    return;
  }
  const text = [
    '❌ A Stripe webhook event failed to process a payment.',
    '',
    `Error      : ${errorMsg  || '—'}`,
    `Session ID : ${sessionId || '—'}`,
    `Parent ID  : ${parentId  || '—'}`,
    `Kid name   : ${kidName   || '—'}`,
    `Price ID   : ${priceId   || '—'}`,
    '',
    'Check the Stripe Dashboard and update Supabase manually if needed.',
  ].join('\n');
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL || 'Torque Alerts <alerts@torqueperformance.app>',
        to,
        subject,
        text,
      }),
    });
    if (!r.ok) console.error('[webhook] sendAlert HTTP error:', r.status, await r.text());
  } catch (e) {
    console.error('[webhook] sendAlert failed:', e.message);
  }
}

// PRICE_INFO, plus the Winter Special price (created on the fly, found by its lookup_key).
async function priceInfo(priceId) {
  return PRICE_INFO[priceId] || ((await isWinterPrice(stripe, priceId)) ? WINTER_INFO : undefined);
}

async function upsertMembership({ parentId, kidName, priceId, ts, stripeSessionId, stripePaymentId }) {
  const info = await priceInfo(priceId);
  if (!info) {
    const errorMsg = `unrecognized price ID "${priceId}" — add it to PRICE_INFO`;
    console.error(`[webhook] UNRECOGNIZED PRICE ID: "${priceId}" — parent: ${parentId}, kid: ${kidName}, session: ${stripeSessionId}. Add this price ID to PRICE_INFO to process the payment.`);
    sendAlert({
      subject:  `⚠️ Torque webhook failed - ${kidName || stripeSessionId}`,
      parentId, kidName, priceId, sessionId: stripeSessionId,
      errorMsg,
    }).catch(() => {});
    return;
  }

  const purchasedAt = new Date(ts * 1000).toISOString();
  const expiresAt   = addMonths(ts, info.months); // months is per-billing-type (see PRICE_INFO)
  const isAnnual    = info.months === 12;          // for logging only

  const { data: existing } = await supabase
    .from('player_memberships')
    .select('id, stripe_payment_id')
    .eq('parent_id', parentId)
    .ilike('kid_name', kidName)
    .maybeSingle();

  // Upgrade cleanup: if this kid was on a different recurring subscription, cancel it so
  // the old plan stops billing alongside the new one. Prorate credits unused time to the
  // customer's Stripe balance. Never throw — the membership write must still succeed.
  const oldPaymentId = existing?.stripe_payment_id;
  if (oldPaymentId?.startsWith('sub_') && oldPaymentId !== stripePaymentId) {
    try {
      await stripe.subscriptions.cancel(oldPaymentId, { prorate: true });
      console.log(`✅ Cancelled superseded subscription ${oldPaymentId} for ${kidName}`);
    } catch (e) {
      console.error(`[webhook] Failed to cancel old subscription ${oldPaymentId}:`, e.message);
    }
  }

  // Always replace sessions_total with the package amount and reset sessions_used to 0,
  // regardless of what the member had remaining before.
  const payload = {
    sessions_total:    info.sessions,
    sessions_used:     0,
    package_name:      info.name,
    stripe_payment_id: stripePaymentId,
    stripe_session_id: stripeSessionId,
    status:            'active',
    purchased_at:      purchasedAt,
    expires_at:        expiresAt,
    // ── Plan/term fields (first checkout = commitment start) ──
    stripe_price_id:   priceId,
    billing_type:      info.billing_type,
    term_months:       info.term_months,
    term_start:        info.term_months ? purchasedAt : null,
    term_end:          info.term_months ? addMonths(ts, info.term_months) : null,
  };

  if (existing) {
    const { error } = await supabase.from('player_memberships').update(payload).eq('id', existing.id);
    if (error) throw error;
    console.log(`✅ Updated — ${info.sessions} sessions → ${kidName} (${isAnnual ? 'annual' : 'monthly'}, exp ${expiresAt.slice(0,10)})`);
  } else {
    const { error } = await supabase.from('player_memberships').insert({ ...payload, parent_id: parentId, kid_name: kidName });
    if (error) throw error;
    console.log(`✅ Inserted — ${info.sessions} sessions → ${kidName} (${isAnnual ? 'annual' : 'monthly'})`);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const sig = req.headers['stripe-signature'];
  let event;
  try {
    const rawBody = await getRawBody(req);
    event = stripe.webhooks.constructEvent(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('[webhook] Signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Populated as we parse the event so the catch block can include context in the alert.
  let _alertCtx = {};

  try {
    // ── Initial checkout (one-time or first subscription payment) ──
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;

      // ── PROMO / EVENT PAYMENT — handled FIRST and returned, so an event payment
      //    NEVER falls through into the membership (client_reference_id) logic below.
      //    Keyed on metadata.type set by api/create-event-checkout.js.
      if (session.metadata?.type === 'promo_event') {
        const regId = session.metadata.registration_id;
        _alertCtx = { sessionId: session.id, kidName: `promo:${regId}` };
        const { error: pErr } = await supabase
          .from('promo_registrations')
          .update({
            status:            'paid',
            stripe_payment_id: session.payment_intent,
            paid_at:           new Date().toISOString(),
          })
          .eq('id', regId)
          .neq('status', 'paid');            // idempotent — duplicate webhooks are no-ops
        if (pErr) { console.error('[webhook] promo_event mark-paid failed:', regId, pErr.message); throw pErr; }
        console.log(`✅ Promo registration paid — ${regId} (session ${session.id})`);
        return res.status(200).json({ received: true });
      }

      // ── TORQUE TEAM SUBSCRIPTION: isolated from membership logic (api/_team.js).
      if (session.metadata?.type === 'team') {
        _alertCtx = { sessionId: session.id, kidName: `team:${session.metadata.kid_name}` };
        await teamCheckoutCompleted(session, supabase, stripe);
        console.log(`✅ Torque Team joined: ${session.metadata.kid_name} (${session.metadata.team_age}U)`);
        return res.status(200).json({ received: true });
      }

      // ── CANCELLATION FEE PAID — handled FIRST and returned, isolated from membership/promo
      //    logic. The subscription is cancelled ONLY here, AFTER the fee payment succeeded.
      if (session.metadata?.type === 'cancellation') {
        const md = session.metadata;
        _alertCtx = { sessionId: session.id, kidName: `cancel:${md.kid_name || md.membership_id}` };

        // Idempotency: cancel_effective_at is our "already processed" marker.
        const { data: mrow } = await supabase.from('player_memberships')
          .select('id, cancel_effective_at').eq('id', md.membership_id).maybeSingle();
        if (!mrow) { console.error('[webhook] cancellation — membership not found', md.membership_id); return res.status(200).json({ received: true }); }
        if (mrow.cancel_effective_at) { console.log('[webhook] cancellation already processed —', md.membership_id); return res.status(200).json({ received: true }); }

        const feeCents = md.fee_cents ? parseInt(md.fee_cents, 10) : 0;
        let effectiveIso = null;
        try {
          if (md.cancel_mode === 'immediate') {                       // m6 buyout → cancel now
            await stripe.subscriptions.cancel(md.subscription_id);
            effectiveIso = new Date().toISOString();
          } else {                                                     // m12 → cancel at period end
            const upd = await stripe.subscriptions.update(md.subscription_id, { cancel_at_period_end: true });
            effectiveIso = upd.current_period_end ? new Date(upd.current_period_end * 1000).toISOString() : null;
          }
        } catch (cancelErr) {
          const msg = cancelErr.message || '';
          if (!/no such subscription|resource_missing|already.*cancel/i.test(msg)) {
            // PAID but cancel failed → record the payment, alert the owner, do NOT mark
            // effective (so Stripe's retry re-attempts the cancel). Never silent.
            await supabase.from('player_memberships').update({
              cancel_requested_at:     new Date().toISOString(),
              cancel_fee_cents:        feeCents,
              cancel_contract_version: md.contract_version || null,
            }).eq('id', md.membership_id);
            await sendAlert({
              subject:  `⚠️ Torque cancellation — PAID but sub cancel FAILED (${md.kid_name || md.membership_id})`,
              kidName:  md.kid_name, sessionId: session.id,
              errorMsg: `Parent PAID the cancellation fee ($${(feeCents/100).toFixed(2)}) but cancelling subscription ${md.subscription_id} failed: ${msg}. Cancel it manually in Stripe.`,
            }).catch(() => {});
            throw cancelErr;   // 500 → Stripe retries this webhook
          }
          effectiveIso = new Date().toISOString();   // already gone → treat as cancelled now
        }

        await supabase.from('player_memberships').update({
          cancel_requested_at:     new Date().toISOString(),
          cancel_effective_at:     effectiveIso,
          cancel_fee_cents:        feeCents,
          cancel_contract_version: md.contract_version || null,
        }).eq('id', md.membership_id);
        console.log(`✅ Cancellation paid + scheduled (${md.cancel_mode}) — ${md.kid_name || md.membership_id}, effective ${effectiveIso}`);
        return res.status(200).json({ received: true });
      }

      const ref   = decodeURIComponent(session.client_reference_id || '');
      const parts = ref.split('__');

      if (parts.length < 2 || !parts[0] || !parts[1]) {
        const errorMsg = `missing/invalid client_reference_id: "${ref || '(empty)'}"`;
        console.error('[webhook] checkout.session.completed —', errorMsg, '| session:', session.id);
        sendAlert({
          subject:  `⚠️ Torque webhook failed - ${session.id}`,
          sessionId: session.id,
          errorMsg,
        }).catch(() => {});
        return res.status(200).json({ received: true });
      }

      const [parentId, kidName] = parts;
      let priceId = parts[2];

      // Fallback: if priceId is absent from ref, retrieve it from line items
      if (!priceId) {
        try {
          const items = await stripe.checkout.sessions.listLineItems(session.id, { limit: 1 });
          priceId = items.data[0]?.price?.id;
          console.log('[webhook] priceId resolved from line items:', priceId, '| session:', session.id);
        } catch (liErr) {
          console.error('[webhook] listLineItems error for session', session.id, liErr.message);
        }
      }

      if (!priceId) {
        const errorMsg = 'could not determine priceId from ref or line items';
        console.error('[webhook] checkout.session.completed —', errorMsg, '| session:', session.id);
        sendAlert({
          subject:  `⚠️ Torque webhook failed - ${kidName || session.id}`,
          parentId, kidName, sessionId: session.id,
          errorMsg,
        }).catch(() => {});
        return res.status(200).json({ received: true });
      }

      _alertCtx = { parentId, kidName, priceId, sessionId: session.id };

      // 'payment' mode (stand + annual) → one-time payment_intent; 'subscription' (m6/m12) → subscription id.
      // This only selects which Stripe id to store; expiry is derived from priceId in upsertMembership.
      const isOneTime       = session.mode === 'payment';
      const stripePaymentId = isOneTime ? session.payment_intent : session.subscription;

      await upsertMembership({
        parentId, kidName, priceId,
        ts:               session.created,
        stripeSessionId:  session.id,
        stripePaymentId,
      });
    }

    // ── Recurring subscription renewal ──
    else if (event.type === 'invoice.payment_succeeded') {
      const invoice = event.data.object;
      if (!invoice.subscription) return res.status(200).json({ received: true });

      const subId  = invoice.subscription;

      // Resolve price + paid-through date from the SUBSCRIPTION itself (an API call
      // that uses the library's pinned version), which is immune to invoice-object
      // shape changes when the account's webhook API version bumps. Only fall back
      // to the invoice line-item price if the retrieve fails.
      let priceId = null;
      let periodEndTs = null;    // Unix seconds — the actual paid-through date
      let subCreatedTs = null;   // Unix seconds — commitment start (for term_start backfill only)
      try {
        const sub = await stripe.subscriptions.retrieve(subId);
        // Torque Team renewals never touch player_memberships.
        if (sub.metadata?.type === 'team') {
          _alertCtx = { kidName: `team:${sub.metadata.kid_name}`, sessionId: subId };
          try { await teamInvoicePaid(sub, supabase); }
          catch (teamErr) { teamErr._team = true; throw teamErr; }   // surfaces as 500 + alert, Stripe retries
          console.log(`✅ Torque Team month paid: ${sub.metadata.kid_name}`);
          return res.status(200).json({ received: true });
        }
        priceId      = sub.items?.data?.[0]?.price?.id ?? null;
        periodEndTs  = sub.current_period_end ?? null;
        subCreatedTs = sub.created ?? null;
      } catch (e) {
        if (e._team) throw e;
        console.error('[webhook] subscription retrieve failed:', subId, e.message);
      }
      if (!priceId) priceId = invoice.lines?.data?.[0]?.price?.id ?? null;  // secondary fallback
      let info = await priceInfo(priceId);

      const { data: existing } = await supabase
        .from('player_memberships')
        .select('id, kid_name, term_start, package_name')
        .eq('stripe_payment_id', subId)
        .maybeSingle();

      let record = existing;

      if (!record) {
        // Fallback for manual members: retrieve checkout session to get client_reference_id
        try {
          const sessions = await stripe.checkout.sessions.list({ subscription: subId, limit: 1 });
          const cs = sessions.data[0];
          if (cs?.client_reference_id) {
            const parts = decodeURIComponent(cs.client_reference_id).split('__');
            if (parts.length === 3) {
              const [parentId, kidName] = parts;
              const { data: byName } = await supabase
                .from('player_memberships')
                .select('id, kid_name, term_start, package_name')
                .eq('parent_id', parentId)
                .ilike('kid_name', kidName)
                .maybeSingle();
              if (byName) record = byName;
            }
          }
        } catch (fbErr) {
          console.error('[webhook] Fallback lookup error:', fbErr.message);
        }
      }

      if (!record) {
        console.log('[webhook] invoice.payment_succeeded — no record for sub:', subId);
        return res.status(200).json({ received: true });
      }

      _alertCtx = { kidName: record.kid_name, priceId, sessionId: subId };

      // Custom price made by hand in Stripe (not in PRICE_INFO): renew with the package set in the app.
      if (!info && APP_PACKAGE_SESSIONS[record.package_name]) {
        info = { sessions: APP_PACKAGE_SESSIONS[record.package_name], name: record.package_name, custom: true };
        console.log(`[webhook] renewal with custom price ${priceId}: using app package ${record.package_name}`);
      }

      if (!info) {
        // Don't fail silently — alert so any future price/shape break surfaces immediately.
        console.error('[webhook] renewal — unresolved price for sub', subId, '— priceId:', priceId);
        await sendAlert({
          subject:  `⚠️ Torque renewal — unresolved price for ${record.kid_name || subId}`,
          kidName:  record.kid_name, priceId, sessionId: subId,
          errorMsg: `Could not resolve PRICE_INFO on a renewal (priceId="${priceId}"). Sessions/expiry were NOT updated — review this member manually.`,
        }).catch(() => {});
        return res.status(200).json({ received: true });  // 200 AFTER alerting (avoid endless Stripe retries)
      }

      // Paid-through date straight from Stripe (current_period_end) — immune to
      // billing-interval and invoice-shape changes. Fall back to +1 month only if
      // the subscription retrieve didn't yield a period end.
      const expiresAt = periodEndTs
        ? new Date(periodEndTs * 1000).toISOString()
        : addMonths(invoice.created, 1);

      // ── Plan fields on renewal ──
      // price/billing_type/term_months don't change between cycles → safe to refresh each time.
      // term_start is FIXED at the commitment start and must NEVER be overwritten on a renewal.
      // Only fill term_start/term_end when the row has none yet (rows that existed before this
      // change), deriving the commitment start from the subscription's created date. If the row
      // already has a term_start, both fields are omitted here and left exactly as they are.
      const planUpdate = info.custom ? { stripe_price_id: priceId } : {
        stripe_price_id: priceId,
        billing_type:    info.billing_type,
        term_months:     info.term_months,
      };
      if (!info.custom && !record.term_start && info.term_months && subCreatedTs) {
        planUpdate.term_start = new Date(subCreatedTs * 1000).toISOString();
        planUpdate.term_end   = addMonths(subCreatedTs, info.term_months);
      }

      // The package set in the app wins over the Stripe price (coaches can move a
      // player to another package in Families > Manage without touching Stripe).
      const renewSessions = APP_PACKAGE_SESSIONS[record.package_name] ?? info.sessions;
      if (renewSessions !== info.sessions) console.log(`[webhook] renewal keeps app package ${record.package_name} (${renewSessions} sessions) over Stripe price ${info.name}`);

      const { error } = await supabase.from('player_memberships').update({
        sessions_total:    renewSessions,
        sessions_used:     0,
        status:            'active',
        stripe_payment_id: subId,
        purchased_at:      new Date(invoice.created * 1000).toISOString(),
        expires_at:        expiresAt,
        ...planUpdate,
      }).eq('id', record.id);

      if (error) throw error;
      console.log(`✅ Renewal${existing ? '' : ' (fallback)'} — ${renewSessions} sessions reset, expires ${expiresAt} → ${record.kid_name}`);
    }

    // ── Torque Team: card declined on a monthly charge → "payment not processed". ──
    else if (event.type === 'invoice.payment_failed') {
      const invoice = event.data.object;
      if (invoice.subscription) {
        const sub = await stripe.subscriptions.retrieve(invoice.subscription).catch(() => null);
        if (sub?.metadata?.type === 'team') {
          await teamPaymentFailed(sub.id, supabase);
          console.log(`⚠️ Torque Team payment failed: ${sub.metadata.kid_name} (sub ${sub.id})`);
        }
      }
    }

    // ── Torque Team: any status change (past_due, unpaid, back to active, cancel scheduled). ──
    else if (event.type === 'customer.subscription.updated') {
      const sub = event.data.object;
      if (sub.metadata?.type === 'team') await teamSubUpdated(sub, supabase);
    }

    // ── Promo checkout expired → release the held (pending) spot. ──
    else if (event.type === 'checkout.session.expired') {
      const session = event.data.object;
      if (session.metadata?.type === 'promo_event') {
        await supabase.from('promo_registrations')
          .update({ status: 'expired' })
          .eq('stripe_session_id', session.id)
          .eq('status', 'pending');
        console.log(`⌛ Promo reservation released (session expired) — ${session.id}`);
      }
    }

    // ── Refund on a paid promo seat → free the spot (only touches promo_registrations). ──
    else if (event.type === 'charge.refunded') {
      const charge = event.data.object;
      if (charge.refunded === true && charge.payment_intent) {
        const { data: freed } = await supabase.from('promo_registrations')
          .update({ status: 'refunded' })
          .eq('stripe_payment_id', charge.payment_intent)
          .eq('status', 'paid')
          .select('id');
        if (freed?.length) console.log(`↩️ Promo spot freed (refund) — ${freed.length} row(s), PI ${charge.payment_intent}`);
      }
    }

    // ── Subscription actually ended → finalize the membership as 'canceled'. ──
    // Fires for OUR cancellations (m6 immediate now; m12 at period end) AND for ANY
    // subscription deletion done outside the app (Stripe dashboard/portal, failed-payment
    // dunning). This is the safety net that stops canceled subs from lingering as ghosts.
    else if (event.type === 'customer.subscription.deleted') {
      const sub = event.data.object;
      const nowIso = new Date().toISOString();
      if (sub.metadata?.type === 'team') {
        await supabase.from('team_memberships')
          .update({ status: 'canceled', canceled_at: nowIso, updated_at: nowIso })
          .eq('stripe_subscription_id', sub.id).neq('status', 'canceled');
        console.log(`✅ Torque Team subscription ended: ${sub.metadata.kid_name} (sub ${sub.id})`);
        return res.status(200).json({ received: true });
      }
      const { data: rows, error: delErr } = await supabase.from('player_memberships')
        .update({ status: 'canceled', canceled_at: nowIso })
        .eq('stripe_payment_id', sub.id)
        .neq('status', 'canceled')                 // idempotent — re-delivery is a no-op
        .select('id, cancel_effective_at');
      if (delErr) { console.error('[webhook] subscription.deleted update failed:', sub.id, delErr.message); }
      else if (rows?.length) {
        // Externally-cancelled rows have no cancel_effective_at — backfill it to now.
        for (const r of rows) {
          if (!r.cancel_effective_at) await supabase.from('player_memberships').update({ cancel_effective_at: nowIso }).eq('id', r.id);
        }
        console.log(`✅ Subscription deleted — ${rows.length} membership(s) → canceled (sub ${sub.id})`);
      } else {
        console.log(`[webhook] subscription.deleted — no matching active membership for sub ${sub.id}`);
      }
    }

  } catch (err) {
    console.error('[webhook] Handler error:', err.message);
    sendAlert({
      subject:  `⚠️ Torque webhook failed - ${_alertCtx.kidName || _alertCtx.sessionId || 'unknown'}`,
      ..._alertCtx,
      errorMsg: err.message,
    }).catch(() => {});
    return res.status(500).json({ error: err.message });
  }

  return res.status(200).json({ received: true });
}
