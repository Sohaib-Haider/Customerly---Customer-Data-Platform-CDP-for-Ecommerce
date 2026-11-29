import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient, ApiError, query } from '../api';
import { money } from '../format';
import { buildReview } from '../pages/Review';

afterEach(() => vi.unstubAllGlobals());
describe('backend integration contracts', () => {
  it('identifies non-JSON backend responses by status and endpoint', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500,
      json: async () => { throw new SyntaxError('HTML response'); } }));
    await expect(new ApiClient('test').post('/api/audiences/prepare/', {}))
      .rejects.toThrow('HTTP 500) for /api/audiences/prepare/');
  });
  it('sends the in-memory bearer token and preserves multipart boundaries', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({ id: 'batch' }) }); vi.stubGlobal('fetch', fetcher);
    const form = new FormData(); form.append('files', new File(['id\n001'], 'customers.csv'));
    await new ApiClient('temporary-test-token').post('/api/ingestion/batches/', form);
    const request = fetcher.mock.calls[0][1];
    expect(request.headers.get('Authorization')).toBe('Bearer temporary-test-token');
    expect(request.headers.has('Content-Type')).toBe(false);
    expect(request.body).toBe(form);
    expect(localStorage.length).toBe(0);
  });
  it('does not retry a failed write and exposes structured validation data', async () => {
    const body = { id: 'batch', status: 'validation_failed', report: { errors: { field: 'orders.customer_id' } } };
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 422, json: async () => body }); vi.stubGlobal('fetch', fetcher);
    const result = new ApiClient('test').post('/api/ingestion/batches/batch/validate/', { revision: 2 });
    await expect(result).rejects.toMatchObject({ status: 422, body });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('handles token expiry explicitly', async () => {
    const expired = vi.fn(); vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ detail: 'expired' }) }));
    await expect(new ApiClient('test', expired).get('/api/customers/')).rejects.toBeInstanceOf(ApiError);
    expect(expired).toHaveBeenCalledOnce();
  });
  it('encodes searches and keeps money formatting exact', () => {
    expect(query({ search: 'name+tag@example.com', offset: 0, source: '' })).toContain('search=name%2Btag%40example.com');
    expect(money('9007199254740993.25', 'GBP')).toBe('GBP 9,007,199,254,740,993.25');
  });
  it('only submits explicitly approved fields and preserves occurrence policy', () => {
    const review = buildReview([{ file_id: 'file', fields: [{ source: 'mail', target: 'customers.email', decision: 'approved' }, { source: 'extra', target: 'customers.tenure', decision: 'pending' }, { source: 'ignored', target: '', decision: 'ignored' }],
      bindings: [{ source_column: 'client', target: 'orders.customer_id' }], calculations: [], identity_columns: { order_items: ['line'], events: [] }, deduplicate: false }],
      { churn: { enabled: true, update_memberships: false, membership_threshold: '', observation_date: '' }, clv: { enabled: false, update_memberships: false, membership_threshold: '', observation_date: '' } });
    expect(review.files[0].set_targets).toEqual([{ source_column: 'mail', target_table: 'customers', target_column: 'email' }]);
    expect(review.files[0].reject).toEqual(['ignored']);
    expect(review.files[0].identity_columns).toEqual({ order_items: ['line'] });
    expect(review.segment_options.churn).not.toHaveProperty('membership_threshold');
    expect(review.files[0].deduplicate).toBe(false);
  });
});

describe('signed-in workspace token renewal', () => {
  it('renews an expired workspace token once and retries the request', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ detail: 'expired' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ results: [] }) });
    vi.stubGlobal('fetch', fetcher);
    const expired = vi.fn(); const renew = vi.fn().mockResolvedValue('fresh-token');
    await expect(new ApiClient('old-token', expired, renew).get('/api/customers/')).resolves.toEqual({ results: [] });
    expect(renew).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[1][1].headers.get('Authorization')).toBe('Bearer fresh-token');
    expect(expired).not.toHaveBeenCalled();
  });
  it('never loops: a rejected renewed token is not renewed again', async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ detail: 'expired' }) });
    vi.stubGlobal('fetch', fetcher);
    const renew = vi.fn().mockResolvedValue('fresh-token');
    await expect(new ApiClient('old-token', vi.fn(), renew).get('/api/customers/')).rejects.toBeInstanceOf(ApiError);
    expect(renew).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('a failed renewal does not open the developer token prompt', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ detail: 'expired' }) }));
    const expired = vi.fn();
    await expect(new ApiClient('old-token', expired, vi.fn().mockResolvedValue(null)).get('/api/customers/')).rejects.toBeInstanceOf(ApiError);
    expect(expired).not.toHaveBeenCalled();
  });
  it('developer-token mode still asks for a new token', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ detail: 'expired' }) }));
    const expired = vi.fn();
    await expect(new ApiClient('old-token', expired, vi.fn().mockResolvedValue(undefined)).get('/api/customers/')).rejects.toBeInstanceOf(ApiError);
    expect(expired).toHaveBeenCalledOnce();
  });
});


it('submits automatic segment settings without technical values', () => {
  const result = buildReview([], { clv: { enabled: true, update_memberships: true, observation_date: '', membership_threshold: '' },
    churn: { enabled: true, update_memberships: true, observation_date: '', membership_threshold: '' } });
  expect(result.segment_options.clv).toEqual({ enabled: true, update_memberships: true });
  expect(result.segment_options.churn).toEqual({ enabled: true, update_memberships: true });
});


it('uploads one authenticated multipart batch with byte-based progress for each file', async () => {
  const requests: any[] = [];
  class Request {
    upload: any = {}; headers: Record<string, string> = {}; status = 201; responseText = '{"id":"batch"}'; payload: any;
    onload: any; onerror: any; onabort: any;
    constructor() { requests.push(this); }
    open = vi.fn();
    setRequestHeader(name: string, value: string) { this.headers[name] = value; }
    send(payload: any) { this.payload = payload; }
  }
  vi.stubGlobal('XMLHttpRequest', Request);
  const form = new FormData(); form.set('source_id', 'source'); form.set('request_key', 'stable-key');
  form.append('files', new File(['A'.repeat(5000)], 'first.csv'));
  form.append('files', new File(['B'.repeat(5000)], 'second.csv'));
  const progress = vi.fn();
  const pending = new ApiClient('test-token').upload('/api/ingestion/batches/', form, progress);
  const request = requests[0];
  expect(request.headers.Authorization).toBe('Bearer test-token');
  expect(request.headers['Content-Type']).toContain('multipart/form-data; boundary=customerly-');
  const body = await new Promise<string>(resolve => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.readAsText(request.payload); });
  expect(body).toContain('name="source_id"\r\n\r\nsource');
  expect(body).toContain('name="request_key"\r\n\r\nstable-key');
  expect(body).toContain('filename="first.csv"');
  request.upload.onprogress({ lengthComputable: true, loaded: body.indexOf('A'.repeat(100)) + 2500 });
  expect(progress.mock.calls.at(-1)?.[0].map((file: any) => file.percent)).toEqual([50, 0]);
  request.upload.onload();
  expect(progress.mock.calls.at(-1)?.[0].map((file: any) => file.percent)).toEqual([100, 100]);
  request.onload();
  await expect(pending).resolves.toEqual({ id: 'batch' });
  expect(requests).toHaveLength(1);
});
