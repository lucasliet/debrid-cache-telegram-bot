import type { UnifiedTorrent } from '@/providers/model.ts';
import type { TorrentSource } from '@/services/TorrentIngestionService.ts';
import { toUnifiedTorrent } from '@/torbox/model.ts';
import type { TorBoxClient, TorBoxTorrent } from '@/torbox/TorBoxClient.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';

export type TorBoxIngestionResult =
	| { readonly kind: 'active'; readonly torrent: UnifiedTorrent }
	| { readonly kind: 'queued'; readonly torrent: UnifiedTorrent };

/**
 * Adds a torrent or magnet to TorBox as a single package (`allow_zip=false`, account seed setting preserved).
 * Unlike Real-Debrid, TorBox never expands game packs into one torrent per file and does not require
 * a pre-add cache check: uncached torrents are accepted and start downloading immediately.
 */
export class TorBoxIngestionService {
	constructor(private readonly torbox: TorBoxClient) {}

	/**
	 * Create the package and report whether it started in the active library or in TorBox's queue.
	 * A failed read-back after a successful write is not reported as a failed creation.
	 */
	async ingest(source: TorrentSource): Promise<TorBoxIngestionResult> {
		const creation = await this.torbox.create(source);
		if (creation.queued_id !== undefined) {
			return {
				kind: 'queued',
				torrent: {
					provider: 'tb',
					id: String(creation.queued_id),
					name: creation.hash ?? `Fila ${creation.queued_id}`,
					bytes: 0,
					progress: 0,
					statusLabel: '🕒 na fila do TorBox',
					ready: false,
					queued: true,
				},
			};
		}

		if (creation.torrent_id === undefined) {
			throw new UserFacingError('TorBox: resposta de criação sem ID de torrent ou de fila.');
		}
		const details = creation.details?.id === creation.torrent_id ? creation.details : undefined;
		const known: TorBoxTorrent = details ?? {
			id: creation.torrent_id,
			hash: creation.hash,
			name: creation.hash ?? `Torrent ${creation.torrent_id}`,
			download_state: 'downloading',
		};
		try {
			const fresh = await this.torbox.item(creation.torrent_id);
			return { kind: 'active', torrent: toUnifiedTorrent(fresh ?? known) };
		} catch (error) {
			console.warn(`[TORBOX] Could not read back torrent ${creation.torrent_id} after creating it:`, error);
			return { kind: 'active', torrent: toUnifiedTorrent(known) };
		}
	}
}
