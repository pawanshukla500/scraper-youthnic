import { createAuthClient } from '@neondatabase/neon-js/auth';
import { BetterAuthReactAdapter } from '@neondatabase/neon-js/auth/react/adapters';

const authUrl = import.meta.env.VITE_NEON_AUTH_URL as string;

if (!authUrl) {
  console.error('VITE_NEON_AUTH_URL is missing');
}

/**
 * Neon Auth client — identity only.
 * All scrape / report data stays on Hostinger Postgres.
 */
export const authClient = createAuthClient(authUrl, {
  adapter: BetterAuthReactAdapter(),
});
