import { bold, code, escapeHtml } from '@/bot/views/html.ts';
import { SINGLE_FILE_TORRENT_EXTENSIONS } from '@/config/constants.ts';
import { enabledProviders, type ProviderId } from '@/providers/model.ts';

interface CommandSpec {
	readonly command: string;
	/** Argument placeholder shown in the help, e.g. `<id>`. */
	readonly argument?: string;
	readonly description: string;
	/** Providers this command applies to; omitted means every configured provider. */
	readonly providers?: readonly ProviderId[];
}

const RD_ONLY: readonly ProviderId[] = ['rd'];

/** Single source of truth for the commands: feeds the help message and the Telegram command menu. */
export const COMMANDS: readonly CommandSpec[] = [
	{ command: 'ajuda', description: 'Mostra as instruções de uso' },
	{ command: 'conta', description: 'Mostra plano, validade e torrents ativos da(s) conta(s)' },
	{ command: 'status_torrent', description: 'Lista os torrents mais recentes' },
	{ command: 'status_download', description: 'Lista os downloads mais recentes', providers: RD_ONLY },
	{ command: 'incomplete', description: 'Lista os torrents que ainda não terminaram' },
	{ command: 'download', argument: '<id>', description: 'Gera os links diretos de um torrent baixado (no TorBox, ZIP ou arquivo)' },
	{ command: 'stream', argument: '<id>', description: 'Mostra os links de streaming de um download', providers: RD_ONLY },
	{ command: 'unrestrict', argument: '<link>', description: 'Gera o link direto de um link de hoster', providers: RD_ONLY },
	{ command: 'delete_torrent', argument: '<id>', description: 'Remove um torrent' },
	{ command: 'delete_download', argument: '<id>', description: 'Remove um download', providers: RD_ONLY },
	{ command: 'clean_by', argument: '<termo>', description: 'Remove todos os torrents com o termo no nome' },
	{ command: 'clean_nsw', description: 'Remove todos os torrents de jogos de Nintendo Switch', providers: RD_ONLY },
	{ command: 'update_tinfoil', description: 'Atualiza o índice da loja Tinfoil', providers: RD_ONLY },
];

/** Payload for Telegram's `setMyCommands`, restricted to commands usable by the configured providers. */
export function commandMenu(providers: readonly ProviderId[] = ['rd']): { command: string; description: string }[] {
	return COMMANDS.filter(({ providers: allowed }) => !allowed || allowed.some((provider) => providers.includes(provider))).map(({ command, description }) => ({
		command,
		description,
	}));
}

const SINGLE_FILE_EXTENSIONS = [...SINGLE_FILE_TORRENT_EXTENSIONS].join(', ');

export function welcomeMessage(providers: readonly ProviderId[] = ['rd']): string {
	if (providers.length === 1 && providers[0] === 'tb') {
		return [
			bold('Bem-vindo ao TorBox Cache Bot! 🚀'),
			'',
			'Envie um arquivo .torrent ou um link magnet para adicioná-lo ao TorBox como um pacote único (sem pré-compactação em ZIP no armazenamento).',
			'Torrents fora do cache também são aceitos; quando terminarem, use Baixar para escolher ZIP compactado ou links por arquivo.',
			'',
			'Use /ajuda para ver todos os comandos.',
		].join('\n');
	}

	const intro =
		providers.length > 1
			? 'Envie um arquivo .torrent ou um link magnet e escolha o destino: Real-Debrid, TorBox ou Ambos.'
			: 'Envie um arquivo .torrent ou um link magnet para adicioná-lo ao Real-Debrid.';

	return [
		bold(providers.length > 1 ? 'Bem-vindo ao Real-Debrid + TorBox Cache Bot! 🚀' : 'Bem-vindo ao Real-Debrid Cache Bot! 🚀'),
		'',
		intro,
		`No Real-Debrid, ROMs de Nintendo Switch e pacotes pkg/fpkg (${SINGLE_FILE_EXTENSIONS}) são adicionados um arquivo por torrent, evitando arquivos RAR. No TorBox, o pacote é adicionado inteiro.`,
		'',
		'Use /ajuda para ver todos os comandos.',
	].join('\n');
}

export function helpMessage(providers: readonly ProviderId[] = ['rd']): string {
	const multiple = providers.length > 1;
	const hasTorBox = providers.includes('tb');
	const lines = [
		bold('📖 Instruções de uso'),
		'',
		multiple
			? '• Envie um arquivo .torrent ou um link magnet e escolha Real-Debrid, TorBox ou Ambos (a escolha vale por 15 minutos)'
			: '• Envie um arquivo .torrent ou um link magnet para adicioná-lo',
	];

	if (providers.includes('rd')) {
		lines.push(
			`• No Real-Debrid, torrents só com ROMs de Switch ou pacotes pkg/fpkg (${SINGLE_FILE_EXTENSIONS}) viram um torrent por arquivo; os demais são adicionados com todos os arquivos`,
		);
	}
	if (hasTorBox) {
		lines.push('• No TorBox, o torrent entra como pacote único (allow_zip=false), respeitando a preferência de seed da conta e aceitando itens fora do cache');
		lines.push('• Ao baixar um torrent com vários arquivos do TorBox, escolha Compactado (ZIP único) ou Expandido (links individuais por arquivo)');
		lines.push('• Toque em Atualizar num item do TorBox para buscar o progresso e os arquivos mais recentes, incluindo a fila de espera');
	}
	lines.push('• Envie qualquer texto para buscar torrents e downloads pelo nome');
	if (hasTorBox) {
		lines.push(
			multiple
				? `• IDs simples continuam apontando para o Real-Debrid; use ${code('tb:<id>')} para o TorBox e ${code('tbq:<id>')} para a fila (ex.: /download tb:123)`
				: `• Use o ID numérico do torrent do TorBox nos comandos (ex.: /download 123), ou ${code('tbq:<id>')} para itens da fila`,
			providers.includes('rd')
				? '• /clean_by no Real-Debrid só: exclui na hora. Com TorBox ou Ambos: escolha a conta, revise a prévia e confirme (reconfirma se a lista mudar)'
				: '• /clean_by mostra uma prévia e pede confirmação antes de excluir (reconfirma se a lista mudar)',
		);
	}
	lines.push('', bold('📋 Comandos'));

	for (const { command, argument, description, providers: allowed } of COMMANDS) {
		if (allowed && !allowed.some((provider) => providers.includes(provider))) continue;
		const suffix = allowed?.includes('rd') && !allowed.includes('tb') ? ' (só Real-Debrid)' : '';
		lines.push(`• /${command}${argument ? ` ${escapeHtml(argument)}` : ''} — ${escapeHtml(description)}${suffix}`);
	}
	return lines.join('\n');
}

export { enabledProviders };
