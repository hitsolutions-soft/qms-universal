const assert = require('assert');
const {
  normalizeVoiceLanguage,
  spellEnglishTicket,
  naturalEnglishNumber,
  spellUrduTicket,
  naturalUrduNumber,
  getEnglishAnnouncementMessage,
  getUrduAnnouncementMessage,
  createLanguageResolver,
} = require('../utils/voiceLanguage');

async function run() {
  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    try {
      await fn();
      console.log('  ✅', name);
      passed++;
    } catch (e) {
      console.error('  ❌', name, e.message);
      failed++;
    }
  }

  await test('normalize english/urdu/both aliases', () => {
    assert.strictEqual(normalizeVoiceLanguage('english'), 'en');
    assert.strictEqual(normalizeVoiceLanguage('EN'), 'en');
    assert.strictEqual(normalizeVoiceLanguage('urdu'), 'ur');
    assert.strictEqual(normalizeVoiceLanguage('ur'), 'ur');
    assert.strictEqual(normalizeVoiceLanguage('both'), 'both');
    assert.strictEqual(normalizeVoiceLanguage('bilingual'), 'both');
    assert.strictEqual(normalizeVoiceLanguage(''), null);
  });

  await test('english ticket spelling preserves zeros without letter/digit words', () => {
    assert.strictEqual(spellEnglishTicket('E001'), 'E zero zero one');
    assert.strictEqual(spellEnglishTicket('C001'), 'Cee zero zero one');
    assert.strictEqual(spellEnglishTicket('PD002'), 'P D zero zero two');
    assert.ok(!spellEnglishTicket('E001').includes('letter'));
    assert.ok(!spellEnglishTicket('E001').includes('digit'));
  });

  await test('english counter is natural', () => {
    assert.strictEqual(naturalEnglishNumber(2), 'two');
    assert.strictEqual(naturalEnglishNumber(12), 'twelve');
    assert.strictEqual(naturalEnglishNumber(24), 'twenty-four');
  });

  await test('english announcement matches approved pattern', () => {
    const msg = getEnglishAnnouncementMessage('E001', 2, false);
    assert.strictEqual(
      msg,
      'Ticket number E zero zero one, please proceed to counter two.'
    );
    const recall = getEnglishAnnouncementMessage('E001', 2, true);
    assert.strictEqual(
      recall,
      'Once again, ticket number E zero zero one, please proceed to counter two.'
    );
  });

  await test('urdu wording uses صفر and براہِ کرم', () => {
    assert.strictEqual(spellUrduTicket('E001'), 'ای، صفر صفر ایک');
    assert.strictEqual(naturalUrduNumber(2), 'دو');
    const msg = getUrduAnnouncementMessage('E001', 2, false);
    assert.strictEqual(
      msg,
      'ٹکٹ نمبر ای، صفر صفر ایک، براہِ کرم کاؤنٹر نمبر دو پر تشریف لائیں۔'
    );
    const recall = getUrduAnnouncementMessage('E001', 2, true);
    assert.ok(recall.startsWith('ایک بار پھر،'));
    assert.ok(recall.includes('براہِ کرم'));
    assert.ok(!msg.includes('زیرو'));
    assert.ok(!msg.includes('برائے کرم'));
  });

  await test('resolver prefers explicit language over settings', async () => {
    const resolver = createLanguageResolver(async () => ({
      voiceSettings: { language: 'urdu' },
    }));
    assert.strictEqual(await resolver.resolveEffectiveLanguage('english'), 'en');
    assert.strictEqual(await resolver.resolveEffectiveLanguage(null), 'ur');
  });

  await test('resolver falls back when settings missing', async () => {
    const resolver = createLanguageResolver(async () => null, { fallback: 'ur' });
    assert.strictEqual(await resolver.resolveEffectiveLanguage(undefined), 'ur');
  });

  console.log(`\nvoice_language.test.js: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
