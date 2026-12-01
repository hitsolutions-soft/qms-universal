import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { authService } from '../services/authService';
import { useAuth } from '../context/AuthContext';

const ProtectedRoute = ({ children, component }) => {
  const location = useLocation();
  const { storeRequestedCounterPath } = useAuth();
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
    // User logged in for different component, redirect to appropriate login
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
      <div className="access-denied">
        <div className="denied-content">
          <i className="fas fa-ban"></i>
          <h2>Access Denied</h2>
          <p>You don't have permission to access the {component} component.</p>
          <p>Your role: {currentUser?.role}</p>
          <button onClick={() => authService.logout()} className="btn btn-primary">
            Back to Login
          </button>
        </div>
      </div>
    );
  }

  return children;
};

export default ProtectedRoute;
