import { type LibrarySearchAssistant, MAX_CANDIDATES } from '@/ai/LibrarySearchAssistant.ts';
import { SWITCH_ROM_EXTENSIONS } from '@/config/constants.ts';
import type { ProviderFailure, ProviderId, ProviderRef, UnifiedTorrent } from '@/providers/model.ts';
import { toUnifiedTorrent } from '@/realdebrid/model.ts';
import type { RealDebridClient } from '@/realdebrid/RealDebridClient.ts';
import type { Download, UnrestrictedLink } from '@/realdebrid/types.ts';
import { queuedToUnifiedTorrent, toUnifiedTorrent as torboxToUnified } from '@/torbox/model.ts';
import type { TorBoxClient, TorBoxDownloadLink, TorBoxQueuedTorrent, TorBoxTorrent } from '@/torbox/TorBoxClient.ts';

export type TorBoxEntry = { readonly kind: 'active'; readonly torrent: TorBoxTorrent } | { readonly kind: 'queued'; readonly entry: TorBoxQueuedTorrent };

import { fileExtension } from '@/util/files.ts';
import { fingerprint } from '@/util/fingerprint.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';

export interface SearchResult {
	readonly torrents: UnifiedTorrent[];
	readonly downloads: Download[];
	/** True when nothing matched literally and the entries were suggested by the AI assistant instead. */
	readonly suggested: boolean;
	/** Providers whose library could not be read; partial results are still returned. */
	readonly failures: ProviderFailure[];
}

export interface TorrentListing {
	readonly items: UnifiedTorrent[];
	readonly total: number;
	readonly failures: ProviderFailure[];
}

export interface BulkDeleteResult {
	/** True when the time budget ran out before every torrent was handled. */
	interrupted: boolean;
	readonly deleted: UnifiedTorrent[];
	readonly failed: { readonly torrent: UnifiedTorrent; readonly error: unknown }[];
}

export interface BulkPreviewItem {
	readonly provider: ProviderId;
	readonly id: string;
	readonly name: string;
}

/** Snapshot of a bulk deletion target set, with a short fingerprint to detect library changes before confirming. */
export interface BulkPreview {
	readonly items: BulkPreviewItem[];
	readonly failures: ProviderFailure[];
	readonly signature: string;
}

export interface LibraryServiceClients {
	readonly realDebrid?: RealDebridClient;
	readonly torbox?: TorBoxClient;
}

/**
 * Lowercase the text, strip diacritics and treat `.`, `_` and `-` as spaces,
 * so "Zelda.Tears_of-the Kingdom" matches "zelda tears of the kingdom".
 */
