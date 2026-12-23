import type { TorrentSource } from '@/services/TorrentIngestionService.ts';
import { TorBoxError } from '@/torbox/TorBoxError.ts';
import { sleep as realSleep, type Sleep } from '@/util/sleep.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';

const BASE_URL = 'https://api.torbox.app/v1/api';

/** Longest wait before retrying a rate-limited read; queue consumers have a wall-clock limit. */
const MAX_RETRY_DELAY_MS = 30_000;

/** Entries per page when walking `mylist` or `getqueued`. */
const FULL_LISTING_PAGE_SIZE = 1000;

export interface TorBoxFile {
	id: number;
	name: string;
	size?: number;
	md5?: string | null;
	opensubtitles_hash?: string | null;
}

/** Shape of a torrent in `GET /torrents/mylist` and `GET /torrents/myitem`. */
export interface TorBoxTorrent {
	id: number;
	hash?: string;
	name?: string | null;
	magnet?: string | null;
	size?: number;
	/** Fraction from 0 to 1. */
	progress?: number;
	download_state?: string;
	download_finished?: boolean;
	download_present?: boolean;
	download_speed?: number;
	upload_speed?: number;
	seeds?: number;
	peers?: number;
	eta?: number;
	created_at?: string;
	updated_at?: string;
	allow_zipped?: boolean;
	files?: TorBoxFile[] | null;
}

/** Shape of an entry in `GET /queued/getqueued`; `id` lives in a separate namespace from active torrents. */
export interface TorBoxQueuedTorrent {
	id: number;
	torrent_id?: number | null;
	hash?: string;
	name?: string | null;
	size?: number;
	progress?: number;
	download_state?: string;
	created_at?: string;
}

export interface TorBoxAccount {
	plan?: number | string;
	premium_expires_at?: string | null;
}

/** Response data of `POST /torrents/createtorrent`. */
export interface TorBoxCreation {
	torrent_id?: number;
	queued_id?: number;
	hash?: string;
	auth_id?: string;
	details?: TorBoxTorrent | null;
}

export interface TorBoxClientOptions {
	/** API key, sent as `Authorization: Bearer` (and as `token` only on `requestdl`). */
	token: string;
	fetch?: typeof fetch;
	sleep?: Sleep;
	now?: () => number;
	/** Minimum spacing between requests (default 250 ms = 240/min, below the 300/min ceiling). */
	minIntervalMs?: number;
	/** Retries for rate-limited reads; writes are never retried automatically. */
	maxRetries?: number;
	baseUrl?: string;
}

interface Envelope<T> {
	success?: boolean;
	error?: string | null;
	detail?: unknown;
	data?: T;
}

interface ListOptions {
	queued?: boolean;
	active?: boolean;
	bypassCache?: boolean;
}

/**
 * Validates a TorBox torrent or file id before sending it to the API or trusting an API response.
 * Never interpolates the offending value: upstream payloads could echo credentials or internal data.
 */
export function torboxId(value: unknown, label = 'torrent'): number {
	const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
	if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
		throw new UserFacingError(`TorBox: ID de ${label} inválido.`);
	}
	return id;
}

/** Validates a file id, where `0` is valid (single-file torrents use `file_id=0`). */
export function torboxFileId(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		throw new UserFacingError('TorBox: ID de arquivo inválido.');
	}
	return value;
}

function optionalString(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string') throw new UserFacingError('TorBox: campo de texto inválido na resposta da API.');
	return value;
}

function optionalNumber(value: unknown): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'number' || !Number.isFinite(value)) throw new UserFacingError('TorBox: campo numérico inválido na resposta da API.');
	return value;
}

function optionalBoolean(value: unknown): boolean | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'boolean') throw new UserFacingError('TorBox: campo booleano inválido na resposta da API.');
	return value;
}

function parseFile(value: unknown): TorBoxFile {
	if (!value || typeof value !== 'object') throw new UserFacingError('TorBox: arquivo inválido na resposta da API.');
	const raw = value as Record<string, unknown>;
	if (typeof raw.name !== 'string') throw new UserFacingError('TorBox: nome de arquivo inválido na resposta da API.');
	return { id: torboxFileId(raw.id), name: raw.name, size: optionalNumber(raw.size) };
}

