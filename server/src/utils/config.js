import dotenv from 'dotenv';
import path from 'path';
import crypto from 'crypto';

// Load .env.local if present, else .env
dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

function parseClientUrl(raw) {
  if (!raw || raw.trim() === '*' || raw.trim() === '') return '*';
  const urls = raw
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return urls.length === 1 ? urls[0] : urls;
}

const DEV_JWT_SECRET = 'leetcode-ide-dev-jwt-secret-key-2026';
const PUBLIC_JWT_SECRETS = [DEV_JWT_SECRET, 'your-jwt-secret-key-here']; // both are in this repository

/** Whoever knows the secret can sign in as anybody. Without an own one, production makes one up that lasts until the next start. */
function jwtSecretOf(env) {
  if (env.NODE_ENV !== 'production') return env.JWT_SECRET || DEV_JWT_SECRET;
  if (env.JWT_SECRET && !PUBLIC_JWT_SECRETS.includes(env.JWT_SECRET)) return env.JWT_SECRET;
  console.error('JWT_SECRET is not set to a secret of your own. Everybody has to sign in again after each restart.');
  return crypto.randomBytes(48).toString('hex');
}

export const loadConfig = (env = process.env) => ({
  port: parseInt(env.PORT, 10) || 5001,
  nodeEnv: env.NODE_ENV || 'development',
  clientUrl: parseClientUrl(env.CLIENT_URL),
  redisUrl: env.REDIS_URL || '',
  rateLimit: {
    windowMs: parseInt(env.RATE_LIMIT_WINDOW_MS, 10) || 60000,
    max: parseInt(env.RATE_LIMIT_MAX, 10) || 30,
  },
  executionTimeoutMs: parseInt(env.EXECUTION_TIMEOUT_MS, 10) || 5000,
  maxMemoryMb: parseInt(env.MAX_MEMORY_MB, 10) || 256,
  mongoUri: env.MONGODB_URI || 'mongodb://127.0.0.1:27017/leetcode-ide',
  jwtSecret: jwtSecretOf(env),
  googleClientId: env.GOOGLE_CLIENT_ID || '',
});

export default loadConfig();
