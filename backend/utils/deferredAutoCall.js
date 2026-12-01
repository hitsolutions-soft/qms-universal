/** Manual-call policy: Complete must never schedule another patient. */
module.exports = {
  scheduleDeferredAutoCall: () => false,
  cancelDeferredAutoCall: () => false,
  hasDeferredAutoCall: () => false,
  getDeferredAutoCallInfo: () => null,
  clearAllDeferredAutoCalls: () => {}
};
