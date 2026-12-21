import { UserFacingError } from '@/util/UserFacingError.ts';

export type ProviderId = 'rd' | 'tb';

export const PROVIDER_LABELS: Readonly<Record<ProviderId, string>> = {
	rd: 'Real-Debrid',
	tb: 'TorBox',
};

/** Providers enabled by the configured environment keys, in display order. */
export function enabledProviders(config: { realDebridToken?: string; torboxToken?: string }): ProviderId[] {
	return [...(config.realDebridToken ? (['rd'] as const) : []), ...(config.torboxToken ? (['tb'] as const) : [])];
}

/**
 * Provider-qualified identifier of a torrent. TorBox's waiting queue (`tbq:`) is a distinct namespace
 * from its active library (`tb:`): an action targeting one must never fall back to the other.
 */
export interface ProviderRef {
	readonly provider: ProviderId;
	readonly id: string;
	readonly queued?: boolean;
}

export interface ProviderFailure {
	readonly provider: ProviderId;
	readonly error: unknown;
}

/** Provider-neutral torrent shape used by unified listings, search and maintenance. */
export interface UnifiedTorrent {
	readonly provider: ProviderId;
	readonly id: string;
	/** Display name (may fall back to hash or a synthetic label when metadata is not resolved yet). */
	readonly name: string;
	/** Real provider-reported name; undefined when unresolved. Used as the only matchable field for destructive bulk actions. */
	readonly originalName?: string;
	readonly bytes: number;
	/** 0 to 100. */
	readonly progress: number;
	readonly statusLabel: string;
	readonly addedAt?: number;
	/** Whether download links can be requested right now. */
	readonly ready: boolean;
	/** Waiting in TorBox's queue namespace rather than the active library. */
	readonly queued: boolean;
	readonly speed?: number;
	readonly seeders?: number;
}

/**
 * Format a reference for buttons.
 * TorBox references are always prefixed (`tb:` or `tbq:`) so an old TorBox button can never resolve to
 * Real-Debrid if a second provider is enabled later. Real-Debrid keeps plain ids on single-provider installs
 * (preserving legacy callbacks) and uses `rd:` when both providers exist.
 */
export function formatRef(ref: ProviderRef, multipleProviders: boolean): string {
	if (ref.provider === 'tb') return ref.queued ? `tbq:${ref.id}` : `tb:${ref.id}`;
	return multipleProviders ? `rd:${ref.id}` : ref.id;
}

/**
 * Resolve a user- or button-supplied torrent id.
 * `tb:<id>`, `tbq:<id>` and `rd:<id>` target an explicit provider/namespace. A plain id targets the only
 * configured provider, or Real-Debrid when both are configured (legacy command and button compatibility).
 */
export function parseRef(raw: string, providers: readonly ProviderId[]): ProviderRef {
	const value = raw.trim();
	if (!value) throw new UserFacingError('Informe o ID do torrent.');

	const prefixed = /^(rd|tb|tbq):(.+)$/.exec(value);
	if (prefixed) {
		const prefix = prefixed[1];
		const provider: ProviderId = prefix === 'rd' ? 'rd' : 'tb';
		if (!providers.includes(provider)) {
			throw new UserFacingError(`O provedor ${PROVIDER_LABELS[provider]} não está configurado neste bot.`);
		}
		const id = prefixed[2].trim();
		if (!id) throw new UserFacingError('Informe o ID do torrent.');
		return prefix === 'tbq' ? { provider, id, queued: true } : { provider, id };
	}

	if (value.includes(':')) {
		throw new UserFacingError(`Identificador inválido "${value}". Use um ID simples ou o prefixo rd:/tb:.`);
	}
	const provider = providers.length === 1 ? providers[0] : 'rd';
	return { provider, id: value };
}

/**
 * Resolve an id carried in an inline-button callback.
 * Unlike typed commands, an unprefixed callback id is always a legacy Real-Debrid button (TorBox buttons
 * have always been emitted as `tb:`/`tbq:`). On a TorBox-only install, an old RD button must never
 * resolve to a numeric TorBox torrent.
 */
export function parseCallbackRef(raw: string, providers: readonly ProviderId[]): ProviderRef {
	const prefixed = /^(rd|tb|tbq):/.test(raw.trim());
	if (prefixed) return parseRef(raw, providers);
	if (!providers.includes('rd')) {
		throw new UserFacingError('Este botão pertence a uma configuração anterior com Real-Debrid, que não está mais ativo. Use os comandos atuais.');
	}
	return { provider: 'rd', id: raw.trim() };
}
