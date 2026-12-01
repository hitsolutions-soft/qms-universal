/**
 * Display-safe counter payloads for public API/socket consumers.
 * Never include credentials, operator links, settings, or user objects.
 * colorTheme is the patient-screen palette only.
 */
const { canonicalDisplayTheme } = require('./displayThemes');

function sanitizeTicketForPublicDisplay(ticket) {
  if (!ticket) return null;
  const status = String(ticket.status || '').toLowerCase();
  if (status && status !== 'called' && status !== 'serving') return null;
  return {
    id: ticket.id || ticket._id,
    _id: ticket.id || ticket._id,
    ticketNumber: ticket.ticketNumber || ticket.ticket_number || null,
    status: ticket.status || null,
    calledAt: ticket.calledAt || ticket.called_at || null,
    isRecall: Boolean(
      ticket.isRecall ||
      (ticket.call_count && ticket.call_count > 1) ||
      (ticket.callCount && ticket.callCount > 1)
    )
  };
}

function formatPublicDisplayCounter(counter, options = {}) {
  if (!counter) return null;
  const id = counter.id || counter._id;
  const dept = counter.department && typeof counter.department === 'object' ? counter.department : null;
  const deptId = counter.departmentId || counter.department_id || (dept && (dept.id || dept._id)) || null;
  const payload = {
    id,
    _id: id,
    counterNumber: counter.counterNumber ?? counter.counter_number ?? null,
    name: counter.name || null,
    status: counter.status || null,
    enabled: counter.enabled !== false,
    departmentId: deptId,
    department: dept ? {
      id: dept.id || dept._id,
      _id: dept.id || dept._id,
      name: dept.name || null,
      code: dept.code || null,
      prefix: dept.prefix || null
    } : null,
    currentTicket: sanitizeTicketForPublicDisplay(counter.currentTicket || counter.current_ticket),
    colorTheme: canonicalDisplayTheme(
      counter.colorTheme ||
      counter.waitingScreenSettings?.colorTheme ||
      counter.waiting_screen_settings?.colorTheme
    )
  };
  if (options.patientScreenLink) {
    payload.patientScreenLink = options.patientScreenLink;
    payload.counterScreenLink = options.patientScreenLink;
  } else if (counter.patientScreenLink || counter.counterScreenLink) {
    payload.patientScreenLink = counter.patientScreenLink || counter.counterScreenLink;
    payload.counterScreenLink = counter.counterScreenLink || counter.patientScreenLink;
  }
  return payload;
}

function emitPublicCounterUpdated(io, counter, options = {}) {
  if (!io || !counter) return;
  const payload = formatPublicDisplayCounter(counter, options);
  if (payload) io.emit('counter-updated', payload);
}

module.exports = {
  sanitizeTicketForPublicDisplay,
  formatPublicDisplayCounter,
  emitPublicCounterUpdated
};