/** Validate every field consumed downstream before it can reach views, search or callback data. */
function parseTorrent(value: unknown): TorBoxTorrent {
	if (!value || typeof value !== 'object') throw new UserFacingError('TorBox: torrent inválido na resposta da API.');
	const raw = value as Record<string, unknown>;
	let files: TorBoxFile[] | null | undefined;
	if (raw.files === null || raw.files === undefined) files = raw.files;
	else if (Array.isArray(raw.files)) files = raw.files.map(parseFile);
	else throw new UserFacingError('TorBox: lista de arquivos inválida na resposta da API.');

	return {
		id: torboxId(raw.id),
		hash: optionalString(raw.hash),
		name: optionalString(raw.name),
		magnet: optionalString(raw.magnet),
		size: optionalNumber(raw.size),
		progress: optionalNumber(raw.progress),
		download_state: optionalString(raw.download_state),
		download_finished: optionalBoolean(raw.download_finished),
		download_present: optionalBoolean(raw.download_present),
		download_speed: optionalNumber(raw.download_speed),
		upload_speed: optionalNumber(raw.upload_speed),
		seeds: optionalNumber(raw.seeds),
		peers: optionalNumber(raw.peers),
		eta: optionalNumber(raw.eta),
		created_at: optionalString(raw.created_at),
		updated_at: optionalString(raw.updated_at),
		allow_zipped: optionalBoolean(raw.allow_zipped),
		files,
	};
}

function parseQueuedTorrent(value: unknown): TorBoxQueuedTorrent {
	if (!value || typeof value !== 'object') throw new UserFacingError('TorBox: item da fila inválido na resposta da API.');
	const raw = value as Record<string, unknown>;
	return {
		id: torboxId(raw.id, 'item da fila'),
		torrent_id: raw.torrent_id == null ? raw.torrent_id : torboxId(raw.torrent_id),
		hash: optionalString(raw.hash),
		name: optionalString(raw.name),
		size: optionalNumber(raw.size),
		progress: optionalNumber(raw.progress),
		download_state: optionalString(raw.download_state),
		created_at: optionalString(raw.created_at),
	};
}

function isSafeDownloadLink(payload: unknown, token: string): payload is string {
	try {
		return typeof payload === 'string' && new URL(payload).protocol === 'https:' && !decodeURIComponent(payload).includes(token);
	} catch {
		return false;
	}
}

/**
 * Remove query parameters whose value embeds the API key (TorBox zip links include it).
 * Returns the sanitized HTTPS URL, or undefined when the key cannot be stripped safely.
 */
function sanitizeDownloadLink(payload: unknown, token: string): string | undefined {
	if (typeof payload !== 'string') return undefined;
	let parsed: URL;
	try {
		parsed = new URL(payload);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== 'https:') return undefined;
	for (const key of [...parsed.searchParams.keys()]) {
		if (parsed.searchParams.getAll(key).some((value) => value.includes(token))) parsed.searchParams.delete(key);
	}
	const sanitized = parsed.toString();
	return isSafeDownloadLink(sanitized, token) ? sanitized : undefined;
}

/**
 * Summarize why a `requestdl` payload was rejected using only structural metadata.
 * Never includes the payload itself or the API key, which upstream data could embed.
 */
export function describeInvalidLink(payload: unknown, token: string): string {
	if (typeof payload !== 'string') return `data=${payload === null ? 'null' : typeof payload}`;
	if (payload.length === 0) return 'data=empty-string';
	let parsed: URL;
	try {
		parsed = new URL(payload);
	} catch {
		return `data=not-absolute-url length=${payload.length}`;
	}
	const details = [`protocol=${parsed.protocol}`, `host=${parsed.hostname}`];
	try {
		if (decodeURIComponent(payload).includes(token)) {
			let tokenInPath = parsed.pathname.includes(token);
			try {
				tokenInPath = decodeURIComponent(parsed.pathname).includes(token);
			} catch {
				// Keep the raw-pathname check when the path has malformed percent encoding.
			}
			details.push(`contains-token=true token-in-path=${tokenInPath}`);
		}
	} catch {
		details.push('malformed-percent-encoding=true');
	}
	return details.join(' ');
}

/**
 * Thin, typed client for the TorBox REST API v1.
 * Handles authentication, envelope decoding, pagination, throttling, read retries and safe errors.
 */
export class TorBoxClient {
	private readonly token: string;
	private readonly fetch: typeof fetch;
	private readonly sleep: Sleep;
	private readonly now: () => number;
	private readonly minIntervalMs: number;
	private readonly maxRetries: number;
	private readonly baseUrl: string;
	private nextRequestAt = 0;

	constructor(options: TorBoxClientOptions) {
		this.token = options.token;
		this.fetch = options.fetch ?? ((input, init) => fetch(input, init));
		this.sleep = options.sleep ?? realSleep;
		this.now = options.now ?? Date.now;
		this.minIntervalMs = options.minIntervalMs ?? 250;
		this.maxRetries = options.maxRetries ?? 3;
		this.baseUrl = options.baseUrl ?? BASE_URL;
	}

