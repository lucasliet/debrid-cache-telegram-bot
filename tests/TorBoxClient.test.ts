import { assert, test, vi } from 'vitest';
import { describeInvalidLink, TorBoxClient } from '@/torbox/TorBoxClient.ts';
import { TorBoxError } from '@/torbox/TorBoxError.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';
import { FakeTorBox } from './support/fakeTorBox.ts';
import { rejects } from './support/rejects.ts';

function clientFor(fetchImpl: typeof fetch, sleeps: number[] = []) {
	return new TorBoxClient({
		token: 'fake-key',
		fetch: fetchImpl,
		minIntervalMs: 0,
		sleep: (ms) => {
			sleeps.push(ms);
			return Promise.resolve();
		},
	});
}

test('sends the bearer token and creates a single package without overriding seed', async () => {
	const api = new FakeTorBox();
	const created = await clientFor(api.fetch).create({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:abc&dn=a b' });

	assert.deepStrictEqual(created.torrent_id, 1);
	const [request] = api.requests;
	assert.strictEqual(request.headers.get('Authorization'), 'Bearer fake-key');
	assert.strictEqual(request.form?.get('allow_zip'), 'false');
	assert.strictEqual(request.form?.get('details'), 'true');
	assert.strictEqual(request.form?.get('magnet'), 'magnet:?xt=urn:btih:abc&dn=a b');
	assert.isNull(request.form?.get('seed'));
});

test('uploads .torrent bytes as multipart file with allow_zip=false', async () => {
	const api = new FakeTorBox();
	const bytes = new TextEncoder().encode('d8:announce0:e').slice().buffer;
	const created = await clientFor(api.fetch).create({ kind: 'file', bytes });

	assert.strictEqual(created.torrent_id, 1);
	assert.include(api.requests[0].headers.get('Content-Type') ?? '', 'multipart/form-data; boundary=');
	const file = api.requests[0].form?.get('file');
	assert.isTrue(file instanceof File);
	assert.strictEqual(await (file as File).text(), 'd8:announce0:e');
});

test('returns queued_id when TorBox queues the addition', async () => {
	const api = new FakeTorBox();
	api.queueOnCreate = true;
	const created = await clientFor(api.fetch).create({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:abc' });
	assert.strictEqual(created.queued_id, 1);
	assert.isUndefined(created.torrent_id);
});

test('paginates mylist and queued lists separately and requests fresh data on demand', async () => {
	const api = new FakeTorBox();
	const client = clientFor(api.fetch);
	await client.create({ kind: 'magnet', magnet: 'magnet:?xt=urn:btih:abc' });
	api.seedQueued({ id: 1, name: 'waiting' });

	const active = await client.list({ bypassCache: true });
	const queued = await client.list({ queued: true, bypassCache: true });

	assert.deepStrictEqual(
		active.map((item) => item.id),
		[1],
	);
	assert.deepStrictEqual(
		queued.map((item) => item.id),
		[1],
	);
	assert.deepStrictEqual(
		api.requestsTo('GET', '/torrents/mylist').map((request) => request.query.get('bypass_cache')),
		['true'],
	);
	assert.strictEqual(api.requestsTo('GET', '/queued/getqueued')[0].query.get('type'), 'torrent');
});

test('returns undefined when myitem answers 404 with success true and null data', async () => {
	const item = await clientFor(new FakeTorBox().fetch).item(999, { bypassCache: true });
	assert.isUndefined(item);
});

test('deletes active torrents and queued entries through their own endpoints, never using all', async () => {
	const api = new FakeTorBox();
	api.seedTorrent({ id: 5, name: 'active' });
	api.seedQueued({ id: 5, name: 'queued' });
	const client = clientFor(api.fetch);

	await client.remove(5, true);
	await client.remove(5, false);

	assert.deepStrictEqual(JSON.parse(api.requestsTo('POST', '/queued/controlqueued')[0].body), { operation: 'delete', queued_id: 5 });
	assert.deepStrictEqual(JSON.parse(api.requestsTo('POST', '/torrents/controltorrent')[0].body), { operation: 'delete', torrent_id: 5 });
	assert.deepStrictEqual([...api.queued.keys()], []);
	assert.deepStrictEqual([...api.torrents.keys()], []);
});

test('requests a single file link with file_id=0 using query token and no bearer header', async () => {
	const api = new FakeTorBox();
	api.seedTorrent({ id: 9, name: 'single', files: [{ id: 0, name: 'single.iso', size: 1024 }] });

	const link = await clientFor(api.fetch).link(9, 0);

	assert.strictEqual(link, 'https://cdn.torbox.example/9/0?expires=123');
	const [request] = api.requestsTo('GET', '/torrents/requestdl');
	assert.isNull(request.headers.get('Authorization'));
	assert.strictEqual(request.query.get('file_id'), '0');
	assert.strictEqual(request.query.get('token'), 'fake-key');
});

test('requests a whole-torrent zip link with zip_link=true and without file_id', async () => {
	const api = new FakeTorBox();
	api.seedTorrent({
		id: 9,
		name: 'multi-file pack',
		allow_zipped: false,
		files: [
			{ id: 0, name: 'a.nsp', size: 1024 },
			{ id: 1, name: 'b.nsp', size: 2048 },
		],
	});

	const link = await clientFor(api.fetch).zipLink(9);

	assert.strictEqual(link, 'https://cdn.torbox.example/9/pack.zip?expires=123');
	const [request] = api.requestsTo('GET', '/torrents/requestdl');
	assert.isNull(request.headers.get('Authorization'));
	assert.strictEqual(request.query.get('zip_link'), 'true');
	assert.isNull(request.query.get('file_id'));
	assert.strictEqual(request.query.get('torrent_id'), '9');
	assert.strictEqual(request.query.get('token'), 'fake-key');
});

test('strips query parameters embedding the API key from download links before delivering them', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const cdnZip = 'https://store-088.wnam.tb-cdn.io/pack.zip?token=fake-key&expires=123';
		for (const call of [(client: TorBoxClient) => client.link(1, 0), (client: TorBoxClient) => client.zipLink(1)]) {
			const link = await call(clientFor(async () => Response.json({ success: true, data: cdnZip })));
			assert.strictEqual(link, 'https://store-088.wnam.tb-cdn.io/pack.zip?expires=123');
			assert.notInclude(link, 'fake-key');
		}
		const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
		assert.include(logged, 'stripped');
		assert.notInclude(logged, 'fake-key');
		assert.notInclude(logged, 'store-088.wnam.tb-cdn.io');
	} finally {
		warn.mockRestore();
	}
});

test('never exposes request tokens through links or transport failures', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		for (const fetchImpl of [
			async () => Response.json({ success: true, data: 'https://cdn.example/fake-key/pack.zip' }),
			async () => Response.json({ success: true, data: 'http://example.org/file?token=fake-key' }),
			async () => {
				throw new Error('bad fake-key at https://api.torbox.app/v1/api/torrents/requestdl?token=fake-key');
			},
		]) {
			for (const call of [(client: TorBoxClient) => client.link(1, 0), (client: TorBoxClient) => client.zipLink(1)]) {
				const error = await rejects(() => call(clientFor(fetchImpl)), UserFacingError);
				assert.notInclude(error.message, 'fake-key');
			}
		}
		const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
		assert.notInclude(logged, 'fake-key');
	} finally {
		warn.mockRestore();
	}
});

