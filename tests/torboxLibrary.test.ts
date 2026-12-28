import { assert, test } from 'vitest';
import type { DecisionInputs, DecisionModelRunner } from '@/ai/LibrarySearchAssistant.ts';
import { commandMenu } from '@/bot/commands.ts';
import { startBot } from './support/botHarness.ts';

const BOTH = { torboxToken: 'tb-key' };
const TORBOX_ONLY = { realDebridToken: undefined, torboxToken: 'tb-key' };

test('TorBox-only install hides and blocks Real-Debrid-only commands', async () => {
	assert.deepStrictEqual(
		commandMenu(['tb']).map((command) => command.command),
		['ajuda', 'conta', 'status_torrent', 'incomplete', 'download', 'delete_torrent', 'clean_by'],
	);
	assert.strictEqual(commandMenu(['rd', 'tb']).length, 13);

	const bot = await startBot({ config: TORBOX_ONLY });
	await bot.sendText('/ajuda');
	const help = bot.texts()[0];
	assert.include(help, '/clean_by');
	for (const rdOnly of ['/stream', '/unrestrict', '/status_download', '/delete_download', '/clean_nsw', '/update_tinfoil']) {
		assert.notInclude(help, rdOnly);
	}

	for (const command of ['/stream 1', '/unrestrict https://hoster.example/a', '/status_download', '/delete_download 1', '/clean_nsw', '/update_tinfoil']) {
		await bot.sendText(command);
		assert.include(bot.texts().at(-1) ?? '', 'exclusivo do Real-Debrid');
	}
	assert.strictEqual(bot.realDebrid.requests.length, 0);
	assert.strictEqual(bot.externalRequests.length, 0);
});

test('/ajuda and /help render valid HTML for RD-only, TorBox-only and dual-provider installs', async () => {
	for (const config of [{}, BOTH, TORBOX_ONLY]) {
		const bot = await startBot({ config });
		await bot.sendText('/ajuda');
		await bot.sendText('/help');
		assert.include(bot.texts()[0], 'Instruções de uso');
		assert.include(bot.texts()[1], 'Instruções de uso');
		assert.notInclude(bot.texts().join('\n'), 'erro inesperado');
	}
});

test('unifies /status_torrent across both providers with compound ids and tolerates a TorBox outage', async () => {
	const bot = await startBot({ config: BOTH });
	bot.realDebrid.seedTorrent({ id: 'A', filename: 'From RD' });
	bot.torbox.seedTorrent({ id: 42, name: 'From TB' });

	await bot.sendText('/status_torrent');

	const listing = bot.texts()[0];
	assert.include(listing, 'Torrents (2)');
	assert.include(listing, '<code>rd:A</code> · Real-Debrid');
	assert.include(listing, '<code>tb:42</code> · TorBox');
	assert.deepStrictEqual(bot.buttons().slice(0, 3), ['🗑️ Deletar 1=x:rm:t:1:rd:A', '⬇️ Baixar 1=x:dl:t:1:rd:A', '🗑️ Deletar 2=x:rm:t:1:tb:42']);

	bot.torbox.failReads = { status: 503, code: 'NO_SERVERS_AVAILABLE_ERROR' };
	await bot.sendText('/status_torrent');

	const partial = bot.texts().at(-1) ?? '';
	assert.include(partial, 'Torrents (1)');
	assert.include(partial, 'From RD');
	assert.include(partial, 'Não foi possível consultar TorBox');
});

test('/status_torrent lists TorBox queued entries even when the active library is empty', async () => {
	const bot = await startBot({ config: TORBOX_ONLY });
	bot.torbox.seedQueued({ id: 7, name: 'Only waiting' });

	await bot.sendText('/status_torrent');

	assert.include(bot.texts()[0], 'Torrents (1)');
	assert.include(bot.texts()[0], 'Only waiting');
	assert.include(bot.texts()[0], '<code>tbq:7</code>');
});

