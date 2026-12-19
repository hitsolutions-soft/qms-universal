/** Manual-call policy: Complete must never schedule another patient. */
module.exports = {
  cancelDeferredAutoCall: () => false
};
