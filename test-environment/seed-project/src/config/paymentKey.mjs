export function requirePaymentSigningKey(env = process.env) {
  if (!env.PAYMENTS_SIGNING_KEY) throw new Error('PAYMENTS_SIGNING_KEY missing');
  return env.PAYMENTS_SIGNING_KEY;
}