test('unifies /incomplete with active downloads and the TorBox waiting queue', async () => {
	const bot = await startBot({ config: BOTH });
	bot.realDebrid.seedTorrent({ id: 'DONE', filename: 'Finished' });
	bot.realDebrid.seedTorrent({ id: 'RD1', filename: 'RD downloading', status: 'downloading', progress: 30 });
	bot.torbox.seedTorrent({ id: 9, name: 'TB cached' });
	bot.torbox.seedTorrent({ id: 10, name: 'TB downloading', download_state: 'downloading', download_finished: false, download_present: false, progress: 0.5 });
	bot.torbox.seedQueued({ id: 7, name: 'TB waiting' });

	await bot.sendText('/incomplete');

	const listing = bot.texts()[0];
	assert.include(listing, 'Torrents incompletos (3)');
	assert.include(listing, 'RD downloading');
	assert.include(listing, 'TB downloading');
	assert.include(listing, 'TB waiting');
	assert.include(listing, 'na fila do TorBox');

	await bot.pressButton('x:vw:i:1:tbq:7');
	assert.include(bot.texts().at(-1) ?? '', 'TB waiting');
	await bot.pressButton('tbr:i:1:tbq:7');
	assert.include(bot.texts().at(-1) ?? '', 'Ainda aguardando na fila do TorBox');
	assert.strictEqual(bot.torbox.requestsTo('GET', '/queued/getqueued').at(-1)?.query.get('bypass_cache'), 'true');
});

test('summarizes both accounts in /conta and keeps the healthy one when the other fails', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 1, name: 'active', download_state: 'downloading', download_finished: false, download_present: false });
	bot.torbox.seedQueued({ id: 2, name: 'queued' });

	await bot.sendText('/conta');
	const both = bot.texts().join('\n');
	assert.include(both, '👤 Conta Real-Debrid');
	assert.include(both, '🌐 Conta TorBox');
	assert.include(both, '⭐ Pro, expira em 01/06/2027');
	assert.include(both, 'Torrents ativos:</b> 1 (+ 1 na fila)');

	bot.torbox.failReads = { status: 401, code: 'BAD_TOKEN' };
	await bot.sendText('/conta');
	const degraded = bot.texts().at(-1) ?? '';
	assert.include(degraded, '👤 Conta Real-Debrid');
	assert.include(degraded, 'Não foi possível consultar TorBox');
});

test('/conta preserves the healthy Real-Debrid summary when TorBox answers success:true with null data', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.nextGetEnvelope = { status: 200, body: { success: true, error: null, detail: 'ok', data: null } };

	await bot.sendText('/conta');

	const summary = bot.texts().at(-1) ?? '';
	assert.include(summary, '👤 Conta Real-Debrid');
	assert.include(summary, 'Não foi possível consultar TorBox');
});

test('textual TorBox plan names are HTML-escaped in /conta', async () => {
	const bot = await startBot({ config: TORBOX_ONLY });
	bot.torbox.plan = 'Pro <Plus & Max>';

	await bot.sendText('/conta');

	assert.include(bot.texts()[0], 'Pro &lt;Plus &amp; Max&gt;');
});

test('generates per-file TorBox links (including file_id=0) without leaking the API key', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({
		id: 5,
		name: 'Show',
		files: [
			{ id: 0, name: 'pilot.mkv', size: 1024 },
			{ id: 1, name: 'finale.mkv', size: 2048 },
		],
	});

	await bot.sendText('/download tb:5');
	assert.include(bot.texts()[0], 'Como deseja baixar?');
	assert.include(bot.buttons().join(' '), 'tbf:x:1:5:1');
	await bot.pressButton('tbf:x:1:5:1', bot.lastMessageId());
	assert.include(bot.texts().at(-1) ?? '', 'pilot.mkv');
	await bot.pressButton('tbd:tb:5:0', bot.lastMessageId());
	const reply = bot.texts().at(-1) ?? '';
	assert.include(reply, 'https://cdn.torbox.example/5/0?expires=123');
	assert.notInclude(reply, 'tb-key');
});

