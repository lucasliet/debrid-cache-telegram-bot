import type { ProviderRef, UnifiedTorrent } from '@/providers/model.ts';
import type { TorBoxAccount, TorBoxQueuedTorrent, TorBoxTorrent } from '@/torbox/TorBoxClient.ts';

const TORBOX_STATUS_LABELS: Readonly<Record<string, string>> = {
	downloading: '⬇️ baixando',
	uploading: '⬆️ semeando',
	completed: '✅ concluído',
	cached: '✅ em cache',
	'stalled (no seeds)': '💀 sem seeds',
	paused: '⏸️ pausado',
	metaDL: '🧲 obtendo metadados',
	checkingResumeData: '🔍 verificando dados',
	queuedDL: '🕒 na fila',
	queuedUP: '🕒 na fila de seed',
	stoppedDL: '⏹️ interrompido',
	error: '❌ erro',
	missingFiles: '❌ arquivos ausentes',
};

const TORBOX_PLANS: Readonly<Record<number, string>> = {
	0: '🆓 Gratuito',
	1: '⭐ Essential',
	2: '⭐ Pro',
	3: '⭐ Standard',
};

/**
 * TorBox warns against relying on `download_state === "completed"` alone:
 * `download_finished`, `download_present` or the `cached` state mark a torrent ready for links.
 */
export function isTorBoxReady(torrent: TorBoxTorrent): boolean {
	return torrent.download_finished === true || torrent.download_present === true || torrent.download_state === 'cached';
}

export function torboxStatusLabel(torrent: TorBoxTorrent): string {
	if (isTorBoxReady(torrent)) {
		if (torrent.download_state === 'uploading') return TORBOX_STATUS_LABELS.uploading;
		return '✅ baixado';
	}
	const state = torrent.download_state ?? 'desconhecido';
	return TORBOX_STATUS_LABELS[state] ?? `📊 ${state}`;
}

export function toUnifiedTorrent(torrent: TorBoxTorrent): UnifiedTorrent {
	const created = torrent.created_at ? Date.parse(torrent.created_at) : Number.NaN;
	return {
		provider: 'tb',
		id: String(torrent.id),
		name: torrent.name ?? torrent.hash ?? `Torrent ${torrent.id}`,
		originalName: torrent.name ?? undefined,
		bytes: torrent.size ?? 0,
		progress: Math.round((torrent.progress ?? (isTorBoxReady(torrent) ? 1 : 0)) * 100),
		statusLabel: torboxStatusLabel(torrent),
		addedAt: Number.isNaN(created) ? undefined : created,
		ready: isTorBoxReady(torrent),
		queued: false,
		speed: torrent.download_speed && torrent.download_speed > 0 ? torrent.download_speed : undefined,
		seeders: torrent.seeds,
	};
}

export function queuedToUnifiedTorrent(entry: TorBoxQueuedTorrent): UnifiedTorrent {
	const created = entry.created_at ? Date.parse(entry.created_at) : Number.NaN;
	return {
		provider: 'tb',
		id: String(entry.id),
		name: entry.name ?? entry.hash ?? `Fila ${entry.id}`,
		originalName: entry.name ?? undefined,
		bytes: entry.size ?? 0,
		progress: Math.round((entry.progress ?? 0) * (entry.progress !== undefined && entry.progress <= 1 ? 100 : 1)),
		statusLabel: '🕒 na fila do TorBox',
		addedAt: Number.isNaN(created) ? undefined : created,
		ready: false,
		queued: true,
	};
}

export function torboxRef(torrent: Pick<UnifiedTorrent, 'id' | 'queued'>): ProviderRef {
	return torrent.queued ? { provider: 'tb', id: torrent.id, queued: true } : { provider: 'tb', id: torrent.id };
}

export function torboxPlanLabel(account: TorBoxAccount): string {
	if (typeof account.plan === 'number') return TORBOX_PLANS[account.plan] ?? `Plano ${account.plan}`;
	if (!account.plan) return 'desconhecido';
	const escaped = account.plan.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
	return `⭐ ${escaped}`;
}