	/**
	 * Create one package (`allow_zip=false`), respecting the account's seed preference.
	 * `allow_zip=false` only prevents premature storage zipping of 100+ file packs; on-demand `zip_link` downloads stay available.
	 * @throws TorBoxError on rejection; uncertain network failures are never retried
	 */
	async create(source: TorrentSource): Promise<TorBoxCreation> {
		const form = new FormData();
		if (source.kind === 'magnet') form.set('magnet', source.magnet);
		else form.set('file', new Blob([source.bytes], { type: 'application/x-bittorrent' }), 'upload.torrent');
		form.set('allow_zip', 'false');
		form.set('details', 'true');
		const raw = (await this.request<Record<string, unknown> | null>('POST', '/torrents/createtorrent', { body: form })) ?? {};
		if (typeof raw !== 'object') throw new UserFacingError('TorBox: resposta de criação inválida.');

		const creation: TorBoxCreation = {};
		if (raw.torrent_id !== undefined && raw.torrent_id !== null) creation.torrent_id = torboxId(raw.torrent_id);
		if (raw.queued_id !== undefined && raw.queued_id !== null) creation.queued_id = torboxId(raw.queued_id, 'item da fila');
		const hasConfirmedId = creation.torrent_id !== undefined || creation.queued_id !== undefined;
		if (!hasConfirmedId) {
			if (raw.hash !== undefined) creation.hash = optionalString(raw.hash);
			if (raw.details !== undefined && raw.details !== null) creation.details = parseTorrent(raw.details);
			return creation;
		}

		// The write is already confirmed by torrent_id/queued_id: optional `hash`/`details` metadata must never
		// turn a successful creation into an apparent failure.
		if (raw.hash !== undefined && raw.hash !== null) {
			if (typeof raw.hash === 'string') creation.hash = raw.hash;
			else console.warn('[TORBOX] Ignoring malformed optional hash in createtorrent response');
		}
		if (raw.details !== undefined && raw.details !== null) {
			try {
				const details = parseTorrent(raw.details);
				if (creation.torrent_id === undefined || details.id === creation.torrent_id) creation.details = details;
				else console.warn('[TORBOX] Ignoring createtorrent details whose id differs from the created torrent_id');
			} catch {
				console.warn('[TORBOX] Ignoring malformed optional details in createtorrent response');
			}
		}
		return creation;
	}

	/** Fetch the account's plan and premium expiry, validating the envelope's `data` fields. */
	async account(): Promise<TorBoxAccount> {
		const raw = await this.request<Record<string, unknown> | null>('GET', '/user/me');
		if (!raw || typeof raw !== 'object') throw new UserFacingError('TorBox: resposta de conta inválida.');
		if (raw.plan !== undefined && raw.plan !== null && typeof raw.plan !== 'number' && typeof raw.plan !== 'string') {
			throw new UserFacingError('TorBox: resposta de conta inválida.');
		}
		return {
			plan: typeof raw.plan === 'number' || typeof raw.plan === 'string' ? raw.plan : undefined,
			premium_expires_at: optionalString(raw.premium_expires_at) ?? null,
		};
	}

	/** Read every active-library or queued torrent, walking `offset`/`limit` pages without file lists. */
	async list(options: ListOptions & { queued: true }): Promise<TorBoxQueuedTorrent[]>;
	async list(options?: ListOptions & { queued?: false }): Promise<TorBoxTorrent[]>;
	async list(options: ListOptions = {}): Promise<(TorBoxTorrent | TorBoxQueuedTorrent)[]> {
		const items: (TorBoxTorrent | TorBoxQueuedTorrent)[] = [];
		for (let offset = 0; ; offset += FULL_LISTING_PAGE_SIZE) {
			const query: Record<string, string | number> = { offset, limit: FULL_LISTING_PAGE_SIZE };
			if (options.queued) query.type = 'torrent';
			else query.files = 'false';
			if (options.active) query.active = 'true';
			if (options.bypassCache) query.bypass_cache = 'true';

			const page = await this.request<unknown>('GET', options.queued ? '/queued/getqueued' : '/torrents/mylist', { query });
			if (!Array.isArray(page)) throw new UserFacingError('TorBox: resposta de lista inválida.');
			for (const item of page) items.push(options.queued ? parseQueuedTorrent(item) : parseTorrent(item));
			if (page.length < FULL_LISTING_PAGE_SIZE) return items;
		}
	}

	/**
	 * Read one active torrent with its files, or `undefined` when it does not exist
	 * (TorBox answers a missing item with HTTP 404 and `success: true, data: null`).
	 */
	async item(id: number | string, options: { bypassCache?: boolean } = {}): Promise<TorBoxTorrent | undefined> {
		const expected = torboxId(id);
		const query: Record<string, string | number> = { id: expected };
		if (options.bypassCache) query.bypass_cache = 'true';
		const raw = await this.request<unknown>('GET', '/torrents/myitem', { query, allowNotFound: true });
		if (raw == null) return undefined;
		const item = parseTorrent(raw);
		if (item.id !== expected) throw new UserFacingError('TorBox: resposta de torrent não corresponde ao ID solicitado.');
		return item;
	}