test('describes rejected download links with structural metadata only, never the token or the URL', () => {
	const cases: Array<[unknown, string]> = [
		[null, 'data=null'],
		[undefined, 'data=undefined'],
		[42, 'data=number'],
		['', 'data=empty-string'],
		['fake-key is not a url', 'data=not-absolute-url'],
		['http://cdn.example/file.zip', 'protocol=http:'],
		['https://cdn.example/100%file.zip', 'malformed-percent-encoding=true'],
		['https://example.org/?token=fake-key', 'contains-token=true'],
		['https://cdn.example/fake-key/pack.zip', 'token-in-path=true'],
		['https://cdn.example/ok.zip', 'protocol=https:'],
	];

	for (const [payload, expected] of cases) {
		const description = describeInvalidLink(payload, 'fake-key');
		assert.include(description, expected);
		assert.notInclude(description, 'fake-key');
		if (typeof payload === 'string' && payload.length > 0) assert.notInclude(description, payload);
	}
});

test('warns about rejected download links without logging the token or the URL', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const error = await rejects(
			() => clientFor(async () => Response.json({ success: true, data: null })).zipLink(1),
			UserFacingError,
			'link de download inválido',
		);
		assert.notInclude(error.message, 'fake-key');
		assert.strictEqual(warn.mock.calls.length, 1);
		const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n');
		assert.include(logged, 'data=null');
		assert.notInclude(logged, 'fake-key');
	} finally {
		warn.mockRestore();
	}
});

