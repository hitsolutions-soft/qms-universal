import React, { useState, useEffect, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { useSocket } from '../context/SocketContext';
import { displayService } from '../services/displayService';
import { useDeviceConnectionKeepalive } from '../hooks/useDeviceConnectionKeepalive';
import '../styles/DisplayScreen.css';

const DisplayScreen = () => {
  const { displayId, id } = useParams();
  
  const resolveDisplayId = () => {
    if (displayId && typeof displayId === 'string' && displayId.trim()) {
      const clean = displayId.trim();
      try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
          window.sessionStorage.setItem('qms_registered_display_id', clean);
        }
      } catch (_) {}
      return clean;
    }
    if (id && typeof id === 'string' && id.trim()) {
      const clean = id.trim();
      try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
          window.sessionStorage.setItem('qms_registered_display_id', clean);
        }
      } catch (_) {}
      return clean;
    }
    if (typeof window !== 'undefined') {
      try {
        const queryParams = new URLSearchParams(window.location.search || '');
        const qId = queryParams.get('displayId') || queryParams.get('id') || queryParams.get('screenId');
        if (qId && qId.trim()) {
          const clean = qId.trim();
          if (window.sessionStorage) window.sessionStorage.setItem('qms_registered_display_id', clean);
          return clean;
        }
        const stored = (window.sessionStorage && window.sessionStorage.getItem('qms_registered_display_id'))
          || (window.localStorage && window.localStorage.getItem('qms_registered_display_id'))
          || (window.localStorage && window.localStorage.getItem('hitz_display_id'))
          || (window.localStorage && window.localStorage.getItem('qms_display_id'));
        if (stored && stored.trim()) {
          return stored.trim();
        }
      } catch (_) {}
    }
    return null;
  };

  const targetId = resolveDisplayId();
  const socket = useSocket();
  const [display, setDisplay] = useState(null);
  const [currentData, setCurrentData] = useState(null);
  const [loading, setLoading] = useState(Boolean(targetId));

  const loadDisplay = useCallback(async () => {
    if (!targetId) {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const data = await displayService.getDisplayData(targetId);
      if (data) {
        setCurrentData(data);
        if (data.display) {
          setDisplay(data.display);
        }
      } else {
        setDisplay(null);
      }
    } catch (err) {
      console.error('Error loading display in DisplayScreen:', err);
      setDisplay(null);
    } finally {
      setLoading(false);
    }
  }, [targetId]);

  useDeviceConnectionKeepalive({
    bindingKey: targetId ? `display-screen:${targetId}` : null,
    joinEvent: targetId ? 'join-display' : null,
    joinPayload: targetId,
    heartbeatEvent: targetId ? 'display-heartbeat' : null,
    heartbeatPayload: targetId,
    enableWakeLock: true,
    onRestored: loadDisplay,
  });

  useEffect(() => {
    if (!targetId) return;
    loadDisplay();
    
    if (!socket) return;

    const handleReconnect = () => {
      socket.emit('join-display', targetId);
      loadDisplay();
    };

    socket.emit('join-display', targetId);

    socket.on('connect', handleReconnect);
    socket.on('reconnect', handleReconnect);
    socket.on('ticket-called', loadDisplay);
    socket.on('token-called', loadDisplay);
    socket.on('ticket-completed', loadDisplay);
    socket.on('token-completed', loadDisplay);
    socket.on('ticket-recalled', loadDisplay);
    socket.on('token-recalled', loadDisplay);
    socket.on('ticket-generated', loadDisplay);
    socket.on('queue-count-updated', loadDisplay);

    const handleDisplayUpdated = (data) => {
      const updatedDisplay = data?.display || data;
      const dId = updatedDisplay?.id || updatedDisplay?._id || updatedDisplay?.displayId;
      if (dId === targetId) {
        setDisplay(updatedDisplay);
      } else {
        loadDisplay();
      }
    };
    socket.on('display-updated', handleDisplayUpdated);

    return () => {
      socket.off('connect', handleReconnect);
      socket.off('reconnect', handleReconnect);
      socket.off('ticket-called', loadDisplay);
      socket.off('token-called', loadDisplay);
      socket.off('ticket-completed', loadDisplay);
      socket.off('token-completed', loadDisplay);
      socket.off('ticket-recalled', loadDisplay);
      socket.off('token-recalled', loadDisplay);
      socket.off('ticket-generated', loadDisplay);
      socket.off('queue-count-updated', loadDisplay);
      socket.off('display-updated', handleDisplayUpdated);
    };
  }, [targetId, socket, loadDisplay]);

  if (!targetId) {
    return (
      <div className="display-screen unlinked-display" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', background: '#0f172a', color: '#f8fafc', padding: '2rem', textAlign: 'center' }}>
        <h2 style={{ fontSize: '2rem', marginBottom: '1rem', color: '#f59e0b' }}>Unlinked Display Screen</h2>
        <p style={{ maxWidth: '600px', fontSize: '1.1rem', color: '#94a3b8', lineHeight: 1.6 }}>
          This display is not linked to any registered display ID. Please configure a display link (e.g., /display/:displayId or ?displayId=...) or register this screen in Admin Settings.
        </p>
      </div>
    );
  }

  if (loading && !display) return <div style={{ color: '#fff', padding: '40px', textAlign: 'center' }}>Loading display...</div>;

  if (!display) {
    return (
      <div className="display-screen display-not-found" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', background: '#0f172a', color: '#f8fafc', padding: '2rem', textAlign: 'center' }}>
        <h2 style={{ fontSize: '2rem', marginBottom: '1rem', color: '#ef4444' }}>Display Not Found</h2>
        <p style={{ maxWidth: '600px', fontSize: '1.1rem', color: '#94a3b8', lineHeight: 1.6 }}>
          Display &quot;{targetId}&quot; was not found or is currently inactive. Please verify display configuration in Admin Settings.
        </p>
      </div>
    );
  }

  return (
    <div className={`display-screen ${display.settings?.theme || 'default'}`}>
      {display.settings?.showLogo && (
        <div className="display-header">
          <div className="hospital-logo">
            <i className="fas fa-building"></i>
            <h1>{display.settings?.displayTitle || 'Queue Management System'}</h1>
          </div>
        </div>
      )}

      <div className="display-content">
        {display.type === 'waiting' && (
          <WaitingAreaDisplay data={currentData} />
        )}
        
        {display.type === 'counter' && (
          <CounterDisplay data={currentData} counterId={display.counter} />
        )}
        
        {display.type === 'custom' && (
          <CustomDisplay data={currentData} settings={display.settings} />
        )}
      </div>

      {display.settings?.showAds && (
        <div className="advertisement-section">
          <div className="ad-content">
            {/* Ad content would be loaded here */}
            <p>Quality Organization Services</p>
          </div>
        </div>
      )}
    </div>
  );
};

