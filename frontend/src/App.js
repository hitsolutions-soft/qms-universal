import React from 'react';
import { HashRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { SocketProvider } from './context/SocketContext';
import { SettingsProvider, useSettings } from './context/SettingsContext';
import { AuthProvider } from './context/AuthContext';
import { AppearanceProvider } from './context/AppearanceContext';
import AdminDashboard from './pages/AdminDashboard';
import TicketDispenser from './pages/TicketDispenser';
import FeedbackDispenser from './pages/FeedbackDispenser';
import WaitingArea from './pages/WaitingArea';
import CounterSelection from './pages/CounterSelection';
import DisplayScreen from './pages/DisplayScreen';
import ReceptionDisplay from './pages/ReceptionDisplay';
import DepartmentDisplay from './pages/DepartmentDisplay';
import IndividualWaitingScreen from './pages/IndividualWaitingScreen';
import UniversalLogin from './components/UniversalLogin';
import ProtectedRoute from './components/ProtectedRoute';
import ErrorBoundary from './components/ErrorBoundary';
import SessionConnectionBanner from './components/SessionConnectionBanner';
import SettingsRealtimeSync from './components/SettingsRealtimeSync';
import CounterControl from './components/CounterControl';
import InitialSetup from './components/InitialSetup';
import WorkstationHeartbeat from './components/WorkstationHeartbeat';
import UiPresencePulse from './components/UiPresencePulse';
import './App.css';

function AppContent() {
  const { isSetupComplete, deviceRole, loading } = useSettings();

  const getDefaultTargetRoute = () => {
    switch (deviceRole) {
      case 'counter':
        return '/counter/select';
      case 'dispenser':
        return '/dispenser';
      case 'waiting':
        return '/waiting';
      case 'department':
        return '/department/MAIN';
      case 'reception':
        return '/reception';
      case 'server':
      default:
        return '/admin';
    }
  };

  if (loading) {
    return (
      <div style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        background: 'linear-gradient(135deg, #0f2027 0%, #203a43 50%, #2c5364 100%)',
        color: '#ffffff',
        fontFamily: 'Segoe UI, sans-serif'
      }}>
        <div style={{
          width: 48,
          height: 48,
          border: '4px solid rgba(255,255,255,0.2)',
          borderTopColor: '#2980b9',
          borderRadius: '50%',
          animation: 'qms-spinner 1s linear infinite'
        }}></div>
        <p style={{ marginTop: 20, fontSize: 16, fontWeight: 500 }}>Checking System Configuration...</p>
        <style>{`@keyframes qms-spinner { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }`}</style>
      </div>
    );
  }

  // First Launch Detection: If system is not configured yet, show Initial Setup Wizard
  if (!isSetupComplete) {
    return <InitialSetup />;
  }

  const defaultRoute = getDefaultTargetRoute();

  return (
    <Routes>
      {/* Component-specific login routes */}
      <Route path="/login/admin" element={<UniversalLogin component="admin" />} />
      <Route path="/login/counter" element={<UniversalLogin component="counter" />} />
      <Route path="/counter/login" element={<Navigate to="/login/counter" replace />} />
      <Route path="/login/dispenser" element={<UniversalLogin component="dispenser" />} />
      <Route path="/login/waiting" element={<UniversalLogin component="waiting" />} />
      <Route path="/login/display" element={<UniversalLogin component="display" />} />
      
      {/* Default login redirect */}
      <Route path="/login" element={<Navigate to="/login/admin" replace />} />
      
      {/* Setup Wizard Route */}
      <Route path="/setup" element={<InitialSetup />} />

      {/* Protected routes with component-specific authentication */}
      <Route 
        path="/admin/*" 
        element={
          <ProtectedRoute component="admin">
            <AdminDashboard />
          </ProtectedRoute>
        } 
      />
      
      <Route 
        path="/queue-control" 
        element={
          <ProtectedRoute component="admin">
            <AdminDashboard initialTab="queue-control" />
          </ProtectedRoute>
        } 
      />

      <Route 
        path="/queue" 
        element={
          <ProtectedRoute component="admin">
            <AdminDashboard initialTab="queue-control" />
          </ProtectedRoute>
        } 
      />
      
      {/* Dedicated Counter Control Route */}
      <Route 
        path="/counter-control/:counterId?" 
        element={
          <ProtectedRoute component="counter">
            <CounterControl />
          </ProtectedRoute>
        } 
      />
      
      {/* Counter Selection Route */}
      <Route 
        path="/counter/select" 
        element={
          <ProtectedRoute component="counter">
            <CounterSelection />
          </ProtectedRoute>
        } 
      />
      
      {/* Individual Counter Route */}
      <Route 
        path="/counter/:counterId" 
        element={
          <ProtectedRoute component="counter">
            <CounterControl />
          </ProtectedRoute>
        } 
      />
      
      <Route 
        path="/dispenser/:dispenserId?" 
        element={
          <ProtectedRoute component="dispenser">
            <TicketDispenser />
          </ProtectedRoute>
        } 
      />

      <Route
        path="/feedback-kiosk/:dispenserId?"
        element={
          <ProtectedRoute component="dispenser">
            <FeedbackDispenser mode="kiosk" />
          </ProtectedRoute>
        }
      />

      {/* Public Standalone Feedback Station Route (existing tablet / kiosk browser) */}
      <Route path="/feedback-station/:questionnaireId?" element={<FeedbackDispenser mode="station" />} />
      
      {/* Public Display routes - No authentication required for display clients */}
      <Route path="/waiting/:displayId?" element={<WaitingArea />} />
      <Route path="/waiting-area/:displayId?" element={<WaitingArea />} />
      <Route path="/display/:displayId?" element={<DisplayScreen />} />
      <Route path="/reception/:displayId?" element={<ReceptionDisplay />} />
      <Route path="/department/:deptCode" element={<DepartmentDisplay />} />
      <Route path="/waiting/counter/:counterId" element={<IndividualWaitingScreen />} />
      
      {/* Redirects based on configured device role */}
      <Route path="/" element={<Navigate to={defaultRoute} replace />} />
      <Route path="*" element={<Navigate to={defaultRoute} replace />} />
    </Routes>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <AppearanceProvider>
          <SettingsProvider>
            <SocketProvider>
              <SettingsRealtimeSync />
              <WorkstationHeartbeat />
              <Router>
                <div className="App">
                  <UiPresencePulse />
                  <SessionConnectionBanner />
                  <AppContent />
                </div>
              </Router>
            </SocketProvider>
          </SettingsProvider>
        </AppearanceProvider>
      </AuthProvider>
    </ErrorBoundary>
  );
}

export default App;