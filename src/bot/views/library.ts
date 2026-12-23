import { bold, code, escapeAndTruncate, escapeHtml, failureLines, formatBytes, truncate } from '@/bot/views/html.ts';
import { TELEGRAM_MESSAGE_LIMIT } from '@/config/constants.ts';
import { formatRef, PROVIDER_LABELS, type UnifiedTorrent } from '@/providers/model.ts';
import type { ActiveTorrentCount, Download, TranscodeLinks, UnrestrictedLink, User } from '@/realdebrid/types.ts';
import type { BulkDeleteResult, BulkPreview } from '@/services/LibraryService.ts';
import { torboxPlanLabel } from '@/torbox/model.ts';
import type { TorBoxAccount, TorBoxFile, TorBoxTorrent } from '@/torbox/TorBoxClient.ts';

const STREAM_FORMATS: readonly { key: keyof TranscodeLinks; label: string }[] = [
	{ key: 'apple', label: '📱 HLS (Apple)' },
	{ key: 'dash', label: '🎮 DASH' },
	{ key: 'liveMP4', label: '📹 MP4' },
	{ key: 'h264WebM', label: '🎬 WebM' },
];

/** Longest name shown on a card of a compact page. */
const COMPACT_NAME_LENGTH = 60;

export interface CardOptions {
	/** Shorten the name, for pages whose full names would not fit one message. */
	compact?: boolean;
	/** Prefix the id with `rd:`/`tb:` and show the provider name (used when both providers are enabled). */
	showProvider?: boolean;
	/** Exact post-escape character budget for the name, computed by the message layout. */
	nameBudget?: number;
}

function cardName(name: string, options: CardOptions): string {
	if (options.nameBudget !== undefined) return escapeAndTruncate(name, Math.min(200, options.nameBudget), options.nameBudget);
	return options.compact ? escapeAndTruncate(name, COMPACT_NAME_LENGTH, 200) : escapeAndTruncate(name, 200, 600);
}

export function torrentCard(torrent: UnifiedTorrent, options: CardOptions = {}): string {
	const progress = [`${bold('📊 Status:')} ${escapeHtml(torrent.statusLabel)}`, `${bold('📈 Progresso:')} ${torrent.progress}%`];
	if (torrent.speed) progress.push(`${bold('⚡ Velocidade:')} ${formatBytes(torrent.speed)}/s`);
	if (torrent.seeders !== undefined) progress.push(`${bold('🌱 Seeders:')} ${torrent.seeders}`);
	const providerTag = options.showProvider ? ` · ${PROVIDER_LABELS[torrent.provider]}` : torrent.provider === 'tb' ? ' · TorBox' : '';

	return [
		`${bold('🆔 ID:')} ${code(formatRef(torrent, options.showProvider ?? false))}${providerTag}`,
		`${bold('📂 Nome:')} ${cardName(torrent.name, options)}`,
		`${bold('💾 Tamanho:')} ${formatBytes(torrent.bytes)}`,
		...progress,
	].join('\n');
}

export function downloadCard(download: Download, options: CardOptions = {}): string {
	return [
		`${bold('🆔 ID:')} ${code(download.id)}`,
		`${bold('📂 Nome:')} ${cardName(download.filename, options)}`,
		`${bold('💾 Tamanho:')} ${formatBytes(download.filesize)}`,
	].join('\n');
}

export function torboxFileCard(file: TorBoxFile, position?: number, maxEscapedName = 400): string {
	const prefix = position === undefined ? '' : `${position}. `;
	return `${prefix}<b>${escapeAndTruncate(file.name, 80, maxEscapedName)}</b> (${formatBytes(file.size ?? 0)})`;
}

export function torboxZipCard(torrent: Pick<TorBoxTorrent, 'name' | 'hash' | 'size'>, maxEscapedName = 400): string {
	const name = torrent.name ?? torrent.hash ?? 'Torrent TorBox';
	return `🗜️ <b>${escapeAndTruncate(name, 80, maxEscapedName)}</b> (ZIP · ${formatBytes(torrent.size ?? 0)})`;
}

export function unrestrictedLinkCard(file: UnrestrictedLink, position?: number): string {
	const prefix = position === undefined ? '' : `${position}. `;
	const lines = [`${prefix}${bold(file.filename)} (${formatBytes(file.filesize)})`, escapeHtml(file.download)];
	return lines.join('\n');
}

/** One block per available streaming format; empty when the file has no transcoded streams. */
export function streamBlocks(links: TranscodeLinks): string[] {
	return STREAM_FORMATS.flatMap(({ key, label }) => {
		const qualities = Object.entries(links[key] ?? {});
		if (qualities.length === 0) return [];
		return [[bold(label), ...qualities.map(([quality, url]) => `${escapeHtml(quality)}: ${escapeHtml(url)}`)].join('\n')];
	});
}

function formatExpiration(isoDate: string): string {
	const expiration = new Date(isoDate);
	return Number.isNaN(expiration.getTime()) ? escapeHtml(isoDate) : expiration.toLocaleDateString('pt-BR', { timeZone: 'UTC' });
}

