import { UserFacingError } from '@/util/UserFacingError.ts';

/** Documented TorBox error codes translated into safe, actionable Portuguese messages. */
const ERROR_MESSAGES: Readonly<Record<string, string>> = {
	NO_AUTH: 'chave de API do TorBox ausente',
	BAD_TOKEN: 'chave de API do TorBox inválida',
	AUTH_ERROR: 'autenticação do TorBox recusada',
	AUTH_UNAVAILABLE: 'autenticação do TorBox temporariamente indisponível, tente mais tarde',
	ACTIVE_LIMIT: 'limite de downloads ativos atingido',
	DUPLICATE_ITEM: 'este torrent já existe na sua conta TorBox',
	DOWNLOAD_TOO_LARGE: 'torrent acima do limite de tamanho do seu plano TorBox',
	BOZO_TORRENT: 'arquivo .torrent inválido',
	BOZO_FILE: 'arquivo enviado não é um .torrent válido',
	ITEM_NOT_FOUND: 'torrent não encontrado no TorBox',
	NOT_OWNER: 'torrent não encontrado no TorBox',
	DOWNLOAD_NOT_CACHED: 'torrent não está em cache no TorBox',
	RATE_LIMIT_EXCEEDED: 'muitas requisições ao TorBox, tente novamente em instantes',
	MONTHLY_LIMIT: 'limite mensal do plano TorBox atingido',
	COOLDOWN_LIMIT: 'conta TorBox em período de espera (cooldown)',
	DAILY_BANDWIDTH_LIMIT_EXCEEDED: 'limite diário de banda do TorBox atingido',
	PLAN_RESTRICTED_FEATURE: 'recurso restrito a um plano superior do TorBox',
	UPGRADE_REQUIRED: 'recurso indisponível no plano gratuito do TorBox',
	DOWNLOAD_METADATA_ERROR: 'o TorBox não conseguiu ler os metadados deste torrent a tempo',
	DOWNLOAD_SERVER_ERROR: 'servidor de download do TorBox instável, tente mais tarde',
	DOWNLOAD_SERVER_OFFLINE: 'servidor de download do TorBox offline',
	NO_SERVERS_AVAILABLE_ERROR: 'nenhum servidor do TorBox disponível no momento',
	STORAGE_ERROR: 'erro de armazenamento no TorBox',
	DATABASE_ERROR: 'erro interno do TorBox',
};

/** Failure reported by TorBox, safe to show to the user (never carries the request URL or raw body). */
export class TorBoxError extends UserFacingError {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: string,
		readonly request?: string,
	) {
		super(message);
		this.name = 'TorBoxError';
	}

	get isRateLimited(): boolean {
		return this.status === 429;
	}

	/** Method, path, status and error code for logs only; query strings (which may hold `token`) are excluded. */
	get diagnostic(): string {
		const parts = [`${this.request ?? 'unknown request'} -> HTTP ${this.status}`];
		if (this.code) parts.push(this.code);
		return parts.join(', ');
	}

	/**
	 * Map an API error code (and, for unknown codes, a sanitized `detail`) without ever leaking credentials.
	 * @param status - HTTP status
	 * @param code - Envelope `error` string
	 * @param detail - Envelope `detail` string
	 * @param token - API key, redacted if it ever appears in `detail`
	 * @param request - Method and path, for diagnostics
	 */
	static fromResponse(status: number, rawCode: unknown, detail: unknown, token: string, request: string): TorBoxError {
		const code = safeErrorCode(rawCode, token);
		const known = code ? ERROR_MESSAGES[code] : undefined;
		if (known) return new TorBoxError(`TorBox: ${known}.`, status, code, request);

		const safeDetail = sanitizeDetail(detail, token);
		const reason = safeDetail ? `: ${safeDetail}` : '';
		return new TorBoxError(`TorBox: operação recusada${reason} (HTTP ${status}).`, status, code, request);
	}
}

/** Accept only documented-shaped error codes; an arbitrary string in `error` could carry a URL or the API key. */
function safeErrorCode(rawCode: unknown, token: string): string | undefined {
	if (typeof rawCode !== 'string' || !/^[A-Z][A-Z0-9_]{1,63}$/.test(rawCode)) return undefined;
	if (token && rawCode.includes(token)) return undefined;
	return rawCode;
}

/** Keep short plain-text details only; URLs and credentials are never shown. */
function sanitizeDetail(detail: unknown, token: string): string | undefined {
	if (typeof detail !== 'string') return undefined;
	const withoutSecrets = detail
		.replaceAll(token, '[redacted]')
		.replace(/https?:\/\/\S+/gi, '')
		.replace(/token=\S+/gi, '')
		// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control characters from upstream text
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (!withoutSecrets || withoutSecrets.includes('[redacted]')) return undefined;
	return Array.from(withoutSecrets).slice(0, 120).join('');
}
