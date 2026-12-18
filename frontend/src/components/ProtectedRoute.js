import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { Ban } from 'lucide-react';
import { authService } from '../services/authService';
import { useAuth } from '../context/AuthContext';
import { useTranslation } from '../utils/i18n';

const ProtectedRoute = ({ children, component }) => {
  const location = useLocation();
  const { storeRequestedCounterPath } = useAuth();
  const { t, dir } = useTranslation();
  const isAuthenticated = authService.isAuthenticated();
  const currentUser = authService.getCurrentUser();
  const currentComponent = authService.getCurrentComponent();
  const isAdminUser = currentUser?.role === 'admin';
  const isDirectCounterPath = component === 'counter' && /^\/counter\/(?!select(?:\/|$))[^/]+/.test(location.pathname);

  // Check if user is authenticated
  if (!isAuthenticated) {
    if (isDirectCounterPath) {
      storeRequestedCounterPath(`${location.pathname}${location.search || ''}`);
    }
    return <Navigate to={`/login/${component}`} state={{ from: location }} replace />;
  }

  // Check if user has access to this component
  if (currentComponent !== component && !isAdminUser) {
    authService.logout();
    return <Navigate to={`/login/${component}`} state={{ from: location }} replace />;
  }

  // Component-specific access checks
  const hasAccess = (() => {
    switch (component) {
      case 'admin':
        return currentUser?.role === 'admin';
      case 'counter':
        return ['admin', 'operator', 'counter', 'reception'].includes(currentUser?.role);
      case 'dispenser':
        return ['admin', 'dispenser'].includes(currentUser?.role) ||
               currentUser?.permissions?.canGenerateTickets;
      case 'waiting':
      case 'display':
        return ['admin', 'display'].includes(currentUser?.role);
      default:
        return true;
    }
  })();

  if (!hasAccess) {
    return (
      <div className="access-denied" dir={dir}>
        <div className="denied-content">
          <Ban size={48} aria-hidden="true" style={{ color: '#dc2626', marginBottom: '12px' }} />
          <h2>{t('auth.accessDenied')}</h2>
          <p>{t('auth.noPermission')}</p>
          <p>{t('auth.yourRole')}: {currentUser?.role}</p>
          <button onClick={() => authService.logout()} className="btn btn-primary">
            {t('common.backToLogin')}
          </button>
        </div>
      </div>
    );
  }

  return children;
};

export default ProtectedRoute;