const WaitingAreaDisplay = ({ data }) => {
  return (
    <div className="waiting-display">
      <div className="now-serving">
        <h2>NOW SERVING</h2>
        <div className="current-tickets">
          {data.currentTickets.map(ticket => (
            <div key={ticket._id} className="serving-ticket">
              <div className="ticket-number-large">{ticket.ticketNumber}</div>
              <div className="ticket-info">
                <div>Counter {ticket.assignedCounter?.counterNumber}</div>
                <div>{ticket.department.name}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

const CounterDisplay = ({ data, counterId }) => {
  const counter = data.counters.find(c => c._id === counterId);
  
  return (
    <div className="counter-display">
      <div className="counter-info">
        <div className="counter-number-large">Counter {counter?.counterNumber}</div>
        <div className="counter-status">{counter?.status}</div>
      </div>
      
      {counter?.currentTicket && (
        <div className="current-ticket-display">
          <div className="ticket-number-xlarge">{counter.currentTicket.ticketNumber}</div>
          <div className="department-name">{counter.department.name}</div>
        </div>
      )}
    </div>
  );
};

const CustomDisplay = ({ data, settings }) => {
  // Custom display logic based on settings
  return (
    <div className="custom-display">
      <h2>Custom Display</h2>
      <div>Configure this display in admin settings</div>
    </div>
  );
};

export default DisplayScreen;