export function realDebridAccountSummary(user: User, activeTorrents: ActiveTorrentCount): string {
	const daysLeft = Math.floor(user.premium / 86_400);
	const plan = user.type === 'premium' ? `⭐ Premium — ${daysLeft} dia(s) restante(s), expira em ${formatExpiration(user.expiration)}` : '🆓 Gratuito';

	return [
		bold('👤 Conta Real-Debrid'),
		'',
		`${bold('Usuário:')} ${escapeHtml(user.username)}`,
		`${bold('Plano:')} ${plan}`,
		`${bold('Pontos de fidelidade:')} ${user.points}`,
		`${bold('Torrents ativos:')} ${activeTorrents.nb}/${activeTorrents.limit}`,
	].join('\n');
}

export function torBoxAccountSummary(account: TorBoxAccount, activeTorrents: number, queuedTorrents: number): string {
	const expiry = account.premium_expires_at ? `, expira em ${formatExpiration(account.premium_expires_at)}` : '';
	const plan = `${torboxPlanLabel(account)}${account.plan === 0 ? '' : expiry}`;
	const queued = queuedTorrents > 0 ? ` (+ ${queuedTorrents} na fila)` : '';
	return [bold('🌐 Conta TorBox'), '', `${bold('Plano:')} ${plan}`, `${bold('Torrents ativos:')} ${activeTorrents}${queued}`].join('\n');
}

/** Read-only warning appended to unified listings when one provider could not be reached. */
export function providerFailureNotice(failures: readonly { provider: keyof typeof PROVIDER_LABELS }[]): string {
	if (failures.length === 0) return '';
	const names = failures.map((failure) => PROVIDER_LABELS[failure.provider]).join(' e ');
	return `⚠️ Não foi possível consultar ${names}; exibindo apenas os resultados disponíveis.`;
}

/**
 * Preview screen of `/clean_by` before any deletion happens.
 * Shrinks per-name budget and then the number of examples so header, prefix, counts and footer always fit one message.
 */
export function bulkDeletePreview(preview: BulkPreview, subject: string, options: { prefix?: string; maxLength?: number } = {}): string {
	const maxLength = options.maxLength ?? TELEGRAM_MESSAGE_LIMIT;
	const header = [`🧹 <b>Prévia da limpeza</b> (${escapeHtml(subject)}):`, ''];
	const byProvider = new Map<string, number>();
	for (const item of preview.items) byProvider.set(item.provider, (byProvider.get(item.provider) ?? 0) + 1);
	if (byProvider.size > 1) {
		header.push(
			...Object.entries(PROVIDER_LABELS).flatMap(([provider, label]) => {
				const count = byProvider.get(provider) ?? 0;
				return count > 0 ? [`• ${label}: ${count} torrent(s)`] : [];
			}),
			'',
		);
	}
	const footer = ['', bold(`⚠️ Confirmar a exclusão de ${preview.items.length} torrent(s)? Esta ação não pode ser desfeita.`)];
	const compose = (shownCount: number, nameBudget: number): string => {
		const shown = preview.items.slice(0, shownCount);
		const lines = [
			...(options.prefix ? [options.prefix, ''] : []),
			...header,
			...shown.map(
				(item, index) => `${index + 1}. ${escapeAndTruncate(item.name, Math.min(80, nameBudget), nameBudget)} (<code>${escapeHtml(item.id)}</code>)`,
			),
		];
		if (preview.items.length > shown.length) lines.push(`… e mais ${preview.items.length - shown.length}.`);
		lines.push(...footer);
		return lines.join('\n');
	};

	let shownCount = Math.min(15, preview.items.length);
	let nameBudget = 200;
	while (compose(shownCount, nameBudget).length > maxLength) {
		if (nameBudget > 32) nameBudget = Math.floor(nameBudget / 2);
		else if (shownCount > 0) shownCount--;
		else break;
	}
	return compose(shownCount, nameBudget);
}

/**
 * @param result - Outcome of a bulk deletion
 * @param subject - What was deleted, completing "N torrent(s) ..."
 * @param describeError - Turns a failure into a user-facing reason
 * @param showProvider - Include the provider label in failures (when both providers are enabled)
 */
export function bulkDeleteSummary(result: BulkDeleteResult, subject: string, describeError: (error: unknown) => string, showProvider = false): string {
	const lines = [`✅ ${result.deleted.length} torrent(s) ${escapeHtml(subject)} deletado(s).`];
	if (showProvider && result.deleted.length > 0) {
		const counts = new Map<string, number>();
		for (const torrent of result.deleted) counts.set(torrent.provider, (counts.get(torrent.provider) ?? 0) + 1);
		lines.push(
			...Object.entries(PROVIDER_LABELS).flatMap(([provider, label]) => {
				const count = counts.get(provider) ?? 0;
				return count > 0 ? [`• ${label}: ${count}`] : [];
			}),
		);
	}
	if (result.interrupted) lines.push('⏱️ Interrompido para não exceder o tempo de execução: rode o comando de novo para continuar.');
	if (result.failed.length > 0) {
		lines.push('', '⚠️ Falhas:');
		lines.push(
			...failureLines(
				result.failed.map(
					({ torrent, error }) =>
						`${showProvider ? `${PROVIDER_LABELS[torrent.provider]} · ` : ''}${escapeHtml(truncate(torrent.name))} (${code(torrent.id)}): ${escapeHtml(describeError(error))}`,
				),
			),
		);
	}
	return lines.join('\n');
}
