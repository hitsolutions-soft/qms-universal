import React from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { 
      hasError: false, 
      error: null,
      errorInfo: null 
    };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error: error };
  }

  componentDidCatch(error, errorInfo) {
    this.setState({
      error: error,
      errorInfo: errorInfo
    });
    console.error('Error caught by boundary:', error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="error-boundary" style={{ padding: '2rem', textAlign: 'center', fontFamily: 'sans-serif' }}>
          <div className="error-content">
            <div className="error-icon" style={{ fontSize: '3rem', color: '#e11d48', marginBottom: '1rem', display: 'flex', justifyContent: 'center' }}>
              <AlertTriangle size={48} aria-hidden="true" />
            </div>
            <h2 style={{ fontSize: '1.5rem', color: '#1e293b' }}>Something went wrong</h2>
            <p style={{ color: '#64748b', marginBottom: '1rem' }}>An unexpected rendering error occurred.</p>
            <details className="error-details" style={{ textAlign: 'left', background: '#f8fafc', padding: '1rem', borderRadius: '8px', marginBottom: '1.5rem', overflow: 'auto' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 'bold' }}>Error Details</summary>
              <p style={{ color: '#dc2626', marginTop: '0.5rem' }}>{this.state.error ? this.state.error.toString() : 'Unknown Error'}</p>
              {this.state.errorInfo?.componentStack && (
                <pre style={{ fontSize: '0.85rem', color: '#475569' }}>{this.state.errorInfo.componentStack}</pre>
              )}
            </details>
            <button 
              className="retry-btn"
              onClick={() => window.location.reload()}
              style={{ padding: '0.5rem 1.5rem', background: '#2563eb', color: '#fff', border: 'none', borderRadius: '6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: '8px' }}
            >
              <RotateCw size={16} aria-hidden="true" /> Reload Page
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;