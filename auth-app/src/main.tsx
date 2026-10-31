import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, useNavigate } from 'react-router-dom';
import { NeonAuthUIProvider } from '@neondatabase/auth-ui';
import '@neondatabase/auth-ui/css';
import { authClient } from './lib/auth';
import App from './App';
import './index.css';

function AuthProviders({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  return (
    <NeonAuthUIProvider
      authClient={authClient}
      navigate={navigate}
      replace={(path) => navigate(path, { replace: true })}
      redirectTo="/auth-app/"
      credentials={{ forgotPassword: true }}
    >
      {children}
    </NeonAuthUIProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter basename="/auth-app">
      <AuthProviders>
        <App />
      </AuthProviders>
    </BrowserRouter>
  </StrictMode>
);