test('honors logical errors even on HTTP 200 and never repeats uncertain writes', async () => {
	let count = 0;
	const api = clientFor(async () => {
		count++;
		return Response.json({ success: false, error: 'ACTIVE_LIMIT', detail: 'limit reached' });
	});
	const error = await rejects(() => api.create({ kind: 'magnet', magnet: 'magnet:?x' }), TorBoxError, 'limite de downloads ativos');
	assert.strictEqual(error.code, 'ACTIVE_LIMIT');
	assert.strictEqual(count, 1);
});

test('does not retry writes on HTTP 429 or network failure', async () => {
	let calls = 0;
	const limited = clientFor(async () => {
		calls++;
		return Response.json({ success: false, error: 'RATE_LIMIT_EXCEEDED' }, { status: 429 });
	});
	await rejects(() => limited.create({ kind: 'magnet', magnet: 'magnet:?x' }), TorBoxError, 'muitas requisições');
	assert.strictEqual(calls, 1);
});

test('retries rate-limited reads with capped backoff', async () => {
	const sleeps: number[] = [];
	let calls = 0;
	const flaky = clientFor(async () => {
		calls++;
		return calls <= 2 ? Response.json({ success: false, error: 'RATE_LIMIT_EXCEEDED' }, { status: 429 }) : Response.json({ success: true, data: { plan: 2 } });
	}, sleeps);

	assert.deepStrictEqual(await flaky.account(), { plan: 2, premium_expires_at: null });
	assert.deepStrictEqual(sleeps, [2000, 4000]);
});

test('sanitizes unknown error details and logs diagnostics without query strings', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const failing = clientFor(async () =>
			Response.json({ success: false, error: 'SOMETHING_NEW', detail: 'visit https://api.torbox.app/x?token=fake-key now' }, { status: 400 }),
		);
		const error = await rejects(() => failing.account(), TorBoxError);
		assert.notInclude(error.message, 'fake-key');
		assert.notInclude(error.message, 'https://');
		assert.strictEqual(error.diagnostic, 'GET /user/me -> HTTP 400, SOMETHING_NEW');
	} finally {
		warn.mockRestore();
	}
});

test('spaces requests to stay below 300 requests per minute', async () => {
	const sleeps: number[] = [];
	let clock = 0;
	const client = new TorBoxClient({
		token: 'fake-key',
		fetch: new FakeTorBox().fetch,
		minIntervalMs: 250,
		now: () => clock,
		sleep: (ms) => {
			sleeps.push(ms);
			clock += ms;
			return Promise.resolve();
		},
	});

	await client.account();
	await client.account();
	clock += 1000;
	await client.account();
	assert.deepStrictEqual(sleeps, [250]);
});