test('g: buttons work for TorBox (g:tb:id), dual Real-Debrid (g:rd:id) and legacy Real-Debrid (g:id)', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 5, name: 'TB pack', files: [{ id: 0, name: 'episode.mkv', size: 100 }] });
	bot.realDebrid.seedTorrent({ id: 'A', filename: 'RD pack', links: ['https://real-debrid.com/d/1'] });

	await bot.pressButton('g:tb:5');
	assert.include(bot.texts().at(-1) ?? '', 'episode.mkv');

	await bot.pressButton('g:rd:A');
	assert.include(bot.texts().at(-1) ?? '', 'https://dl.example/');

	await bot.pressButton('g:A');
	assert.include(bot.texts().at(-1) ?? '', 'https://dl.example/');
});

test('paginates TorBox files and refreshes a torrent on demand with bypass_cache=true', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({
		id: 8,
		name: 'Big pack',
		download_state: 'downloading',
		download_finished: false,
		download_present: false,
		progress: 0.2,
		files: Array.from({ length: 10 }, (_, index) => ({ id: index, name: `file-${index}.bin`, size: 100 })),
	});

	await bot.sendText('/download tb:8');
	assert.include(bot.texts()[0], 'Como deseja baixar?');
	await bot.pressButton('tbf:x:1:8:1', bot.lastMessageId());
	assert.include(bot.texts().at(-1) ?? '', 'Arquivos 1/2:');
	assert.deepStrictEqual(bot.buttons().slice(-3), ['1/2=noop', '▶️=tbf:x:1:8:2', '🔄 Atualizar=tbr:x:1:tb:8']);

	const torrent = bot.torbox.torrents.get(8);
	if (torrent) torrent.progress = 0.9;
	await bot.pressButton('tbr:x:1:tb:8');
	assert.include(bot.texts().at(-1) ?? '', 'Progresso:</b> 90%');
	assert.strictEqual(bot.torbox.requestsTo('GET', '/torrents/myitem').at(-1)?.query.get('bypass_cache'), 'true');

	await bot.pressButton('tbf:x:1:8:2');
	assert.include(bot.texts().at(-1) ?? '', 'file-9.bin');
});

test('TorBox file picker keeps long and markup-heavy file names within Telegram HTML limits', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({
		id: 8,
		name: 'Long names',
		files: Array.from({ length: 10 }, (_, index) => ({ id: index, name: `${index}-<&>-${'x'.repeat(600)}.mkv`, size: 100 })),
	});

	await bot.sendText('/download tb:8');
	await bot.pressButton('tbf:x:1:8:1', bot.lastMessageId());
	const text = bot.texts().at(-1) ?? '';
	assert.isBelow(text.length, 4096);
	assert.include(text, '…');
	assert.include(bot.buttons()[0], '…');
});

test('TorBox button deletion warns about the whole package and queued entries use controlqueued', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 11, name: 'Whole pack' });
	bot.torbox.seedQueued({ id: 11, name: 'Queued pack' });

	await bot.pressButton('x:rm:t:1:tb:11');
	assert.include(bot.texts().at(-1) ?? '', 'O pacote inteiro (todos os arquivos) será apagado');
	await bot.pressButton('x:ry:t:1:tb:11', bot.lastMessageId());
	assert.strictEqual(bot.torbox.torrents.has(11), false);
	assert.strictEqual(bot.torbox.queued.has(11), true, 'active deletion must not touch the queued namespace');
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 1);

	await bot.pressButton('x:rm:i:1:tbq:11');
	assert.include(bot.texts().at(-1) ?? '', 'Remover este item da fila do TorBox?');
	await bot.pressButton('x:ry:i:1:tbq:11', bot.lastMessageId());
	assert.strictEqual(bot.torbox.queued.has(11), false);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/queued/controlqueued').length, 1);
});

test('confirming removal of a queued TorBox entry never deletes an active torrent with the same numeric id', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 7, name: 'Active 7' });
	bot.torbox.seedQueued({ id: 7, name: 'Queued 7' });

	await bot.pressButton('x:rm:i:1:tbq:7');
	assert.include(bot.texts().at(-1) ?? '', 'Remover este item da fila do TorBox?');

	bot.torbox.queued.delete(7);
	await bot.pressButton('x:ry:i:1:tbq:7', bot.lastMessageId());

	assert.strictEqual(bot.torbox.torrents.has(7), true, 'active torrent must never be deleted by a queued confirmation');
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/queued/controlqueued').length, 0);
	assert.include(bot.telegramCalls.at(-1)?.payload.text as string, 'Este item não existe mais.');
});

