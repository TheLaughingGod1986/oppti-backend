jest.mock('../../lib/openai', () => ({
  generateAltText: jest.fn().mockResolvedValue({
    altText: 'mock alt',
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    meta: { modelUsed: 'mock', generation_time_ms: 1 }
  })
}));
jest.mock('../../services/quota', () => ({
  reserveGenerationQuota: jest.fn(),
  finalizeGenerationQuotaReservation: jest.fn().mockResolvedValue({ error: null, data: { status: 'succeeded' } }),
  getQuotaStatus: jest.fn().mockResolvedValue({ plan_type: 'pro', credits_used: 1, credits_remaining: 9, total_limit: 10 })
}));
jest.mock('../../services/usage', () => ({ recordUsage: jest.fn().mockResolvedValue({ error: null, data: { id: 'usage_1' } }) }));
jest.mock('../../services/imageAltState', () => ({ upsertGeneratedImageAltState: jest.fn().mockResolvedValue({ error: null }) }));
jest.mock('../../services/usageAttribution', () => ({ resolveUsageAttributionUserId: jest.fn().mockResolvedValue({ userId: null, source: 'none' }) }));

const logger = require('../../lib/logger');
const quotaService = require('../../services/quota');
const { processLicensedBulkItem } = require('../../services/bulkAltTextProcessor');
const { expectNoCredentialSlices } = require('../helpers/credentialSlices');

const RAW_SITE_KEY = 'qa-raw-site-key-secret-0001';
const KEY = 'QA-FAKE-LICENSE-KEY-0001';

function supabase() {
  const c = { select: () => c, eq: () => c, maybeSingle: () => Promise.resolve({ data: { id: 'lic_row_1' }, error: null }) };
  return { from: () => c };
}

describe('bulk item credit settlement', () => {
  let spies;
  beforeEach(() => {
    jest.clearAllMocks();
    spies = ['warn', 'info', 'debug', 'error'].map((level) => jest.spyOn(logger, level).mockImplementation(() => {}));
  });
  afterEach(() => spies.forEach((spy) => spy.mockRestore()));
  const calls = () => spies.flatMap((spy) => spy.mock.calls);

  async function run(site, error = null) {
    quotaService.reserveGenerationQuota.mockResolvedValue(error
      ? { error, message: 'denied', status: 402, site }
      : { error: null, reservation: { generation_request_id: 'gr_1', quota_source: 'site_quota' }, site });
    return processLicensedBulkItem({
      supabase: supabase(),
      licenseKey: KEY,
      siteKey: RAW_SITE_KEY,
      userInfo: { user_id: '1' },
      image: { url: 'https://example.com/img.jpg', width: 1, height: 1 },
      itemContext: {},
      jobId: 'job_1',
      itemIndex: 0,
      clientItemId: 'item_1'
    });
  }

  const { recordUsage } = require('../../services/usage');
  const { upsertGeneratedImageAltState } = require('../../services/imageAltState');
  const { resolveUsageAttributionUserId } = require('../../services/usageAttribution');
  const { generateAltText } = require('../../lib/openai');
  const finalize = quotaService.finalizeGenerationQuotaReservation;
  const site = { id: 'site_1', site_hash: RAW_SITE_KEY };

  function expectOneDecision(success) {
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      generationRequestId: 'gr_1', success
    }));
  }

  test.each([
    ['attribution', resolveUsageAttributionUserId],
    ['usage', recordUsage],
    ['image state', upsertGeneratedImageAltState]
  ])('preserves output if %s throws after settlement', async (_label, write) => {
    write.mockRejectedValueOnce(new Error(RAW_SITE_KEY));
    expect(await run(site)).toMatchObject({ success: true, altText: 'mock alt' });
    expectOneDecision(true);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(upsertGeneratedImageAltState).toHaveBeenCalledTimes(1);
    expectNoCredentialSlices(calls(), [RAW_SITE_KEY, KEY]);
  });

  test.each(['throws', 'error', 'released', 'missing status'])('finalizer %s cannot trigger a second decision or usage debit', async mode => {
    if (mode === 'throws') finalize.mockRejectedValueOnce(new Error(KEY));
    else if (mode === 'error') finalize.mockResolvedValueOnce({ error: new Error(KEY) });
    else finalize.mockResolvedValueOnce({ data: mode === 'released' ? { status: 'released' } : {} });
    expect(await run(site)).toMatchObject({ success: true, altText: 'mock alt' });
    expectOneDecision(true);
    expect(recordUsage).not.toHaveBeenCalled();
    expect(upsertGeneratedImageAltState).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('[usage] generation_accounting_trace',
      expect.objectContaining({ usage_logs_write_error: 'USAGE_SKIPPED_UNCONFIRMED_DEBIT' }));
    expectNoCredentialSlices(calls(), [RAW_SITE_KEY, KEY]);
  });

  test.each(['error', 'blank'])('provider %s releases once without usage', async mode => {
    if (mode === 'error') generateAltText.mockRejectedValueOnce(new Error('provider unavailable'));
    else generateAltText.mockResolvedValueOnce({ altText: '   ' });
    expect(await run(site)).toMatchObject({ success: false });
    expectOneDecision(false);
    expect(recordUsage).not.toHaveBeenCalled();
    expect(upsertGeneratedImageAltState).not.toHaveBeenCalled();
  });

  test('confirmed success records one credit', async () => {
    expect(await run(site)).toMatchObject({ success: true, altText: 'mock alt' });
    expectOneDecision(true);
    expect(recordUsage).toHaveBeenCalledTimes(1);
    expect(recordUsage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ creditsUsed: 1 }));
  });
});
