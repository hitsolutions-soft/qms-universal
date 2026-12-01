/**
 * Utility function to get the base URL for API and Socket connections
 * Works in both development and production, with environment variables or fallback to current host
 */
export const getBaseUrl = () => {
  if (typeof window !== 'undefined' && window.__QMS_CONFIG__?.SOCKET_URL) {
    return window.__QMS_CONFIG__.SOCKET_URL;
  }
  if (typeof window !== 'undefined' && window.__QMS_CONFIG__?.API_URL) {
    return window.__QMS_CONFIG__.API_URL.replace(/\/api\/?$/, '');
  }

  // In production the React app is served by the backend, so use the same
  // host the browser is already on. This keeps login working when the PC's
  // LAN IP changes.
  if (typeof window !== 'undefined' && window.location.port !== '3000') {
    return `${window.location.protocol}//${window.location.host}`;
  }

  // Check if we have environment variable set (from build time)
  if (process.env.REACT_APP_API_URL) {
    // Extract base URL from API URL (remove /api if present)
    const apiUrl = process.env.REACT_APP_API_URL;
    return apiUrl.replace('/api', '');
  }

  // Fallback: Use current window location (works for network access)
  if (typeof window !== 'undefined') {
    return `${window.location.protocol}//${window.location.host}`;
  }

  // Last resort: localhost (development only)
  return 'http://localhost:5200';
};

const appendApiPath = (url) => {
  const trimmedUrl = url.replace(/\/$/, '');
  return trimmedUrl.endsWith('/api') ? trimmedUrl : `${trimmedUrl}/api`;
};

/**
 * Get API base URL
 */
export const getApiUrl = () => {
  if (typeof window !== 'undefined' && window.__QMS_CONFIG__?.API_URL) {
    return window.__QMS_CONFIG__.API_URL;
  }

  if (typeof window !== 'undefined' && window.location.port !== '3000') {
    return `${window.location.protocol}//${window.location.host}/api`;
  }

  if (process.env.REACT_APP_API_URL) {
    return appendApiPath(process.env.REACT_APP_API_URL);
  }

  // Fallback: Use current window location
  if (typeof window !== 'undefined') {
    return `${window.location.protocol}//${window.location.host}/api`;
  }

  return 'http://localhost:5200/api';
};

/**
 * Get Socket URL
 */
export const getSocketUrl = () => {
  if (typeof window !== 'undefined' && window.__QMS_CONFIG__?.SOCKET_URL) {
    return window.__QMS_CONFIG__.SOCKET_URL;
  }

  if (typeof window !== 'undefined' && window.location.port !== '3000') {
    return `${window.location.protocol}//${window.location.host}`;
  }

  if (process.env.REACT_APP_SOCKET_URL) {
    return process.env.REACT_APP_SOCKET_URL;
  }

  // Fallback: Use current window location
  if (typeof window !== 'undefined') {
    return `${window.location.protocol}//${window.location.host}`;
  }

  return 'http://localhost:5200';
};