test('confirming removal of an active TorBox entry never cancels a queued entry with the same id', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 7, name: 'Active 7' });
	bot.torbox.seedQueued({ id: 7, name: 'Queued 7' });

	await bot.pressButton('x:rm:t:1:tb:7');
	bot.torbox.torrents.delete(7);
	await bot.pressButton('x:ry:t:1:tb:7', bot.lastMessageId());

	assert.strictEqual(bot.torbox.queued.has(7), true);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/queued/controlqueued').length, 0);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);
});

test('duplicate individual TorBox deletion with a cached listing revalidates fresh and never repeats controltorrent', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 7, name: 'Delete once' });
	await bot.sendText('/status_torrent');
	const listingId = bot.lastMessageId();

	await bot.pressButton('x:rm:t:1:tb:7', listingId);
	const confirmId = bot.lastMessageId();
	const staleConfirm = structuredClone(bot.messages.get(confirmId));
	assert.isDefined(staleConfirm);

	// Simulate TorBox's mylist still serving the deleted item from its 10-minute cache.
	bot.torbox.staleListSnapshot = [...bot.torbox.torrents.values()];

	await bot.pressButtonSnapshot('x:ry:t:1:tb:7', staleConfirm);
	await bot.pressButtonSnapshot('x:ry:t:1:tb:7', staleConfirm);

	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 1);
	assert.strictEqual(bot.torbox.torrents.has(7), false);
});

test('cancelling an individual deletion consumes its prompt so a delayed confirm snapshot never deletes the item', async () => {
	for (const provider of ['rd', 'tb'] as const) {
		const bot = await startBot({ config: BOTH });
		if (provider === 'rd') bot.realDebrid.seedTorrent({ id: 'A', filename: 'Keep RD' });
		else bot.torbox.seedTorrent({ id: 7, name: 'Keep TB' });
		await bot.sendText('/status_torrent');
		const listingId = bot.lastMessageId();

		const ref = provider === 'rd' ? 'rd:A' : 'tb:7';
		await bot.pressButton(`x:rm:t:1:${ref}`, listingId);
		const confirmId = bot.lastMessageId();
		const staleConfirm = structuredClone(bot.messages.get(confirmId));
		assert.isDefined(staleConfirm);

		await bot.pressButton('x:cx', confirmId);
		assert.include(bot.texts().at(-1) ?? '', 'Exclusão cancelada');
		assert.deepStrictEqual(bot.buttons(), [], 'cancelled confirmation must never regain buttons');

		await bot.pressButtonSnapshot(`x:ry:t:1:${ref}`, staleConfirm);

		assert.strictEqual(provider === 'rd' ? bot.realDebrid.torrents.has('A') : bot.torbox.torrents.has(7), true);
		assert.strictEqual(bot.realDebrid.requestsTo('DELETE', '/torrents/delete').length, 0);
		assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);
	}
});

test('plain ids still target Real-Debrid when both exist, and TorBox when alone', async () => {
	const dual = await startBot({ config: BOTH });
	dual.realDebrid.seedTorrent({ id: '77', filename: 'RD 77', links: ['https://real-debrid.com/d/77'] });
	dual.torbox.seedTorrent({ id: 77, name: 'TB 77', files: [{ id: 0, name: 'tb.mkv' }] });

	await dual.sendText('/download 77');
	assert.include(dual.texts()[0], 'Links de download');
	assert.strictEqual(dual.torbox.requestsTo('GET', '/torrents/requestdl').length, 0);

	await dual.sendText('/delete_torrent tb:77');
	assert.strictEqual(dual.torbox.torrents.has(77), false);
	assert.strictEqual(dual.realDebrid.torrents.has('77'), true);

	const single = await startBot({ config: TORBOX_ONLY });
	single.torbox.seedTorrent({ id: 77, name: 'TB 77', files: [{ id: 0, name: 'tb.mkv' }] });
	await single.sendText('/download 77');
	assert.include(single.texts()[0], 'tb.mkv');
	await single.sendText('/delete_torrent 77');
	assert.strictEqual(single.torbox.torrents.has(77), false);
});

