import { useParams } from 'react-router-dom';
import { AuthView } from '@neondatabase/auth-ui';

export default function AuthPage() {
  const { pathname } = useParams();
  return (
    <div className="shell">
      <div className="brand-top">
        <img src="/brand-mark.svg" alt="Scraper" width={40} height={40} />
        <div>
          <strong>Scraper</strong>
          <div className="muted small">Sign in · marketplace scraping &amp; reports</div>
        </div>
      </div>
      <AuthView path={pathname || 'sign-in'} />
    </div>
  );
}
