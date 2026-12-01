/**
 * Authoritative Validation and Payload Construction Module for User Management
 * 
 * Rules:
 * 1. Password policy: minimum 4 characters long.
 * 2. In Edit User, omit password ONLY when genuinely empty ('', null, undefined).
 * 3. Nonempty values failing policy must be rejected with an inline error and prevent submission.
 * 4. Password characters must NEVER be trimmed.
 * 5. Consistent handling across Add User, Edit User, and Reset Password.
 */

const PASSWORD_POLICY = {
  minLength: 4,
  errorMessage: 'Password must be at least 4 characters long',
  requiredMessage: 'Password is required'
};

const isGenuinelyEmpty = (val) => {
  return val === '' || val === null || val === undefined;
};

const validatePasswordPolicy = (password, isRequired = true) => {
  if (isGenuinelyEmpty(password)) {
    if (isRequired) {
      return { valid: false, error: PASSWORD_POLICY.requiredMessage, isEmpty: true };
    }
    return { valid: true, error: null, isEmpty: true };
  }

  // Nonempty value: must satisfy policy (length >= 4) without trimming password characters
  if (typeof password !== 'string' || password.length < PASSWORD_POLICY.minLength) {
    return { valid: false, error: PASSWORD_POLICY.errorMessage, isEmpty: false };
  }

  return { valid: true, error: null, isEmpty: false };
};

const validateUserForm = (formData, isEditing = false) => {
  const errors = {};

  if (!formData || !formData.username || !formData.username.trim()) {
    errors.username = 'Username is required';
  }

  const pwdValidation = validatePasswordPolicy(formData?.password, !isEditing);
  if (!pwdValidation.valid) {
    errors.password = pwdValidation.error;
  }

  if (formData?.role === 'counter' && !formData?.counterId) {
    errors.counterId = 'Please select a physical counter station';
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors
  };
};

const buildCreateUserPayload = (formData) => {
  const validation = validateUserForm(formData, false);
  if (!validation.isValid) {
    const err = new Error(validation.errors.password || validation.errors.username || 'Validation failed');
    err.validationErrors = validation.errors;
    throw err;
  }

  return {
    username: formData.username.trim(),
    password: formData.password, // DO NOT TRIM password characters
    role: formData.role || 'operator',
    counterId: ['counter', 'operator'].includes(formData.role) && formData.counterId ? formData.counterId : null,
    departmentId: formData.departmentId || null,
    permissions: formData.permissions || {}
  };
};

const buildUpdateUserPayload = (formData) => {
  const validation = validateUserForm(formData, true);
  if (!validation.isValid) {
    const err = new Error(validation.errors.password || validation.errors.username || 'Validation failed');
    err.validationErrors = validation.errors;
    throw err;
  }

  const payload = {
    username: formData.username.trim(),
    role: formData.role || 'operator',
    counterId: ['counter', 'operator'].includes(formData.role) && formData.counterId ? formData.counterId : null,
    departmentId: formData.departmentId || null,
    permissions: formData.permissions || {}
  };

  // Omit password ONLY when genuinely empty
  if (!isGenuinelyEmpty(formData.password)) {
    payload.password = formData.password; // DO NOT TRIM password characters
  }

  return payload;
};

const validateResetPassword = (newPassword) => {
  const pwdValidation = validatePasswordPolicy(newPassword, true);
  return {
    isValid: pwdValidation.valid,
    error: pwdValidation.error
  };
};

const buildResetPasswordPayload = (newPassword) => {
  const validation = validateResetPassword(newPassword);
  if (!validation.isValid) {
    const err = new Error(validation.error);
    err.validationError = validation.error;
    throw err;
  }
  return {
    password: newPassword // DO NOT TRIM password characters
  };
};

export {
  PASSWORD_POLICY,
  isGenuinelyEmpty,
  validatePasswordPolicy,
  validateUserForm,
  buildCreateUserPayload,
  buildUpdateUserPayload,
  validateResetPassword,
  buildResetPasswordPayload
};

// CommonJS compatibility for Node.js test runners
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PASSWORD_POLICY,
    isGenuinelyEmpty,
    validatePasswordPolicy,
    validateUserForm,
    buildCreateUserPayload,
    buildUpdateUserPayload,
    validateResetPassword,
    buildResetPasswordPayload
  };
}