	/** Delete one active torrent (`controltorrent`) or cancel one queued entry (`controlqueued`). Never uses `all`. */
	async remove(id: number | string, queued = false): Promise<void> {
		const target = torboxId(id);
		const body = JSON.stringify(queued ? { operation: 'delete', queued_id: target } : { operation: 'delete', torrent_id: target });
		await this.request('POST', queued ? '/queued/controlqueued' : '/torrents/controltorrent', { body });
	}

	/**
	 * Return only the temporary HTTPS CDN URL for a single file (`file_id=0` is valid).
	 * The API key travels in the query string of this endpoint; it is never exposed in errors or the returned link.
	 */
	async link(torrent: number | string, file: number): Promise<string> {
		if (!Number.isSafeInteger(file) || file < 0) throw new UserFacingError('TorBox: ID de arquivo inválido.');
		return this.requestLink({ torrent_id: torboxId(torrent), file_id: file });
	}

	/**
	 * Return the temporary HTTPS CDN URL of the whole torrent packaged on demand as a single ZIP (`zip_link=true`).
	 * Omits `file_id` so TorBox never resolves a single file instead of the archive.
	 */
	async zipLink(torrent: number | string): Promise<string> {
		return this.requestLink({ torrent_id: torboxId(torrent), zip_link: 'true' });
	}

	private async requestLink(query: Record<string, string | number>): Promise<string> {
		const url = await this.request<string>('GET', '/torrents/requestdl', {
			query: { ...query, token: this.token },
		});
		if (isSafeDownloadLink(url, this.token)) return url;
		const sanitized = sanitizeDownloadLink(url, this.token);
		if (sanitized) {
			console.warn('[TORBOX] requestdl link embedded the API key in its query; stripped it before delivering the link');
			return sanitized;
		}
		console.warn(`[TORBOX] Rejected requestdl payload: ${describeInvalidLink(url, this.token)}`);
		throw new UserFacingError('TorBox: link de download inválido.');
	}

	private async request<T>(
		method: 'GET' | 'POST',
		path: string,
		options: { query?: Record<string, string | number>; body?: FormData | string; allowNotFound?: boolean } = {},
	): Promise<T> {
		const url = new URL(this.baseUrl + path);
		for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, String(value));

		const headers = new Headers();
		if (!options.query?.token) headers.set('Authorization', `Bearer ${this.token}`);
		if (typeof options.body === 'string') headers.set('Content-Type', 'application/json');
		const request = `${method} ${path}`;
		const isRead = method === 'GET';

		for (let attempt = 0; ; attempt++) {
			await this.throttle();
			let response: Response;
			let payload: Envelope<T> | undefined;
			try {
				response = await this.fetch(url, {
					method,
					headers,
					body: options.body,
					redirect: 'manual',
					signal: AbortSignal.timeout(30_000),
				});
			} catch {
				// Network causes are dropped: they may quote the authenticated requestdl URL.
				throw new TorBoxError('TorBox: sem resposta válida do servidor. Confira a biblioteca antes de repetir a operação.', 0, undefined, request);
			}
			// workerd only supports 'follow' and 'manual'; refuse redirects before parsing the body.
			if (response.status >= 300 && response.status < 400) {
				throw new TorBoxError('TorBox: redirecionamento inesperado recusado.', response.status, undefined, request);
			}
			try {
				payload = (await response.json()) as Envelope<T>;
			} catch {
				throw new TorBoxError('TorBox: sem resposta válida do servidor. Confira a biblioteca antes de repetir a operação.', 0, undefined, request);
			}

			if (response.status === 404 && options.allowNotFound && payload?.success === true && payload?.data == null) return undefined as T;
			if (response.ok && payload?.success === true) return payload.data as T;

			const error = TorBoxError.fromResponse(response.status, payload?.error, payload?.detail, this.token, request);
			if (!isRead || !error.isRateLimited || attempt >= this.maxRetries) throw error;

			const delay = this.backoffDelay(response, attempt);
			console.warn(`[TORBOX] ${request} rate-limited (HTTP ${response.status}), retry ${attempt + 1}/${this.maxRetries} in ${delay}ms`);
			await this.sleep(delay);
		}
	}

	/** Reserve the next request slot so bursts stay below TorBox's 300 requests/minute ceiling. */
	private async throttle(): Promise<void> {
		const now = this.now();
		const slot = Math.max(now, this.nextRequestAt);
		this.nextRequestAt = slot + this.minIntervalMs;
		if (slot > now) await this.sleep(slot - now);
	}

	private backoffDelay(response: Response, attempt: number): number {
		const retryAfterSeconds = Number(response.headers.get('Retry-After'));
		const delay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : 2000 * 2 ** attempt;
		return Math.min(delay, MAX_RETRY_DELAY_MS);
	}
}
