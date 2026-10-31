import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { SignedIn, RedirectToSignIn, UserButton } from '@neondatabase/auth-ui';
import { authClient } from '../lib/auth';

async function bridgeToApp() {
  const sessionResult = await authClient.getSession();
  const user = sessionResult.data?.user;
  const session = sessionResult.data?.session;
  if (!user || !session) {
    throw new Error('No Neon Auth session');
  }

  const token =
    (session as { token?: string }).token ||
    (session as { sessionToken?: string }).sessionToken ||
    '';
  if (!token) {
    throw new Error('Neon session token is unavailable. Sign out, then sign in again.');
  }

  const res = await fetch('/api/auth/neon/bridge', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      neonUserId: user.id,
      email: user.email,
      name: user.name || user.email?.split('@')[0] || 'User',
      token,
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `Bridge failed (${res.status})`);
  }
  window.location.href = body.redirectTo || '/';
}

export default function HomePage() {
  const { data, isPending } = authClient.useSession();
  const [bridging, setBridging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isPending || !data?.session || !data?.user) return;
    let cancelled = false;
    (async () => {
      setBridging(true);
      setError(null);
      try {
        await bridgeToApp();
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setBridging(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isPending, data?.session, data?.user]);

  return (
    <>
      <SignedIn>
        <div className="shell">
          <div className="card">
            <img src="/brand-mark.svg" alt="Scraper" width={48} height={48} />
            <h1>Scraper</h1>
            <p className="muted">Marketplace scraping &amp; reports</p>
            {bridging && !error ? (
              <p>Signing you into the app…</p>
            ) : (
              <>
                <p>
                  Signed in as <strong>{data?.user?.email}</strong>
                </p>
                {error ? <p className="err">{error}</p> : null}
                <div className="row">
                  <button type="button" className="btn" onClick={() => bridgeToApp().catch((e) => setError(String(e.message || e)))}>
                    Continue to dashboard
                  </button>
                  <Link className="link" to="/account/settings">
                    Account
                  </Link>
                  <UserButton />
                </div>
              </>
            )}
          </div>
        </div>
      </SignedIn>
      <RedirectToSignIn />
    </>
  );
}
