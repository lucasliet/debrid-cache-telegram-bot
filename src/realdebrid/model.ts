import type { UnifiedTorrent } from '@/providers/model.ts';
import type { Torrent, TorrentStatus } from '@/realdebrid/types.ts';

export const TORRENT_STATUS_LABELS: Readonly<Record<TorrentStatus, string>> = {
	magnet_error: '❌ erro no magnet',
	magnet_conversion: '🧲 convertendo magnet',
	waiting_files_selection: '⏸️ aguardando seleção de arquivos',
	queued: '🕒 na fila',
	downloading: '⬇️ baixando',
	downloaded: '✅ baixado',
	error: '❌ erro',
	virus: '☣️ vírus detectado',
	compressing: '🗜️ compactando',
	uploading: '⬆️ enviando',
	dead: '💀 sem seeds',
};

export function toUnifiedTorrent(torrent: Torrent): UnifiedTorrent {
	const added = Date.parse(torrent.added);
	return {
		provider: 'rd',
		id: torrent.id,
		name: torrent.filename,
		originalName: torrent.filename,
		bytes: torrent.bytes,
		progress: torrent.progress,
		statusLabel: TORRENT_STATUS_LABELS[torrent.status] ?? torrent.status,
		addedAt: Number.isNaN(added) ? undefined : added,
		ready: torrent.status === 'downloaded',
		queued: false,
		speed: torrent.speed,
		seeders: torrent.seeders,
	};
}
