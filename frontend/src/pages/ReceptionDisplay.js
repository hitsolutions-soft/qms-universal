import React, { useState, useEffect, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { useSocket } from '../context/SocketContext';
import { useSettings } from '../context/SettingsContext';
import { displayService } from '../services/displayService';
import { useDeviceConnectionKeepalive } from '../hooks/useDeviceConnectionKeepalive';
import '../styles/ReceptionDisplay.css';

const ReceptionDisplay = () => {
  const { displayId = 'reception-1' } = useParams();
  const socket = useSocket();
  const { settings } = useSettings();
  const [currentTickets, setCurrentTickets] = useState([]);
  const [departmentQueues, setDepartmentQueues] = useState([]);
  const [displaySettings, setDisplaySettings] = useState({});

  const loadDisplayData = useCallback(async () => {
    try {
      const data = await displayService.getDisplayData(displayId);
      if (data) {
        setCurrentTickets(data.currentTickets || []);
        setDepartmentQueues(data.departmentCounts || []);
        setDisplaySettings(data.display?.settings || {});
      }
    } catch (error) {
      console.error('Error loading reception display data:', error);
    }
  }, [displayId]);

  useDeviceConnectionKeepalive({
    bindingKey: `reception:${displayId}`,
    joinEvent: 'join-display',
    joinPayload: displayId,
    heartbeatEvent: 'display-heartbeat',
    heartbeatPayload: displayId,
    enableWakeLock: true,
    onRestored: loadDisplayData,
  });

  useEffect(() => {
    loadDisplayData();
    if (!socket) return;

    const handleReconnect = () => {
      socket.emit('join-display', displayId);
      loadDisplayData();
    };

    socket.emit('join-display', displayId);

    socket.on('connect', handleReconnect);
    socket.on('reconnect', handleReconnect);
    socket.on('token-called', loadDisplayData);
    socket.on('ticket-called', loadDisplayData);
    socket.on('token-completed', loadDisplayData);
    socket.on('ticket-completed', loadDisplayData);
    socket.on('token-recalled', loadDisplayData);
    socket.on('ticket-recalled', loadDisplayData);
    socket.on('ticket-generated', loadDisplayData);
    socket.on('new-ticket', loadDisplayData);
    socket.on('queue-count-updated', loadDisplayData);

    return () => {
      socket.off('connect', handleReconnect);
      socket.off('reconnect', handleReconnect);
      socket.off('token-called', loadDisplayData);
      socket.off('ticket-called', loadDisplayData);
      socket.off('token-completed', loadDisplayData);
      socket.off('ticket-completed', loadDisplayData);
      socket.off('token-recalled', loadDisplayData);
      socket.off('ticket-recalled', loadDisplayData);
      socket.off('ticket-generated', loadDisplayData);
      socket.off('new-ticket', loadDisplayData);
      socket.off('queue-count-updated', loadDisplayData);
    };
  }, [displayId, socket, loadDisplayData]);

  const getThemeClass = () => {
    return displaySettings.theme || 'default';
  };

  return (
    <div className={`reception-display ${getThemeClass()}`}>
      {displaySettings.showLogo && (
        <div className="display-header">
          <div className="hospital-branding">
            <i className="fas fa-building"></i>
            <div className="hospital-info">
              <h1>{settings?.hospitalName || 'Queue Management System'}</h1>
              <p>Reception Display</p>
            </div>
          </div>
        </div>
      )}

      <div className="reception-content">
        <div className="now-serving-section">
          <h2 className="section-title">
            <i className="fas fa-bullhorn"></i>
            NOW SERVING
          </h2>
          
          <div className="current-tickets">
            {currentTickets.map(ticket => (
              <div key={ticket._id} className="serving-ticket">
                <div className="ticket-number">{ticket.ticketNumber}</div>
                <div className="ticket-details">
                  <div className="department">{ticket.department?.name}</div>
                  <div className="counter">Counter {ticket.assignedCounter?.counterNumber}</div>
                </div>
              </div>
            ))}
            {currentTickets.length === 0 && (
              <div className="no-active-calls">
                <div className="placeholder">No active calls</div>
                <div className="subtext">Please wait for your number</div>
              </div>
            )}
          </div>
        </div>

        <div className="queues-section">
          <h3 className="section-title">Department Queues</h3>
          <div className="queues-grid">
            {departmentQueues.map(dept => (
              <div key={dept._id} className="queue-card">
                <div className="dept-name">{dept.name}</div>
                <div className="waiting-count">{dept.waitingCount || 0}</div>
                <div className="waiting-text">Waiting</div>
              </div>
            ))}
          </div>
        </div>

        {displaySettings.showAds && (
          <div className="advertisement-section">
            <div className="ad-content">
              <p>Quality Healthcare Services | Emergency: 24/7 | Pharmacy: Open</p>
            </div>
          </div>
        )}

        {displaySettings.customMessage && (
          <div className="custom-message">
            {displaySettings.customMessage}
          </div>
        )}
      </div>
    </div>
  );
};

export default ReceptionDisplay;