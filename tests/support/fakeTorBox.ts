import type { TorBoxFile, TorBoxQueuedTorrent, TorBoxTorrent } from '@/torbox/TorBoxClient.ts';

export interface RecordedTorBoxRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	headers: Headers;
	body: string;
	form?: FormData;
}

const ok = (data: unknown, init: ResponseInit = {}) => Response.json({ success: true, error: null, detail: 'ok', data }, init);
const failure = (status: number, error: string, detail = error) => Response.json({ success: false, error, detail, data: null }, { status });

/** In-memory stand-in for the TorBox REST API v1, reproducing its envelope, namespaces and status codes. */
export class FakeTorBox {
	readonly requests: RecordedTorBoxRequest[] = [];
	readonly torrents = new Map<number, TorBoxTorrent>();
	readonly queued = new Map<number, TorBoxQueuedTorrent>();
	plan: number | string = 2;
	premiumExpiresAt: string | null = '2027-06-01T00:00:00.000Z';
	/** Files attached to newly created torrents. */
	filesOfNextTorrents: TorBoxFile[] = [];
	/** Makes newly created torrents immediately cached and ready. */
	cachedOnCreate = false;
	/** When set, newly created torrents go to the queued namespace instead of the active list. */
	queueOnCreate = false;
	/** Error code returned by the next mutating request, once. */
	failNextWrite?: { status: number; code: string };
	/** When set, every GET request fails with this error. */
	failReads?: { status: number; code: string };
	/** When set, the next GET request fails once with this error. */
	failNextRead?: { status: number; code: string };
	/** Raw envelope override for the next GET response (used to test malformed/non-standard 404s). */
	nextGetEnvelope?: { status: number; body: unknown };
	/** When set, `GET /torrents/mylist` without `bypass_cache=true` serves this stale snapshot. */
	staleListSnapshot?: TorBoxTorrent[];
	/** Torrent ids whose deletion is refused. */
	readonly refusesDeletion = new Set<number>();
	private sequence = 0;
	private queuedSequence = 0;