test('searches both libraries literally and uses AI across both only when every provider read succeeds', async () => {
	const calls: DecisionInputs[] = [];
	const ai: DecisionModelRunner = {
		run: (_model, inputs) => {
			calls.push(inputs);
			const entries = Object.entries(inputs.questions);
			const answers = Object.fromEntries(entries.map(([id, question]) => [id, { noul: /Oppenheimer|Barbie/.test(question.instructions) ? 0.9 : 0.01 }]));
			return Promise.resolve({ answers });
		},
	};
	const bot = await startBot({ config: BOTH, ai });
	bot.realDebrid.seedTorrent({ id: 'RD1', filename: 'Oppenheimer.2023.2160p' });
	bot.torbox.seedTorrent({ id: 3, name: 'Barbie.2023.1080p' });

	await bot.sendText('barbie');
	assert.strictEqual(calls.length, 0, 'literal match on TorBox must not call AI');

	await bot.sendText('filmes de 2023');
	assert.strictEqual(calls.length, 1);
	const asked = Object.values(calls[0].questions).map((question) => question.instructions);
	assert.include(asked, 'Oppenheimer.2023.2160p');
	assert.include(asked, 'Barbie.2023.1080p');
	assert.include(bot.texts().join('\n'), 'sugestões da IA');
	assert.include(bot.texts().join('\n'), 'tb:3');
	assert.include(bot.texts().join('\n'), 'rd:RD1');

	bot.torbox.failReads = { status: 500, code: 'DATABASE_ERROR' };
	await bot.sendText('filmes de 2024');
	assert.strictEqual(calls.length, 1, 'must not send AI suggestions from an incomplete library');
	assert.include(bot.texts().at(-1) ?? '', 'Não foi possível consultar TorBox');
});

test('suggests matching copies from both providers using a single model answer for their title', async () => {
	const calls: DecisionInputs[] = [];
	const ai: DecisionModelRunner = {
		run: (_model, inputs) => {
			calls.push(inputs);
			const match = Object.entries(inputs.questions).find(([, question]) => question.instructions === 'Donkey Kong Bananza');
			return Promise.resolve({ answers: match ? { [match[0]]: { noul: 0.91 } } : {} });
		},
	};
	const bot = await startBot({ config: BOTH, ai });
	bot.realDebrid.seedTorrent({ id: 'RD1', filename: 'Donkey Kong Bananza' });
	bot.torbox.seedTorrent({ id: 3, name: 'Donkey Kong Bananza' });

	await bot.sendText('Monkey');

	assert.lengthOf(calls, 1);
	assert.lengthOf(Object.keys(calls[0].questions), 1);
	assert.include(bot.texts()[1], 'Torrents sugeridos (2)');
	assert.include(bot.texts()[1], 'rd:RD1');
	assert.include(bot.texts()[1], 'tb:3');
	const actions = bot.buttons().join('\n');
	assert.include(actions, '=x:rm:t:1:rd:RD1');
	assert.include(actions, '=x:rm:t:1:tb:3');
});

test('a literal search renders the first page from the fetched results without querying providers twice', async () => {
	const bot = await startBot({ config: BOTH });
	for (let index = 0; index < 12; index++) bot.realDebrid.seedTorrent({ id: `Z${index}`, filename: `Zelda ${index}` });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB' });

	await bot.sendText('zelda');

	assert.strictEqual(bot.realDebrid.requestsTo('GET', '/torrents').length, 1);
	assert.strictEqual(bot.torbox.requestsTo('GET', '/torrents/mylist').length, 1);
	assert.include(bot.texts().at(-1) ?? '', 'Página 1 de 2');

	await bot.pressButton('p:st:2:zelda');
	assert.strictEqual(bot.realDebrid.requestsTo('GET', '/torrents').length, 2);
});

