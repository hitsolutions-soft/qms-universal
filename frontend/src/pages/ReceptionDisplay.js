import React, { useState, useEffect, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { Building2, Megaphone } from 'lucide-react';
import { useSocket } from '../context/SocketContext';
import { useSettings } from '../context/SettingsContext';
import { displayService } from '../services/displayService';
import { useDeviceConnectionKeepalive } from '../hooks/useDeviceConnectionKeepalive';
import { useTranslation } from '../utils/i18n';
import '../styles/ReceptionDisplay.css';

const ReceptionDisplay = () => {
  const { displayId = 'reception-1' } = useParams();
  const socket = useSocket();
  const { settings } = useSettings();
  const { t, dir } = useTranslation();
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
    <div className={`reception-display ${getThemeClass()}`} dir={dir}>
      {displaySettings.showLogo && (
        <div className="display-header">
          <div className="hospital-branding">
            <Building2 size={32} aria-hidden="true" />
            <div className="hospital-info">
              <h1>{settings?.hospitalName || t('app.title')}</h1>
              <p>{t('app.tagline')}</p>
            </div>
          </div>
        </div>
      )}

      <div className="reception-content">
        <div className="now-serving-section">
          <h2 className="section-title" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Megaphone size={24} aria-hidden="true" />
            {t('display.nowServing')}
          </h2>
          
          <div className="current-tickets">
            {currentTickets.map(ticket => (
              <div key={ticket._id || ticket.id} className="serving-ticket">
                <div className="ticket-number">{ticket.ticketNumber}</div>
                <div className="ticket-details">
                  <div className="department">{ticket.department?.name}</div>
                  <div className="counter">{t('display.counter')} {ticket.assignedCounter?.counterNumber}</div>
                </div>
              </div>
            ))}
            {currentTickets.length === 0 && (
              <div className="no-active-calls">
                <div className="placeholder">{t('display.noActiveCalls')}</div>
                <div className="subtext">{t('display.pleaseWait')}</div>
              </div>
            )}
          </div>
        </div>

        <div className="queues-section">
          <h3 className="section-title">{t('nav.departments')}</h3>
          <div className="queues-grid">
            {departmentQueues.map(dept => (
              <div key={dept._id || dept.id} className="queue-card">
                <div className="dept-name">{dept.name}</div>
                <div className="waiting-count">{dept.waitingCount || 0}</div>
                <div className="waiting-text">{t('dashboard.waiting')}</div>
              </div>
            ))}
          </div>
        </div>

        {displaySettings.showAds && (
          <div className="advertisement-section">
            <div className="ad-content">
              <p>{displaySettings.customMessage || t('display.tickerFallback')}</p>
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