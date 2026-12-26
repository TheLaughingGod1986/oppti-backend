jest.mock('axios', () => ({ post: jest.fn() }));

const axios = require('axios');
const { generateAltText } = require('../../lib/openai');

function providerRejection(status, message) {
  const error = new Error(message);
  error.response = { status, data: { error: { message } } };
  return error;
}

describe('generateAltText error normalization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key';
  });

  test.each([null, '', '   ', { unexpected: true }])('empty or malformed output never becomes billable placeholder text: %j', async content => {
    axios.post.mockResolvedValue({ status: 200, data: { choices: [{ message: { content } }] } });
    await expect(generateAltText({ image: { base64: 'aGVsbG8=' }, context: { filename: 'placeholder.jpg' } })).rejects.toMatchObject({
      errorCode: 'provider_invalid_response',
      httpStatusForClient: 502,
      isRetryable: true
    });
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  test('provider 400 for unsupported image throws terminal invalid_request and does not auto-retry', async () => {
    axios.post.mockRejectedValue(providerRejection(
      400,
      "You uploaded an unsupported image. Please make sure your image has of one the following formats: ['png', 'jpeg', 'gif', 'webp']."
    ));

    await expect(generateAltText({
      image: { base64: 'aGVsbG8=', mime_type: 'image/avif', filename: 'x.avif' },
      context: {}
    })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      errorCode: 'invalid_request',
      httpStatusForClient: 400,
      isRetryable: false
    });

    // The provider client performs no automatic retries: one axios call per
    // generation attempt (the only second call ever made is the
    // model-missing fallback, which is not an error retry).
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  test('provider 429 throws retryable provider_rate_limited', async () => {
    axios.post.mockRejectedValue(providerRejection(429, 'Rate limit reached for requests'));

    await expect(generateAltText({ image: { base64: 'aGVsbG8=' }, context: {} })).rejects.toMatchObject({
      code: 'UPSTREAM_RATE_LIMITED',
      errorCode: 'provider_rate_limited',
      httpStatusForClient: 503,
      isRetryable: true
    });
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  test('provider timeout throws retryable provider_timeout', async () => {
    const timeoutError = new Error('timeout of 60000ms exceeded');
    timeoutError.code = 'ECONNABORTED';
    axios.post.mockRejectedValue(timeoutError);

    await expect(generateAltText({ image: { base64: 'aGVsbG8=' }, context: {} })).rejects.toMatchObject({
      errorCode: 'provider_timeout',
      httpStatusForClient: 504,
      isRetryable: true
    });
  });

  test('network failure throws retryable provider_connection_error', async () => {
    const connError = new Error('connect ECONNREFUSED');
    connError.code = 'ECONNREFUSED';
    axios.post.mockRejectedValue(connError);

    await expect(generateAltText({ image: { base64: 'aGVsbG8=' }, context: {} })).rejects.toMatchObject({
      errorCode: 'provider_connection_error',
      httpStatusForClient: 502,
      isRetryable: true
    });
  });

  test('provider auth failure throws non-retryable provider_auth_error', async () => {
    axios.post.mockRejectedValue(providerRejection(401, 'Incorrect API key provided'));

    await expect(generateAltText({ image: { base64: 'aGVsbG8=' }, context: {} })).rejects.toMatchObject({
      code: 'BACKEND_CONFIG_ERROR',
      errorCode: 'provider_auth_error',
      isRetryable: false
    });
  });

  test('provider diagnostics never include API key fragments', async () => {
    const logger = require('../../lib/logger');
    const debug = jest.spyOn(logger, 'debug').mockImplementation(() => {});
    const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
    const credential = 'sk-unique-fixture-credential-not-real';
    const savedKey = process.env.ALTTEXT_OPENAI_API_KEY;
    process.env.ALTTEXT_OPENAI_API_KEY = credential;
    axios.post.mockRejectedValue(providerRejection(401, `Incorrect API key provided: ${credential}`));
    try {
      await expect(generateAltText({ image: { base64: 'aGVsbG8=' }, context: {} }))
        .rejects.toMatchObject({ errorCode: 'provider_auth_error', message: 'OpenAI authentication failed. Check the configured API key.' });
      const diagnostics = JSON.stringify([...debug.mock.calls, ...error.mock.calls]);
      expect(diagnostics).not.toContain(credential.slice(0, 10));
      expect(diagnostics).not.toContain('keyPrefix');
      expect(diagnostics).not.toContain('apiKeyPrefix');
    } finally {
      if (savedKey === undefined) delete process.env.ALTTEXT_OPENAI_API_KEY;
      else process.env.ALTTEXT_OPENAI_API_KEY = savedKey;
      debug.mockRestore();
      error.mockRestore();
    }
  });

  test('missing API key throws provider_auth_error without calling the provider', async () => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.ALTTEXT_OPENAI_API_KEY;

    await expect(generateAltText({ image: { base64: 'aGVsbG8=' }, context: {} })).rejects.toMatchObject({
      code: 'BACKEND_CONFIG_ERROR',
      errorCode: 'provider_auth_error'
    });
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('malformed provider response rejects instead of charging for placeholder text', async () => {
    axios.post.mockResolvedValue({ data: { choices: [] } });

    await expect(generateAltText({ image: { base64: 'aGVsbG8=' }, context: { title: 'Sample' } })).rejects.toMatchObject({ errorCode: 'provider_invalid_response' });
  });
});

describe('alt text provider protection', () => {
  const input = { image: { url: 'https://example.com/image.jpg' }, context: {} };
  const original = process.env.ALTTEXT_OPENAI_API_KEY;
  let now = Date.now();
  beforeEach(() => {
    jest.useFakeTimers({ now: now += 120000 });
    axios.post.mockReset();
    process.env.ALTTEXT_OPENAI_API_KEY = 'test';
  });
  afterEach(() => {
    jest.useRealTimers();
    if (original === undefined) delete process.env.ALTTEXT_OPENAI_API_KEY;
    else process.env.ALTTEXT_OPENAI_API_KEY = original;
  });

  test('a failed image fetch is terminal for that URL and does not block other images', async () => {
    axios.post.mockRejectedValueOnce(providerRejection(400,
      'Unable to download content from the provided URL before the timeout. https://example.com/private'));
    await expect(generateAltText(input)).rejects.toMatchObject({
      errorCode: 'image_download_timeout', httpStatusForClient: 422,
      isRetryable: false, message: expect.not.stringContaining('example.com')
    });
    axios.post.mockRejectedValueOnce(providerRejection(429, 'Rate limit reached'));
    await expect(generateAltText(input)).rejects.toMatchObject({ errorCode: 'provider_rate_limited', isRetryable: true });
    expect(axios.post).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['You have no credits remaining. Add credits to continue using the API at https://example.com/private', null],
    ['Account limit', 'insufficient_quota']
  ])('pause on exhausted provider balance and automatically recover: %s', async (message, code) => {
    const err = providerRejection(429, message);
    err.response.data.error.code = code;
    axios.post.mockRejectedValueOnce(err);
    await expect(generateAltText(input)).rejects.toMatchObject({
      code: 'BACKEND_CONFIG_ERROR', errorCode: 'provider_balance_exhausted',
      httpStatusForClient: 503, isRetryable: false, message: expect.not.stringContaining('example.com')
    });
    jest.advanceTimersByTime(59999);
    await expect(generateAltText(input)).rejects.toMatchObject({
      providerCallSkipped: true, errorCode: 'provider_balance_exhausted', isRetryable: false
    });
    expect(axios.post).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    axios.post.mockResolvedValueOnce({data: { choices: [{ message: { content: 'Fresh result' } }] }});
    await expect(generateAltText(input)).resolves.toMatchObject({altText: 'Fresh result'});
    expect(axios.post).toHaveBeenCalledTimes(2);
  });
});