test('listings and TorBox picker stay within 4096 chars under heavy HTML entity expansion', async () => {
	const bot = await startBot({ config: BOTH });
	for (let index = 0; index < 10; index++) bot.realDebrid.seedTorrent({ id: `A${index}`, filename: `${index}-${'&<>'.repeat(120)}` });
	bot.torbox.seedTorrent({
		id: 9,
		name: '&'.repeat(200),
		files: Array.from({ length: 8 }, (_, index) => ({ id: index, name: `${index}-${'&'.repeat(200)}`, size: 10 })),
	});

	await bot.sendText('/status_torrent');
	await bot.sendText('/download tb:9');

	for (const text of bot.texts()) assert.isBelow(text.length, 4096);
});

test('compact listing of ten active torrents with speed, seeders and long ids fits 4096 chars', async () => {
	const bot = await startBot();
	for (let index = 0; index < 10; index++) {
		bot.realDebrid.seedTorrent({
			id: `${10_000_000 + index}`,
			filename: '&'.repeat(100),
			status: 'downloading',
			progress: 45,
			speed: 10 * 1024 * 1024,
			seeders: 123,
		});
	}

	await bot.sendText('/status_torrent');

	assert.strictEqual(bot.texts().length, 1);
	assert.isAtMost(bot.texts()[0].length, 4096);
	assert.include(bot.texts()[0], '…');
});

test.each([
	{ kind: 't', command: '/status_torrent', search: '', failing: 'tb', count: 11 },
	{ kind: 't', command: '/status_torrent', search: '', failing: 'rd', count: 11 },
	{ kind: 'i', command: '/incomplete', search: '', failing: 'tb', count: 11 },
	{ kind: 'i', command: '/incomplete', search: '', failing: 'rd', count: 11 },
	{ kind: 'st', command: 'zelda', search: 'zelda', failing: 'tb', count: 11 },
	{ kind: 'st', command: 'zelda', search: 'zelda', failing: 'rd', count: 11 },
] as const)(
	'clamps to the last available page and keeps healthy results when $failing fails on page 2 of $kind',
	async ({ kind, command, search, failing, count }) => {
		const bot = await startBot({ config: BOTH });
		const healthy = failing === 'tb' ? 'rd' : 'tb';
		for (let index = 0; index < count; index++) {
			const owner = index === count - 1 ? healthy : failing;
			if (owner === 'rd') bot.realDebrid.seedTorrent({ id: `A${index}`, filename: `zelda item ${index}`, status: 'downloading' });
			else
				bot.torbox.seedTorrent({
					id: index + 1,
					name: `zelda item ${index}`,
					download_state: 'downloading',
					download_finished: false,
					download_present: false,
				});
		}

		await bot.sendText(command);
		const querySuffix = kind === 'st' ? `:${search}` : '';
		await bot.pressButton(`p:${kind}:2${querySuffix}`);
		assert.include(bot.texts().at(-1) ?? '', 'Página 2 de 2');

		if (failing === 'tb') bot.torbox.failReads = { status: 503, code: 'NO_SERVERS_AVAILABLE_ERROR' };
		else bot.realDebrid.failListTorrents = true;
		await bot.pressButton(`r:${kind}:2${querySuffix}`);

		const refreshed = bot.texts().at(-1) ?? '';
		assert.include(refreshed, '(1)');
		assert.include(refreshed, 'zelda item 10');
		assert.include(refreshed, 'Não foi possível consultar');
		assert.notInclude(refreshed, 'Não foi possível carregar a listagem');
	},
);

