# QMS UNIVERSAL — UI, CODE QUALITY & FRONTEND ARCHITECTURE AUDIT

**Document ID**: AUDIT-UI-2026-V1  
**Target Codebase**: `frontend/src/` & Client UI Components  
**Classification**: Frontend Architecture, Component Design & Maintainability Review  
**Status**: Authoritative

---

## 1. Frontend Architecture & Design Overview

The QMS Universal client interface is a React single-page application built on React 18.2.0, React Router v6.8.0, and Socket.IO Client v4.8.1. It powers three distinct visual user experiences:
1. **Patient Touch Dispensers**: Self-service touchscreens issuing numbered queue slips.
2. **Operator Workstations**: Counter dashboards used by doctors, registration staff, and cashiers to call, recall, hold, transfer, and complete patient tickets.
3. **Public Waiting Area Displays**: High-definition TV screens displaying current numbers, audio chimes, announcements, and video advertisements.

---

## 2. Code Quality & Component Architecture Findings

### FINDING UI-01: Massive Monolithic React Components with Mixed Concerns
- **Severity**: **High**
- **Evidence**:
  - `frontend/src/components/CounterControl.js`: 1,840+ lines of code combining audio playback logic, socket subscription handlers, local storage caches, modal state, printing triggers, and complex rendering trees.
  - `frontend/src/components/SystemSettings.js`: 1,220+ lines handling 8 different configuration tabs in a single component.
  - `frontend/src/components/TicketRegister.js`: 820+ lines managing touch layout, sound chimes, thermal printing bridges, and animations.
- **Business Impact**: Severe maintainability bottleneck. Introducing a small feature (such as a new counter button or department badge) risks breaking unrelated keyboard shortcuts, socket listeners, or print routines.
- **Recommended Correction**: Decompose `CounterControl.js` into focused child components (`CounterQueueList`, `CounterActionToolbar`, `CounterTicketDetails`, `CounterRecallModal`). Extract custom hooks for socket lifecycle (`useQueueEvents`) and printing (`useThermalPrinter`).
- **Dependencies**: `frontend/src/components/CounterControl.js`.
- **Testing Requirements**: Visual regression test verifying exact layout and button states after decomposition.

### FINDING UI-02: Component Duplication Between Legacy and Universal Screens
- **Severity**: **Medium**
- **Evidence**:
  - `frontend/src/components/TicketRegister.js` vs `frontend/src/components/TicketDispenser.js`.
  - `frontend/src/components/UniversalDisplay.js` vs `frontend/src/components/WaitingArea.js` vs `frontend/src/components/IndividualWaitingScreen.js`.
  - `frontend/src/styles/WaitingArea.css` vs `frontend/src/styles/UniversalDisplay.css` vs `BRANCH1_UWAT_STYLE_REFERENCE_v1.0.21/UWAT-only-layout.css`.
- **Business Impact**: Inconsistent styling and bug fixes applied to one display component fail to reflect on other branches or screen variants. Double maintenance cost for frontend engineers.
- **Recommended Correction**: Consolidate into unified, theme-driven components (`QueueDisplayScreen`, `PatientDispenserScreen`) that accept layout props (`theme="universal" | "compact" | "dual-column"`). Retire redundant legacy duplicates.
- **Dependencies**: `frontend/src/App.js` routes.
- **Testing Requirements**: Visual verification of all display variants against approved mockups.

### FINDING UI-03: Zero TypeScript Coverage and Untyped Data Contracts
- **Severity**: **Medium**
- **Evidence**:
  - 100% of frontend source code is written in plain JavaScript (`.js` and `.jsx`).
  - No TypeScript interfaces, types, or runtime contract validation (e.g., Zod) exist for Socket.IO event payloads (`ticketCalled`, `queueUpdated`) or REST API responses.
- **Business Impact**: Frequent runtime `TypeError: Cannot read properties of undefined` during network variations or unexpected null values in backend responses (e.g., missing department prefix or unassigned counter numbers).
- **Recommended Correction**: Introduce TypeScript incrementally. Define strict type contracts (`ITicket`, `ICounter`, `IDepartment`, `IQueueEvent`) shared between frontend and backend.
- **Dependencies**: `frontend/tsconfig.json`.
- **Testing Requirements**: `tsc --noEmit` validation in build pipeline.

### FINDING UI-04: Excessive Component Re-renders on High-Frequency Socket Events
- **Severity**: **Medium**
- **Evidence**:
  - In `frontend/src/components/CounterControl.js`, incoming Socket.IO events (`counterUpdated`, `ticketCalled`) trigger top-level `setState` calls that re-evaluate the entire queue list, sound systems, and counter metadata without `React.memo` or memoized selector hooks (`useMemo`, `useCallback`).
- **Business Impact**: High CPU and memory utilization on low-spec counter mini-PCs (e.g., Intel Celeron / 4GB RAM) during active hospital rush hours, causing sluggish keyboard responsiveness when calling patients.
- **Recommended Correction**: Introduce Zustand or lightweight state stores with selector subscriptions so that queue changes re-render only affected list items rather than the entire dashboard.
- **Dependencies**: `frontend/package.json`.
- **Testing Requirements**: Performance profiling using React DevTools Profiler measuring render durations under 10 rapid socket updates.

### FINDING UI-05: Fragmented Styling Architecture with Global CSS Clashes
- **Severity**: **Low**
- **Evidence**:
  - `frontend/src/styles/` contains 32 individual global `.css` files (`ClientFixes.css`, `global.css`, `Dashboard.css`, etc.) without CSS Modules, BEM naming enforcement, or Tailwind utility scoping.
  - Generic selectors like `.card`, `.btn-primary`, `.header` collide across pages.
- **Business Impact**: Unintended visual side-effects across screens; styling an administrative button alters dispenser kiosk buttons.
- **Recommended Correction**: Standardize on CSS Modules (`[name].module.css`) or scoped Tailwind CSS v4 design tokens.
- **Dependencies**: `frontend/src/styles/`.
- **Testing Requirements**: Cross-screen visual audit verifying zero unintended style overrides.