export function normalizeForSearch(text: string): string {
	return text
		.normalize('NFD')
		.replace(/\p{Diacritic}/gu, '')
		.toLowerCase()
		.replace(/[._-]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Shortest normalized term accepted for a bulk deletion; anything shorter matches far more than intended. */
const MIN_BULK_DELETE_TERM_LENGTH = 3;

/** An empty normalized query (e.g. "." or "-") matches nothing: `includes('')` would otherwise match everything. */
function filterByName<T>(items: readonly T[], query: string, nameOf: (item: T) => string): T[] {
	const normalizedQuery = normalizeForSearch(query);
	if (!normalizedQuery) return [];
	return items.filter((item) => normalizeForSearch(nameOf(item)).includes(normalizedQuery));
}

/** Greetings, single words typed wrong and pasted links are not descriptions; asking the model about them only costs money. */
function isWorthAskingAssistant(query: string): boolean {
	return normalizeForSearch(query).length >= 4 && !/^\w+:\/\//.test(query.trim());
}

export interface LibraryServiceOptions {
	/** Optional AI fallback for searches without a literal match. */
	assistant?: LibrarySearchAssistant;
	now?: () => number;
	/**
	 * How long a bulk operation may run before it stops and reports what it did. A queue consumer is cut off
	 * after 15 minutes of wall time, and the update is not redelivered, so the summary must be sent before that.
	 */
	bulkTimeBudgetMs?: number;
}

/**
 * Queries and bulk maintenance over the configured providers (Real-Debrid and/or TorBox).
 * Multi-provider reads settle independently: one provider failing never hides the other's entries.
 */
export class LibraryService {
	readonly providers: readonly ProviderId[];
	private readonly realDebrid?: RealDebridClient;
	private readonly torbox?: TorBoxClient;
	private readonly assistant?: LibrarySearchAssistant;
	private readonly now: () => number;
	private readonly bulkTimeBudgetMs: number;

	constructor(clients: RealDebridClient | LibraryServiceClients, options: LibraryServiceOptions = {}) {
		const resolved: LibraryServiceClients = 'listAllTorrents' in clients ? { realDebrid: clients } : clients;
		this.realDebrid = resolved.realDebrid;
		this.torbox = resolved.torbox;
		this.providers = [...(this.realDebrid ? (['rd'] as const) : []), ...(this.torbox ? (['tb'] as const) : [])];
		this.assistant = options.assistant;
		this.now = options.now ?? Date.now;
		this.bulkTimeBudgetMs = options.bulkTimeBudgetMs ?? 12 * 60 * 1000;
	}

	/**
	 * Find torrents and downloads whose name contains the query across every provider.
	 * AI suggestions run only when the literal search is empty and every provider read succeeded.
	 */
	async search(query: string): Promise<SearchResult> {
		const [rdTorrents, tbTorrents, downloadsRead] = await Promise.all([
			this.safeTorrents('rd', { includeQueued: true }),
			this.safeTorrents('tb', { includeQueued: true }),
			this.safeDownloads(),
		]);
		const combinedTorrents = sortNewestFirst([...rdTorrents.items, ...tbTorrents.items]);
		const combinedFailures = [...rdTorrents.failures, ...tbTorrents.failures, ...(downloadsRead.failure ? [downloadsRead.failure] : [])];

		const literal = {
			torrents: filterByName(combinedTorrents, query, (torrent) => torrent.name),
			downloads: filterByName(downloadsRead.items, query, (download) => download.filename),
			suggested: false,
			failures: combinedFailures,
		};
		if (literal.torrents.length > 0 || literal.downloads.length > 0 || combinedFailures.length > 0) return literal;
		if (!this.assistant || !isWorthAskingAssistant(query)) return literal;

		try {
			return await this.suggest(this.assistant, query, combinedTorrents, downloadsRead.items);
		} catch (error) {
			console.error('[LIBRARY] AI search suggestion failed:', error);
			return literal;
		}
	}

	/** Ask the assistant to pick among the newest entries, torrents first. */
	private async suggest(assistant: LibrarySearchAssistant, query: string, torrents: UnifiedTorrent[], downloads: Download[]): Promise<SearchResult> {
		const consideredTorrents = torrents.slice(0, MAX_CANDIDATES);
		const consideredDownloads = downloads.slice(0, MAX_CANDIDATES - consideredTorrents.length);
		const names = [...consideredTorrents, ...consideredDownloads].map((entry) => ('name' in entry ? entry.name : entry.filename));

		const positions = await assistant.suggest(query, names);
		return {
			torrents: positions.filter((position) => position < consideredTorrents.length).map((position) => consideredTorrents[position]),
			downloads: positions
				.filter((position) => position >= consideredTorrents.length)
				.map((position) => consideredDownloads[position - consideredTorrents.length]),
			suggested: positions.length > 0,
			failures: [],
		};
	}

	/**
	 * One page of torrents across the configured providers.
	 * A Real-Debrid-only install keeps remote API pagination; combined/TorBox listings are sliced after merging.
	 */
	async listTorrents(page: number, pageSize: number, options: { bypassCache?: boolean } = {}): Promise<TorrentListing> {
		if (this.realDebrid && !this.torbox) {
			const remote = await this.realDebrid.listTorrents(page, pageSize);
			return { items: remote.items.map(toUnifiedTorrent), total: remote.total, failures: [] };
		}
		const all = await this.listAllTorrents({ ...options, includeQueued: true });
		return { items: all.items.slice((page - 1) * pageSize, page * pageSize), total: all.items.length, failures: all.failures };
	}

	/** Every torrent (and TorBox queue entry) across the configured providers, newest first. */
	async listAllTorrents(options: { includeQueued?: boolean; bypassCache?: boolean } = {}): Promise<TorrentListing> {
		const [rd, tb] = await Promise.all([this.safeTorrents('rd', options), this.safeTorrents('tb', options)]);
		return {
			items: sortNewestFirst([...rd.items, ...tb.items]),
			total: rd.items.length + tb.items.length,
			failures: [...rd.failures, ...tb.failures],
		};
	}

	/** Torrents whose name contains the query (literal match only), including TorBox's queue. */
	async findTorrents(query: string, options: { bypassCache?: boolean } = {}): Promise<TorrentListing> {
		const all = await this.listAllTorrents({ includeQueued: true, bypassCache: options.bypassCache });
		const items = filterByName(all.items, query, (torrent) => torrent.name);
		return { items, total: items.length, failures: all.failures };
	}

	/** Real-Debrid downloads whose name contains the query (literal match only). */
	async findDownloads(query: string): Promise<Download[]> {
		const { items, failure } = await this.safeDownloads();
		if (failure) throw failure.error;
		return filterByName(items, query, (download) => download.filename);
	}

	/** Torrents that have not finished downloading (plus TorBox's waiting queue), whatever the reason. */
	async listIncompleteTorrents(options: { bypassCache?: boolean } = {}): Promise<TorrentListing> {
		const all = await this.listAllTorrents({ includeQueued: true, bypassCache: options.bypassCache });
		const items = all.items.filter((torrent) => !torrent.ready);
		return { items, total: items.length, failures: all.failures };
	}

	/** Turn every hoster link of a Real-Debrid torrent into a direct download link. */
	async getDownloadLinks(torrentId: string): Promise<UnrestrictedLink[]> {
		const realDebrid = this.realDebrid;
		if (!realDebrid) throw new UserFacingError('O Real-Debrid não está configurado neste bot.');
		const { links } = await realDebrid.getTorrentInfo(torrentId);
		if (!links?.length) {
			throw new UserFacingError('Nenhum link disponível para este torrent. Ele já terminou de baixar?');
		}
		return Promise.all(links.map((link) => realDebrid.unrestrictLink(link)));
	}

	/** Read one TorBox torrent with its file list (optionally bypassing TorBox's 10-minute cache). */
	async getTorBoxTorrent(torrentId: string, options: { bypassCache?: boolean } = {}): Promise<TorBoxTorrent> {
		if (!this.torbox) throw new UserFacingError('O TorBox não está configurado neste bot.');
		const torrent = await this.torbox.item(torrentId, options);
		if (!torrent) throw new UserFacingError('Torrent não encontrado no TorBox. Ele pode ter sido removido.');
		return torrent;
	}

	/**
	 * Find a TorBox entry in the namespace indicated by `ref`.
	 * Queued refs (`tbq:`) only consult the queue; active refs (`tb:`) consult `myitem` and, only when
	 * `allowNamespaceFallback` is set (read-only lookups), fall back to the queue.
	 */
	async getTorBoxEntry(ref: ProviderRef, options: { bypassCache?: boolean; allowNamespaceFallback?: boolean } = {}): Promise<TorBoxEntry | undefined> {
		if (!this.torbox) throw new UserFacingError('O TorBox não está configurado neste bot.');
		if (ref.queued) {
			const queued = (await this.torbox.list({ queued: true, bypassCache: options.bypassCache })).find((entry) => String(entry.id) === ref.id);
			return queued ? { kind: 'queued', entry: queued } : undefined;
		}
		const torrent = await this.torbox.item(ref.id, options);
		if (torrent) return { kind: 'active', torrent };
		if (!options.allowNamespaceFallback) return undefined;
		const queued = (await this.torbox.list({ queued: true, bypassCache: options.bypassCache })).find((entry) => String(entry.id) === ref.id);
		return queued ? { kind: 'queued', entry: queued } : undefined;
	}

	/** Generate the temporary CDN link for a single file of a TorBox torrent. */
	async getTorBoxFileLink(torrentId: string, fileId: number): Promise<TorBoxDownloadLink> {
		if (!this.torbox) throw new UserFacingError('O TorBox não está configurado neste bot.');
		return this.torbox.link(torrentId, fileId);
	}

	/** Generate the temporary CDN link for the whole TorBox torrent packaged on demand as a single ZIP. */
	async getTorBoxZipLink(torrentId: string): Promise<TorBoxDownloadLink> {
		if (!this.torbox) throw new UserFacingError('O TorBox não está configurado neste bot.');
		return this.torbox.zipLink(torrentId);
	}

	/** Delete a single Real-Debrid torrent (used by `/delete_torrent`). */
	async deleteRealDebridTorrent(id: string): Promise<void> {
		if (!this.realDebrid) throw new UserFacingError('O Real-Debrid não está configurado neste bot.');
		await this.realDebrid.deleteTorrent(id);
	}

	/** Delete or cancel a TorBox entry strictly in its own namespace (`controlqueued` vs `controltorrent`). */
	async deleteTorBoxTorrent(ref: ProviderRef): Promise<void> {
		if (!this.torbox) throw new UserFacingError('O TorBox não está configurado neste bot.');
		await this.torbox.remove(ref.id, ref.queued === true);
	}

	/**
	 * Validate a bulk-delete term (at least 3 normalized characters) and return its literal torrent matches.
	 * Destructive previews bypass TorBox's server cache by default so a confirmation never relies on stale data.
	 */
	async previewBulkDelete(query: string, providers: readonly ProviderId[], options: { bypassCache?: boolean } = {}): Promise<BulkPreview> {
		if (normalizeForSearch(query).length < MIN_BULK_DELETE_TERM_LENGTH) {
			throw new UserFacingError(`Termo muito genérico para uma exclusão em massa: use pelo menos ${MIN_BULK_DELETE_TERM_LENGTH} letras ou números.`);
		}
		const selected = this.providers.filter((provider) => providers.includes(provider));
		const reads = await Promise.all(
			selected.map((provider) => this.safeTorrents(provider, { includeQueued: false, bypassCache: options.bypassCache ?? true })),
		);
		const items = reads
			.flatMap((read) => read.items)
			.filter((torrent) => !torrent.queued && torrent.originalName !== undefined)
			.filter((torrent) => filterByName([torrent], query, (candidate) => candidate.originalName ?? '').length > 0)
			.map(({ provider, id, name }) => ({ provider, id, name }));
		const canonical = JSON.stringify(
			items.map((item) => [item.provider, item.id, item.name] as const).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])),
		);
		const signature = fingerprint(canonical);
		return { items, failures: reads.flatMap((read) => read.failures), signature };
	}

	/**
	 * Delete the exact items of an already-validated preview, independently per provider.
	 * Refuses partial previews and honors an absolute deadline measured from the start of the confirmation update.
	 */
	async executeBulkDelete(preview: BulkPreview, options: { deadline?: number } = {}): Promise<BulkDeleteResult> {
		if (preview.failures.length > 0) {
			throw new UserFacingError('A prévia da limpeza está incompleta porque uma leitura falhou. Nenhum torrent foi excluído.');
		}
		const result: BulkDeleteResult = { interrupted: false, deleted: [], failed: [] };
		const deadline = options.deadline ?? this.now() + this.bulkTimeBudgetMs;
		for (const item of preview.items) {
			if (this.now() >= deadline) {
				result.interrupted = true;
				break;
			}
			const summary: UnifiedTorrent = {
				provider: item.provider,
				id: item.id,
				name: item.name,
				bytes: 0,
				progress: 0,
				statusLabel: '',
				ready: false,
				queued: false,
			};
			try {
				if (item.provider === 'rd') await this.deleteRealDebridTorrent(item.id);
				else await this.deleteTorBoxTorrent({ provider: 'tb', id: item.id });
				result.deleted.push(summary);
			} catch (error) {
				console.error(`[LIBRARY] Failed to delete ${item.provider}:${item.id}:`, error);
				result.failed.push({ torrent: summary, error });
			}
		}
		return result;
	}

	/** Delete every Real-Debrid torrent whose name contains the query (immediate flow for RD-only installs). */
	async deleteTorrentsByName(query: string): Promise<BulkDeleteResult> {
		const deadline = this.now() + this.bulkTimeBudgetMs;
		const preview = await this.previewBulkDelete(query, ['rd']);
		if (preview.failures.length > 0) throw preview.failures[0].error;
		return this.executeBulkDelete(preview, { deadline });
	}

	/** Delete every Real-Debrid torrent that contains at least one Nintendo Switch ROM. */
	async deleteSwitchTorrents(): Promise<BulkDeleteResult> {
		if (!this.realDebrid) throw new UserFacingError('O comando /clean_nsw é exclusivo do Real-Debrid.');
		const result: BulkDeleteResult = { interrupted: false, deleted: [], failed: [] };
		const deadline = this.now() + this.bulkTimeBudgetMs;
		for (const torrent of await this.realDebrid.listAllTorrents()) {
			if (this.now() >= deadline) {
				result.interrupted = true;
				break;
			}
			try {
				const { files } = await this.realDebrid.getTorrentInfo(torrent.id);
				if (!files?.some((file) => SWITCH_ROM_EXTENSIONS.has(fileExtension(file.path)))) continue;
				await this.realDebrid.deleteTorrent(torrent.id);
				result.deleted.push(toUnifiedTorrent(torrent));
			} catch (error) {
				console.error(`[LIBRARY] Failed to process torrent ${torrent.id}:`, error);
				result.failed.push({ torrent: toUnifiedTorrent(torrent), error });
			}
		}
		return result;
	}

	private async safeTorrents(provider: ProviderId, options: { includeQueued?: boolean; bypassCache?: boolean } = {}): Promise<TorrentListing> {
		try {
			if (provider === 'rd') {
				if (!this.realDebrid) return { items: [], total: 0, failures: [] };
				const items = (await this.realDebrid.listAllTorrents()).map(toUnifiedTorrent);
				return { items, total: items.length, failures: [] };
			}
			if (!this.torbox) return { items: [], total: 0, failures: [] };
			const [active, queued] = await Promise.all([
				this.torbox.list({ bypassCache: options.bypassCache }),
				options.includeQueued ? this.torbox.list({ queued: true, bypassCache: options.bypassCache }) : Promise.resolve([]),
			]);
			const items = [...active.map(torboxToUnified), ...queued.map(queuedToUnifiedTorrent)];
			return { items, total: items.length, failures: [] };
		} catch (error) {
			console.warn(`[LIBRARY] Failed to read ${provider} torrents:`, error);
			return { items: [], total: 0, failures: [{ provider, error }] };
		}
	}

	private async safeDownloads(): Promise<{ items: Download[]; failure?: ProviderFailure }> {
		if (!this.realDebrid) return { items: [] };
		try {
			return { items: await this.realDebrid.listAllDownloads() };
		} catch (error) {
			console.warn('[LIBRARY] Failed to read Real-Debrid downloads:', error);
			return { items: [], failure: { provider: 'rd', error } };
		}
	}
}

/** Newest entries first; entries without a timestamp keep their original relative order at the end. */
function sortNewestFirst(torrents: readonly UnifiedTorrent[]): UnifiedTorrent[] {
	return torrents
		.map((torrent, index) => ({ torrent, index }))
		.sort((a, b) => (b.torrent.addedAt ?? Number.NEGATIVE_INFINITY) - (a.torrent.addedAt ?? Number.NEGATIVE_INFINITY) || a.index - b.index)
		.map(({ torrent }) => torrent);
}