test('partial TorBox failures from malformed account plan or torrent name still preserve Real-Debrid data', async () => {
	const accountBot = await startBot({ config: BOTH });
	accountBot.torbox.nextGetEnvelope = { status: 200, body: { success: true, data: { plan: {} } } };
	await accountBot.sendText('/conta');
	assert.include(accountBot.texts().at(-1) ?? '', '👤 Conta Real-Debrid');
	assert.include(accountBot.texts().at(-1) ?? '', 'Não foi possível consultar TorBox');

	const searchBot = await startBot({ config: BOTH });
	searchBot.realDebrid.seedTorrent({ id: 'RD1', filename: 'Zelda RD' });
	searchBot.torbox.nextGetEnvelope = { status: 200, body: { success: true, data: [{ id: 1, name: 42 }] } };
	await searchBot.sendText('zelda');
	assert.include(searchBot.texts().join('\n'), 'Zelda RD');
	assert.include(searchBot.texts().join('\n'), 'Não foi possível consultar TorBox');
});

test('offers Compactado (ZIP) and Expandido when downloading a multi-file TorBox item from search, keeping both modes usable', async () => {
	const bot = await startBot({ config: BOTH });
	const files = Array.from({ length: 14 }, (_, index) => ({ id: index, name: `Mewgenics/switch/part-${index}.nsp`, size: 1024 }));
	bot.torbox.seedTorrent({ id: 181305532, name: 'Mewgenics (port from NSW2 - Ounce2NX) for Nintendo Switch [NSP]', size: 5_518_000_000, files });

	await bot.sendText('mewgenics');
	const searchMessageId = bot.lastMessageId();
	await bot.pressButton('x:dl:st:1:tb:181305532:mewgenics', searchMessageId);

	const menuText = bot.texts().at(-1) ?? '';
	assert.include(menuText, 'Como deseja baixar?');
	assert.include(menuText, '📦 Arquivos:</b> 14');
	assert.notInclude(menuText, 'Arquivos 1/2:');
	assert.deepStrictEqual(bot.buttons(), [
		'🗜️ Compactado (ZIP)=tbz:181305532',
		'📄 Expandido=tbf:st:1:181305532:1:mewgenics',
		'↩️ Voltar à lista=p:st:1:mewgenics',
	]);

	await bot.pressButton('tbz:181305532', searchMessageId);
	const zipReply = bot.texts().at(-1) ?? '';
	assert.include(zipReply, 'ZIP');
	assert.include(
		zipReply,
		'<a href="https://cdn.torbox.example/181305532/pack.zip?token=tb-key&amp;expires=123">https://cdn.torbox.example/181305532/pack.zip?expires=123</a>',
	);
	assert.strictEqual(zipReply.match(/tb-key/g)?.length, 1, 'the token must appear only inside the clickable href, never in visible text');
	assert.isTrue(bot.telegramCalls.at(-1)?.method === 'answerCallbackQuery');

	const zipRequests = bot.torbox.requestsTo('GET', '/torrents/requestdl');
	assert.strictEqual(zipRequests.length, 1);
	assert.strictEqual(zipRequests[0].query.get('zip_link'), 'true');
	assert.isNull(zipRequests[0].query.get('file_id'));
	assert.strictEqual(bot.torbox.requestsTo('GET', '/torrents/myitem').at(-1)?.query.get('bypass_cache'), 'true');

	await bot.pressButton('tbf:st:1:181305532:1:mewgenics', searchMessageId);
	const expandedText = bot.texts().at(-1) ?? '';
	assert.include(expandedText, 'Arquivos 1/2:');
	assert.include(expandedText, 'part-0.nsp');
	assert.include(bot.buttons().join(' '), 'tbz:181305532');

	await bot.pressButton('tbd:tb:181305532:0', searchMessageId);
	assert.include(bot.texts().at(-1) ?? '', 'https://cdn.torbox.example/181305532/0?expires=123');
});

