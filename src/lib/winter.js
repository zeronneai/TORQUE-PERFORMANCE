// Torque Winter Special: $415/month, 1 session per day, all age groups.
// Sold until Jan 31, 2027 (El Paso time). Whoever buys it keeps the $415 price for as long as
// they stay subscribed (it renews monthly until they cancel). Server copy: api/_winter.js.
export const WINTER = {
  id: 'winter', name: 'Winter Special', price: 415, sessionsPerMonth: 31,
  tag: 'Unlimited · 1 session per day', billingType: 'winter',
  salesEnd: new Date('2027-02-01T00:00:00-07:00'),   // last sale day: Jan 31, 2027
}
export const winterOnSale = (now = new Date()) => now < WINTER.salesEnd
export const isWinter = (m) => (m?.package_name || '') === WINTER.name
