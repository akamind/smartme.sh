import { scrypt as rawScrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
const scrypt = promisify(rawScrypt);
export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = await scrypt(password, salt, 64);
  return `scrypt:${salt}:${hash.toString('hex')}`;
}
export async function verifyPassword(password, stored) {
  const [, salt, hex] = (stored ?? '').split(':');
  const expected = Buffer.from(hex ?? '00'.repeat(64), 'hex');
  const actual = await scrypt(password, salt ?? 'invalid-login', 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