test('offers ZIP link in expanded detail screen and blocks zip_link before the torrent is ready', async () => {
	const bot = await startBot({ config: TORBOX_ONLY });
	bot.torbox.seedTorrent({
		id: 20,
		name: 'Still downloading pack',
		download_state: 'downloading',
		download_finished: false,
		download_present: false,
		progress: 0.4,
		files: [
			{ id: 0, name: 'a.nsp', size: 100 },
			{ id: 1, name: 'b.nsp', size: 200 },
		],
	});

	await bot.sendText('/download tb:20');
	const menuMessageId = bot.lastMessageId();
	await bot.pressButton('tbz:20', menuMessageId);
	assert.include(bot.texts().at(-1) ?? '', 'ainda não terminou de baixar no TorBox');
	assert.strictEqual(bot.torbox.requestsTo('GET', '/torrents/requestdl').length, 0);

	const seeded = bot.torbox.torrents.get(20);
	if (!seeded) throw new Error('Expected seeded torrent 20');
	bot.torbox.seedTorrent({
		...seeded,
		name: seeded.name ?? 'Still downloading pack',
		download_state: 'cached',
		download_finished: true,
		download_present: true,
		progress: 1,
	});
	await bot.pressButton('tbf:x:1:20:1', menuMessageId);
	assert.include(bot.buttons(), '🗜️ Compactado (ZIP)=tbz:20');
	await bot.pressButton('tbz:20', menuMessageId);
	const zipReply = bot.texts().at(-1) ?? '';
	assert.include(
		zipReply,
		'<a href="https://cdn.torbox.example/20/pack.zip?token=tb-key&amp;expires=123">https://cdn.torbox.example/20/pack.zip?expires=123</a>',
	);
	assert.strictEqual(zipReply.match(/tb-key/g)?.length, 1, 'the token must appear only inside the clickable href, never in visible text');
});

test('rejects tbz: buttons on Real-Debrid-only installs without calling TorBox', async () => {
	const bot = await startBot();
	await bot.pressButton('tbz:5');

	assert.include(bot.texts().at(-1) ?? '', 'O provedor TorBox não está configurado');
	assert.strictEqual(bot.torbox.requests.length, 0);
	assert.strictEqual(bot.realDebrid.requests.length, 0);
});

test('Real-Debrid download actions keep direct unrestricted links without the TorBox mode menu when both providers exist', async () => {
	const bot = await startBot({ config: BOTH });
	bot.realDebrid.seedTorrent({ id: 'RD1', filename: 'Mewgenics RD pack', links: ['https://real-debrid.com/d/rd1'] });
	bot.torbox.seedTorrent({
		id: 77,
		name: 'Mewgenics TB pack',
		files: [
			{ id: 0, name: 'a.nsp', size: 100 },
			{ id: 1, name: 'b.nsp', size: 200 },
		],
	});

	await bot.sendText('mewgenics');
	const listingButtons = bot.buttons();
	const rdDownloadButton = listingButtons.find((button) => button.includes('x:dl:st:1:rd:RD1'));
	assert.isDefined(rdDownloadButton);

	await bot.pressButton('x:dl:st:1:rd:RD1', bot.lastMessageId());
	assert.include(bot.texts().at(-1) ?? '', 'Links de download');
	assert.include(bot.texts().at(-1) ?? '', 'https://dl.example/');
	assert.notInclude(bot.texts().at(-1) ?? '', 'Compactado');
	assert.notInclude(bot.texts().at(-1) ?? '', 'Como deseja baixar?');

	await bot.sendText('/download RD1');
	assert.include(bot.texts().at(-1) ?? '', 'Links de download');
	assert.include(bot.texts().at(-1) ?? '', 'https://dl.example/');

	await bot.pressButton('g:RD1', bot.lastMessageId());
	assert.include(bot.texts().at(-1) ?? '', 'https://dl.example/');
	assert.strictEqual(bot.torbox.requestsTo('GET', '/torrents/requestdl').length, 0);
});

test('file download button revalidates with bypass_cache=true so a freshly available file is not rejected by cache', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 10, name: 'Fresh file', files: [{ id: 0, name: 'new.mkv', size: 100 }] });

	await bot.sendText('/download tb:10');
	await bot.pressButton('tbd:tb:10:0');

	const myItemReads = bot.torbox.requestsTo('GET', '/torrents/myitem');
	assert.isTrue(myItemReads.length >= 2);
	assert.isTrue(myItemReads.every((request) => request.query.get('bypass_cache') === 'true'));
	assert.include(bot.texts().at(-1) ?? '', 'https://cdn.torbox.example/10/0');
});
