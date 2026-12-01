const DEFAULT_ADMIN_USERNAME = process.env.DEFAULT_ADMIN_USERNAME || null;
const DEFAULT_ADMIN_PASSWORD = process.env.DEFAULT_ADMIN_PASSWORD || null;

const adminPermissions = {
  canGenerateTickets: true,
  canCallTokens: true,
  canManageCounters: true,
  canViewReports: true,
  canManageUsers: true,
  canManageSettings: true,
  canManageAutoCall: true,
  canManageSmartSystem: true,
  canManageAudio: true,
  canManageQueues: true,
};

const defaultUsers = (DEFAULT_ADMIN_USERNAME && DEFAULT_ADMIN_PASSWORD) ? [
  {
    envPrefix: "DEFAULT_ADMIN",
    username: DEFAULT_ADMIN_USERNAME,
    password: DEFAULT_ADMIN_PASSWORD,
    role: "admin",
    permissions: adminPermissions,
  },
] : [];

const getDefaultAdmin = () => defaultUsers[0];

module.exports = {
  adminPermissions,
  defaultUsers,
  getDefaultAdmin,
};