test('never leaks the API key through the envelope error field or diagnostics', async () => {
	for (const malicious of ['?token=fake-key', 'fake-key', 'BAD_TOKEN\nfake-key']) {
		const client = clientFor(() => Promise.resolve(Response.json({ success: false, error: malicious, detail: 'denied' }, { status: 400 })));
		const error = await rejects(() => client.account(), TorBoxError);
		assert.notInclude(error.message, 'fake-key');
		assert.notInclude(error.diagnostic, 'fake-key');
		assert.notInclude(error.diagnostic, '?token');
	}
});

test('never echoes malformed ids from API payloads into validation errors', async () => {
	const listClient = clientFor(() => Promise.resolve(Response.json({ success: true, data: [{ id: 'fake-key', name: 'x' }] })));
	const listError = await rejects(() => listClient.list(), UserFacingError);
	assert.notInclude(listError.message, 'fake-key');

	const createClient = clientFor(() => Promise.resolve(Response.json({ success: true, data: { torrent_id: 'fake-key' } })));
	const createError = await rejects(() => createClient.create({ kind: 'magnet', magnet: 'magnet:?x' }), UserFacingError);
	assert.notInclude(createError.message, 'fake-key');
});

test('treats only the documented success:true/data:null 404 from myitem as a missing torrent', async () => {
	const api = new FakeTorBox();
	api.nextGetEnvelope = { status: 404, body: { success: false, error: 'ENDPOINT_NOT_FOUND', detail: 'wrong path', data: null } };
	await rejects(() => clientFor(api.fetch).item(1), TorBoxError, 'HTTP 404');
});

test('validates nested details and file ids without echoing credentials and preserving file_id=0', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const badDetails = clientFor(() => Promise.resolve(Response.json({ success: true, data: { torrent_id: 1, details: { id: 'fake-key', name: 'x' } } })));
		const recovered = await badDetails.create({ kind: 'magnet', magnet: 'magnet:?x' });
		assert.deepStrictEqual(recovered, { torrent_id: 1 }, 'confirmed creation discards malformed optional details safely');

		const badHash = clientFor(() => Promise.resolve(Response.json({ success: true, data: { torrent_id: 42, hash: 42 } })));
		assert.deepStrictEqual(await badHash.create({ kind: 'magnet', magnet: 'magnet:?x' }), { torrent_id: 42 });

		const badFile = clientFor(() =>
			Promise.resolve(Response.json({ success: true, data: { id: 10, name: 'pack', files: [{ id: 'fake-key', name: 'foo' }] } })),
		);
		const fileError = await rejects(() => badFile.item(10), UserFacingError, 'ID de arquivo inválido');
		assert.notInclude(fileError.message, 'fake-key');

		const validFiles = clientFor(() => Promise.resolve(Response.json({ success: true, data: { id: 10, name: 'pack', files: [{ id: 0, name: 'foo' }] } })));
		assert.deepStrictEqual((await validFiles.item(10))?.files, [{ id: 0, name: 'foo', size: undefined }]);
	} finally {
		warn.mockRestore();
	}
});

test('reports HTTP 302 redirects before attempting to parse the body', async () => {
	for (const body of ['', '<html>redirect</html>', '{}']) {
		const client = clientFor(() => Promise.resolve(new Response(body, { status: 302, headers: { Location: 'https://example.org' } })));
		const error = await rejects(() => client.account(), TorBoxError, 'redirecionamento inesperado');
		assert.strictEqual(error.status, 302);
	}
});

test('rejects malformed account fields and non-string torrent names at the HTTP boundary', async () => {
	const badAccount = clientFor(() => Promise.resolve(Response.json({ success: true, data: { plan: {} } })));
	await rejects(() => badAccount.account(), UserFacingError, 'resposta de conta inválida');

	const badName = clientFor(() => Promise.resolve(Response.json({ success: true, data: [{ id: 1, name: 42 }] })));
	await rejects(() => badName.list(), UserFacingError, 'campo de texto inválido');
});
