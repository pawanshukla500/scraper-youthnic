import { useParams } from 'react-router-dom';
import { AccountView } from '@neondatabase/auth-ui';

export default function AccountPage() {
  const { pathname } = useParams();
  return (
    <div className="shell">
      <AccountView path={pathname || 'settings'} />
    </div>
  );
}
