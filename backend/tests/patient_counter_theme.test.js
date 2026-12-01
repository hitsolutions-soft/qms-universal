const assert = require('assert');
const { normalizePatientCounterTheme, normalizeHexColor } = require('../utils/patientCounterTheme');

assert.deepStrictEqual(normalizePatientCounterTheme(null), { preset: 'blue', customColor: null });
assert.deepStrictEqual(normalizePatientCounterTheme({ preset: 'Green' }), { preset: 'green', customColor: null });
assert.deepStrictEqual(
  normalizePatientCounterTheme({ preset: 'custom', customColor: '#1B4F8A' }),
  { preset: 'custom', customColor: '#1b4f8a' }
);
assert.strictEqual(normalizeHexColor('#abc'), '#aabbcc');
assert.throws(() => normalizePatientCounterTheme({ preset: 'pink' }), /Choose Blue/);
assert.throws(() => normalizePatientCounterTheme({ preset: 'custom', customColor: 'red' }), /hex color/);
assert.throws(() => normalizePatientCounterTheme({ preset: 'custom', customColor: 'javascript:alert(1)' }), /hex color/);

console.log('patient counter theme validation ok');