	readonly fetch: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		const path = url.pathname.replace('/v1/api', '');
		const isMultipart = request.headers.get('Content-Type')?.includes('multipart/form-data') ?? false;
		const form = isMultipart ? await request.formData() : undefined;
		const body = request.method === 'GET' || isMultipart ? '' : await request.text();
		this.requests.push({ method: request.method, path, query: url.searchParams, headers: request.headers, body, form });
		if (request.method === 'GET' && this.nextGetEnvelope) {
			const envelope = this.nextGetEnvelope;
			this.nextGetEnvelope = undefined;
			return Response.json(envelope.body, { status: envelope.status });
		}
		if (request.method === 'GET' && this.failNextRead) {
			const next = this.failNextRead;
			this.failNextRead = undefined;
			return failure(next.status, next.code);
		}
		if (request.method === 'GET' && this.failReads) return failure(this.failReads.status, this.failReads.code);
		return this.route(request.method, path, url.searchParams, body);
	};

	seedTorrent(overrides: Partial<TorBoxTorrent> & { id: number; name: string }): TorBoxTorrent {
		const torrent: TorBoxTorrent = {
			hash: 'abc123',
			size: 4096,
			progress: 1,
			download_state: 'cached',
			download_finished: true,
			download_present: true,
			created_at: '2026-01-01T00:00:00.000Z',
			files: [],
			...overrides,
		};
		this.torrents.set(torrent.id, torrent);
		return torrent;
	}

	seedQueued(overrides: Partial<TorBoxQueuedTorrent> & { id: number; name: string }): TorBoxQueuedTorrent {
		const entry: TorBoxQueuedTorrent = {
			hash: 'def456',
			size: 2048,
			progress: 0,
			download_state: 'queuedDL',
			created_at: '2026-01-02T00:00:00.000Z',
			...overrides,
		};
		this.queued.set(entry.id, entry);
		return entry;
	}

	requestsTo(method: string, path: string): RecordedTorBoxRequest[] {
		return this.requests.filter((request) => request.method === method && request.path === path);
	}

	private route(method: string, path: string, query: URLSearchParams, rawBody: string): Response {
		const writeFailure = method === 'POST' && this.failNextWrite;
		if (writeFailure) {
			this.failNextWrite = undefined;
			return failure(writeFailure.status, writeFailure.code);
		}

		switch (`${method} ${path}`) {
			case 'GET /user/me':
				return ok({ id: 7, email: 'user@example.com', plan: this.plan, premium_expires_at: this.premiumExpiresAt });
			case 'GET /torrents/mylist': {
				if (query.get('bypass_cache') !== 'true' && this.staleListSnapshot) return ok(this.paginate(this.staleListSnapshot, query));
				let items = [...this.torrents.values()];
				if (query.get('active') === 'true') items = items.filter((torrent) => !torrent.download_finished);
				return ok(this.paginate(items, query));
			}
			case 'GET /queued/getqueued':
				return ok(this.paginate([...this.queued.values()], query));
			case 'GET /torrents/myitem': {
				const item = this.torrents.get(Number(query.get('id')));
				if (!item) return Response.json({ success: true, error: null, detail: 'not found', data: null }, { status: 404 });
				return ok(query.get('files') === 'false' ? { ...item, files: undefined } : item);
			}
			case 'POST /torrents/createtorrent':
				return this.create();
			case 'POST /torrents/controltorrent': {
				const body = JSON.parse(rawBody) as { operation?: string; torrent_id?: number; all?: boolean };
				if (body.all || body.operation !== 'delete' || !body.torrent_id) return failure(400, 'INVALID_OPTION');
				if (this.refusesDeletion.has(body.torrent_id)) return failure(403, 'AUTH_ERROR');
				return this.torrents.delete(body.torrent_id) ? ok(null) : failure(404, 'ITEM_NOT_FOUND');
			}
			case 'POST /queued/controlqueued': {
				const body = JSON.parse(rawBody) as { operation?: string; queued_id?: number; all?: boolean };
				if (body.all || body.operation !== 'delete' || !body.queued_id) return failure(400, 'INVALID_OPTION');
				return this.queued.delete(body.queued_id) ? ok(null) : failure(404, 'ITEM_NOT_FOUND');
			}
			case 'GET /torrents/requestdl': {
				const token = query.get('token');
				if (token !== 'fake-key' && token !== 'tb-key') return failure(401, 'BAD_TOKEN');
				const item = this.torrents.get(Number(query.get('torrent_id')));
				if (!item) return failure(404, 'ITEM_NOT_FOUND');
				if (query.get('zip_link') === 'true') {
					if (!item.files?.length) return failure(404, 'ITEM_NOT_FOUND');
					// The real CDN requires the API key in the zip URL's query, unlike single-file links.
					return ok(`https://cdn.torbox.example/${item.id}/pack.zip?token=${token}&expires=123`);
				}
				const fileId = Number(query.get('file_id'));
				if (!item.files?.some((file) => file.id === fileId)) return failure(404, 'ITEM_NOT_FOUND');
				return ok(`https://cdn.torbox.example/${item.id}/${fileId}?expires=123`);
			}
			default:
				return failure(404, 'ENDPOINT_NOT_FOUND');
		}
	}

	private paginate<T>(items: T[], query: URLSearchParams): T[] {
		const offset = Number(query.get('offset') ?? 0);
		const limit = Number(query.get('limit') ?? 1000);
		return items.slice(offset, offset + limit);
	}

	private create(): Response {
		if (this.queueOnCreate) {
			const id = ++this.queuedSequence;
			this.seedQueued({ id, name: `queued-${id}` });
			return ok({ queued_id: id, hash: 'def456' });
		}
		const id = ++this.sequence;
		const ready = this.cachedOnCreate;
		this.seedTorrent({
			id,
			name: `torrent-${id}`,
			download_state: ready ? 'cached' : 'downloading',
			download_finished: ready,
			download_present: ready,
			progress: ready ? 1 : 0,
			files: structuredClone(this.filesOfNextTorrents),
		});
		return ok({ torrent_id: id, hash: 'abc123', details: this.torrents.get(id) });
	}
}
