import type { Env } from '../types.js';

const RESEND_API_URL = 'https://api.resend.com/emails';

/**
 * Sends a one-time access code through Resend. Never logs the address or code.
 */
export async function sendAccessCodeEmail(
  env: Env,
  message: { to: string; code: string; label: string; minutes: number },
): Promise<void> {
  const subject = `${message.code} is your Vanish access code`;
  const text = [
    `Your code to open "${message.label}" on Vanish is ${message.code}.`,
    '',
    `It expires in ${message.minutes} minutes. If you did not request it, ignore this email.`,
  ].join('\n');

  await sendEmail(env, { to: message.to, subject, text });
}

export async function sendEmail(
  env: Env,
  message: {
    to: string | string[];
    subject: string;
    text: string;
    from?: string;
    idempotencyKey?: string;
    timeoutMs?: number;
  },
): Promise<void> {
  const from = message.from ?? env.ACCESS_EMAIL_FROM;
  if (!env.RESEND_API_KEY || !from) {
    throw new Error('Email delivery is not configured');
  }
  const response = await fetch(RESEND_API_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(message.timeoutMs ?? 10_000),
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      ...(message.idempotencyKey ? { 'Idempotency-Key': message.idempotencyKey } : {}),
    },
    body: JSON.stringify({
      from,
      to: typeof message.to === 'string' ? [message.to] : message.to,
      subject: message.subject,
      text: message.text,
    }),
  });

  if (!response.ok) {
    throw new Error(`Resend responded with ${response.status}`);
  }
}
