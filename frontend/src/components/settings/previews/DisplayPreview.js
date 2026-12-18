import React, { useState, useEffect } from 'react';
import { Tv, Ticket, Monitor, UserCheck, Clock, Volume2, Sparkles, AlertCircle } from 'lucide-react';
import '../../../styles/DisplaySettings.css';

const DisplayPreview = ({ type, settings, screenSettings }) => {
  const [currentTime, setCurrentTime] = useState(new Date());

  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const getScreenTitle = () => {
    switch (type) {
      case 'waiting': return 'Waiting Area Live Screen Preview';
      case 'dispenser': return 'Ticket Dispenser Kiosk Preview';
      case 'counter': return 'Counter Operator Screen Preview';
      case 'individual': return 'Service Room / Individual Waiting Display';
      default: return 'Screen Display Preview';
    }
  };

  const hospitalName = settings?.hospitalName || 'Queue Management System';
  const hospitalLogo = settings?.hospitalLogo || '';

  return (
    <div className="display-preview-wrapper">
      <div className="display-preview-header">
        <div className="display-preview-title">
          <Tv size={16} color="#0284c7" />
          <span>{getScreenTitle()}</span>
        </div>
        <div className="display-preview-live-indicator">
          <span className="live-pulse-dot" />
          <span>Live Simulation: {currentTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
        </div>
      </div>

      {/* Waiting Screen Live Mock */}
      {type === 'waiting' && (
        <div 
          className="simulated-tv-frame"
          style={{
            backgroundColor: screenSettings?.backgroundColor || '#1a5276',
            color: screenSettings?.textColor || '#ffffff',
            backgroundImage: screenSettings?.backgroundImage ? `url(${screenSettings.backgroundImage})` : 'none'
          }}
        >
          <div className="tv-preview-top-bar">
            <div className="tv-brand-block">
              {hospitalLogo ? (
                <div className="tv-logo-frame">
                  <img src={hospitalLogo} alt="Organization Logo" />
                </div>
              ) : (
                <div className="tv-logo-frame" style={{ color: '#0284c7' }}>
                  <Tv size={20} />
                </div>
              )}
              <div className="tv-brand-text">
                <h3>{screenSettings?.displayTitle || hospitalName}</h3>
                <p>{screenSettings?.subtitle || 'Queue Management System'}</p>
              </div>
            </div>
            {screenSettings?.showClockDate !== false && (
              <div className="tv-clock-block">
                {currentTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </div>
            )}
          </div>

          <div className="tv-preview-main-content">
            {screenSettings?.showCurrentTicket !== false && (
              <div className="tv-serving-hero-card">
                <span className="tv-serving-badge-lbl">NOW SERVING</span>
                <span className="tv-serving-ticket-no">A-102</span>
                <span className="tv-serving-counter-dest">Counter 1 • General Services</span>
              </div>
            )}

            {screenSettings?.showWaitingQueue !== false && (
              <div className="tv-queue-list-card">
                <span className="tv-queue-list-title">Next In Queue</span>
                <div className="tv-queue-list-items">
                  <div className="tv-queue-item-row">
                    <span>Ticket A-103</span>
                    <span>General Services</span>
                  </div>
                  <div className="tv-queue-item-row">
                    <span>Ticket B-205</span>
                    <span>Verification Desk</span>
                  </div>
                  <div className="tv-queue-item-row">
                    <span>Ticket E-001</span>
                    <span style={{ color: '#fca5a5' }}>Priority Express</span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {screenSettings?.customMessage && (
            <div className="tv-preview-ticker-bar">
              <Sparkles size={14} color="#facc15" />
              <span>{screenSettings.customMessage}</span>
            </div>
          )}
        </div>
      )}

      {/* Ticket Dispenser Kiosk Mock */}
      {type === 'dispenser' && (
        <div 
          className="simulated-tv-frame kiosk-preview-container"
          style={{
            backgroundColor: screenSettings?.backgroundColor || '#ffffff',
            color: screenSettings?.textColor || '#000000',
            backgroundImage: screenSettings?.backgroundImage ? `url(${screenSettings.backgroundImage})` : 'none',
            minHeight: 320
          }}
        >
          <div style={{ textAlign: 'center' }}>
            <h2 style={{ margin: 0, fontSize: '1.3rem', fontWeight: 800 }}>
              {screenSettings?.welcomeMessage || hospitalName}
            </h2>
            <p className="kiosk-instructions-mock" style={{ margin: '6px 0 0 0' }}>
              {screenSettings?.instructions || 'Please tap your department below to generate a queue ticket.'}
            </p>
          </div>

          <div className="kiosk-dept-buttons-grid">
            <div className="kiosk-dept-btn-mock">
              <UserCheck size={18} color="#0284c7" />
              <span>General Services</span>
            </div>
            <div className="kiosk-dept-btn-mock">
              <Ticket size={18} color="#059669" />
              <span>Verification</span>
            </div>
            <div className="kiosk-dept-btn-mock">
              <Monitor size={18} color="#7c3aed" />
              <span>Customer Care</span>
            </div>
            <div className="kiosk-dept-btn-mock" style={{ border: '2px solid #ef4444' }}>
              <AlertCircle size={18} color="#dc2626" />
              <span style={{ color: '#dc2626' }}>Priority Desk</span>
            </div>
          </div>

          <div style={{ fontSize: '0.72rem', opacity: 0.7, marginTop: 4 }}>
            Layout: <strong>{screenSettings?.ticketLayout || 'standard'}</strong> • Auto-Print: <strong>{screenSettings?.autoPrint !== false ? 'Enabled' : 'Disabled'}</strong>
          </div>
        </div>
      )}

      {/* Counter Screen Mock */}
      {type === 'counter' && (
        <div 
          className="simulated-tv-frame"
          style={{
            backgroundColor: screenSettings?.backgroundColor || '#f8f9fa',
            color: screenSettings?.textColor || '#1e293b',
            backgroundImage: screenSettings?.backgroundImage ? `url(${screenSettings.backgroundImage})` : 'none',
            minHeight: 280
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid rgba(0,0,0,0.1)', paddingBottom: 10 }}>
            <div>
              <span style={{ fontSize: '0.75rem', fontWeight: 700, textTransform: 'uppercase', opacity: 0.7 }}>Counter 1</span>
              <h3 style={{ margin: '2px 0 0 0', fontSize: '1.1rem' }}>General Services Desk</h3>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <span style={{ background: '#d1fae5', color: '#065f46', padding: '3px 8px', borderRadius: 4, fontSize: '0.72rem', fontWeight: 700 }}>
                Status: Serving
              </span>
            </div>
          </div>

          <div style={{ margin: '20px 0', textAlign: 'center' }}>
            <span style={{ fontSize: '0.75rem', opacity: 0.7, fontWeight: 700 }}>CURRENT CALL</span>
            <div style={{ fontSize: '2.5rem', fontWeight: 900, color: '#0284c7' }}>A-102</div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', opacity: 0.75 }}>
            <span>Queue Limit: {screenSettings?.queueLimit || 8}</span>
            <span>Sound Alerts: {screenSettings?.soundAlerts !== false ? 'Active' : 'Off'}</span>
          </div>
        </div>
      )}

      {/* Individual Waiting Screen Mock */}
      {type === 'individual' && (
        <div 
          className="simulated-tv-frame"
          style={{
            backgroundColor: screenSettings?.backgroundColor || '#1a5276',
            color: screenSettings?.textColor || '#ffffff',
            backgroundImage: screenSettings?.backgroundImage ? `url(${screenSettings.backgroundImage})` : 'none',
            minHeight: 280
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 800 }}>Service Room 3 • Verification</h3>
              <p style={{ margin: '2px 0 0 0', fontSize: '0.74rem', opacity: 0.85 }}>{hospitalName}</p>
            </div>
            <div style={{ fontSize: '1.2rem', fontWeight: 800, fontFamily: 'monospace' }}>
              {currentTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </div>
          </div>

          <div style={{ textAlign: 'center', margin: '20px 0' }}>
            <span style={{ fontSize: '0.75rem', fontWeight: 800, letterSpacing: '0.1em' }}>PLEASE PROCEED</span>
            <div style={{ fontSize: '3rem', fontWeight: 900, margin: '4px 0' }}>B-205</div>
            <span style={{ fontSize: '0.85rem', opacity: 0.9 }}>Counter 3</span>
          </div>

          <div style={{ fontSize: '0.74rem', opacity: 0.8, textAlign: 'center' }}>
            Queue Size: {screenSettings?.queueSize || 8} • Type: {screenSettings?.screenType || 'counter'}
          </div>
        </div>
      )}
    </div>
  );
};

export default DisplayPreview;