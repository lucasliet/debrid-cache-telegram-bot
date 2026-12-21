import type { Message } from 'grammy/types';
import { assert, test, vi } from 'vitest';
import { TorBoxIngestionService } from '@/services/TorBoxIngestionService.ts';
import { TorBoxClient } from '@/torbox/TorBoxClient.ts';
import { startBot } from './support/botHarness.ts';
import { torrentFile } from './support/fakeRealDebrid.ts';
import { FakeTorBox } from './support/fakeTorBox.ts';

const BOTH = { torboxToken: 'tb-key' };
const TORBOX_ONLY = { realDebridToken: undefined, torboxToken: 'tb-key' };
const MAGNET = 'magnet:?xt=urn:btih:abc&dn=Pack';

function lastMessageId(bot: Awaited<ReturnType<typeof startBot>>): number {
	return bot.lastMessageId();
}

test('asks for a destination when both providers are configured without calling either yet', async () => {
	const bot = await startBot({ config: BOTH });
	await bot.sendText(MAGNET);

	assert.include(bot.texts()[0], 'Para onde enviar este torrent?');
	assert.deepStrictEqual(bot.buttons(), ['📥 Real-Debrid=dest:rd', '🌐 TorBox=dest:tb', '🔀 Ambos=dest:both', '❌ Cancelar=dest:no']);
	assert.strictEqual(bot.realDebrid.requests.length, 0);
	assert.strictEqual(bot.torbox.requests.length, 0);
});

test('routes the choice to Real-Debrid only, keeping per-file ROM expansion', async () => {
	const bot = await startBot({ config: BOTH });
	bot.realDebrid.filesOfNextTorrents = [torrentFile(1, '/A.nsp'), torrentFile(2, '/B.nsp')];
	await bot.sendText(MAGNET);

	await bot.pressButton('dest:rd', lastMessageId(bot));

	assert.deepStrictEqual(bot.realDebrid.torrents.size, 2);
	assert.deepStrictEqual(bot.torbox.torrents.size, 0);
	assert.include(bot.texts().join('\n'), 'Todos os 2 arquivo(s) foram adicionados');
	assert.include(bot.texts().join('\n'), 'Real-Debrid');
});

test('routes the choice to TorBox only as a single package with allow_zip=false and account seed', async () => {
	const bot = await startBot({ config: BOTH });
	await bot.sendText(MAGNET);

	await bot.pressButton('dest:tb', lastMessageId(bot));

	assert.deepStrictEqual(bot.realDebrid.torrents.size, 0);
	assert.deepStrictEqual(bot.torbox.torrents.size, 1);
	const [create] = bot.torbox.requestsTo('POST', '/torrents/createtorrent');
	assert.strictEqual(create.form?.get('allow_zip'), 'false');
	assert.isNull(create.form?.get('seed'));
	assert.include(bot.texts().join('\n'), 'Torrent adicionado ao TorBox (pacote único)');
});

test('Ambos downloads a .torrent file from Telegram once and adds it to both providers', async () => {
	const bot = await startBot({ config: BOTH, externalFetch: () => Promise.resolve(new Response('torrent-bytes')) });
	await bot.sendDocument('Games.torrent');

	assert.deepStrictEqual(bot.externalRequests.length, 0, 'must not download the file before a destination is chosen');
	await bot.pressButton('dest:both', lastMessageId(bot));

	assert.deepStrictEqual(
		bot.externalRequests.map((request) => request.url),
		['https://api.telegram.org/file/bot123:test-token/documents/file.torrent'],
	);
	assert.strictEqual(bot.realDebrid.requestsTo('PUT', '/torrents/addTorrent').length, 1);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/createtorrent').length, 1);
	assert.include(bot.texts().join('\n'), 'Real-Debrid');
	assert.include(bot.texts().join('\n'), 'TorBox:</b> ✅ Processamento concluído.');
});

test('Ambos keeps TorBox result when Real-Debrid fails, and vice versa', async () => {
	const rdFails = await startBot({ config: BOTH });
	rdFails.realDebrid.filesOfNextTorrents = [torrentFile(1, '/Movie.mkv')];
	rdFails.realDebrid.refusesSelection.add('T1');
	await rdFails.sendText(MAGNET);
	await rdFails.pressButton('dest:both', lastMessageId(rdFails));

	assert.strictEqual(rdFails.torbox.torrents.size, 1, 'TorBox must still succeed when Real-Debrid fails');
	assert.include(rdFails.texts().join('\n'), 'Real-Debrid:</b> ❌ Valor de parâmetro inválido');
	assert.include(rdFails.texts().join('\n'), 'Torrent adicionado ao TorBox');

	const tbFails = await startBot({ config: BOTH });
	tbFails.realDebrid.filesOfNextTorrents = [torrentFile(1, '/Movie.mkv')];
	tbFails.torbox.failNextWrite = { status: 429, code: 'ACTIVE_LIMIT' };
	await tbFails.sendText(MAGNET);
	await tbFails.pressButton('dest:both', lastMessageId(tbFails));

	assert.strictEqual(tbFails.realDebrid.torrents.size, 1, 'Real-Debrid must still succeed when TorBox fails');
	assert.include(tbFails.texts().join('\n'), 'TorBox:</b> ❌ TorBox: limite de downloads ativos atingido.');
	assert.include(tbFails.texts().join('\n'), 'Torrent adicionado');
});

test('rejects an expired destination prompt (15 minutes) without calling any provider', async () => {
	let clock = 1_800_000_000_000;
	const bot = await startBot({ config: BOTH, now: () => clock });
	await bot.sendText(MAGNET);
	const promptId = lastMessageId(bot);

	clock += 16 * 60 * 1000;
	await bot.pressButton('dest:both', promptId);

	assert.strictEqual(bot.realDebrid.requests.length, 0);
	assert.strictEqual(bot.torbox.requests.length, 0);
	assert.include(bot.texts().at(-1) ?? '', 'expirou (limite de 15 minutos)');
});

test('a repeated tap on a consumed prompt never adds the torrent twice', async () => {
	const bot = await startBot({ config: BOTH });
	await bot.sendText(MAGNET);
	const promptId = lastMessageId(bot);

	await bot.pressButton('dest:tb', promptId);
	const callsAfterFirst = bot.torbox.requestsTo('POST', '/torrents/createtorrent').length;
	await bot.pressButton('dest:tb', promptId);

	assert.strictEqual(callsAfterFirst, 1);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/createtorrent').length, 1);
	assert.strictEqual(bot.torbox.torrents.size, 1);
});

test('cancelling the destination prompt adds nothing', async () => {
	const bot = await startBot({ config: BOTH });
	await bot.sendText(MAGNET);
	await bot.pressButton('dest:no', lastMessageId(bot));

	assert.strictEqual(bot.realDebrid.requests.length, 0);
	assert.strictEqual(bot.torbox.requests.length, 0);
	assert.include(bot.texts().at(-1) ?? '', 'Envio cancelado');
});

test('TorBox-only install adds magnets and .torrent files directly without prompting or touching Real-Debrid', async () => {
	const bot = await startBot({ config: TORBOX_ONLY, externalFetch: () => Promise.resolve(new Response('torrent-bytes')) });
	await bot.sendText(MAGNET);
	await bot.sendDocument('Game.torrent');

	assert.strictEqual(bot.torbox.torrents.size, 2);
	assert.strictEqual(bot.realDebrid.requests.length, 0);
	assert.notInclude(bot.texts().join('\n'), 'Para onde enviar');
});

test('reports a TorBox torrent that was queued instead of started', async () => {
	const bot = await startBot({ config: TORBOX_ONLY });
	bot.torbox.queueOnCreate = true;

	await bot.sendText(MAGNET);

	assert.strictEqual(bot.torbox.queued.size, 1);
	assert.include(bot.texts().at(-1) ?? '', 'Torrent na fila do TorBox');
	assert.deepStrictEqual(bot.buttons(), ['🔄 Acompanhar fila=x:vw:i:1:tbq:1', '🗑️ Remover=x:rm:i:1:tbq:1']);
});

test('reports a cached TorBox torrent ready to pick files from', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.cachedOnCreate = true;
	bot.torbox.filesOfNextTorrents = [{ id: 0, name: 'Game.iso', size: 2048 }];
	await bot.sendText(MAGNET);

	await bot.pressButton('dest:tb', lastMessageId(bot));

	assert.include(bot.texts().at(-2) ?? '', 'Já disponível no cache do TorBox!');
	assert.deepStrictEqual(bot.buttons(-2), ['⬇️ Baixar=g:tb:1', '🗑️ Remover=x:rm:t:1:tb:1']);
});

test('TorBoxIngestionService keeps a successful creation when the read-back fails', async () => {
	const api = new FakeTorBox();
	let calls = 0;
	const client = new TorBoxClient({
		token: 'fake-key',
		minIntervalMs: 0,
		sleep: () => Promise.resolve(),
		fetch: async (input, init) => {
			calls++;
			if (calls > 1) throw new Error('network down');
			return api.fetch(input, init);
		},
	});

	const result = await new TorBoxIngestionService(client).ingest({ kind: 'magnet', magnet: MAGNET });
	assert.strictEqual(result.kind, 'active');
	assert.strictEqual(result.torrent.id, '1');
	assert.strictEqual(api.torrents.size, 1);
});

test('two queued taps carrying the original destination prompt snapshot only ingest once', async () => {
	const bot = await startBot({ config: BOTH });
	await bot.sendText(MAGNET);
	const promptId = lastMessageId(bot);
	const staleSnapshot = structuredClone(bot.messages.get(promptId)) as Message;

	await bot.pressButtonSnapshot('dest:tb', staleSnapshot);
	await bot.pressButtonSnapshot('dest:tb', staleSnapshot);

	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/createtorrent').length, 1);
	assert.strictEqual(bot.torbox.torrents.size, 1);
});

test('a Telegram failure while answering the callback does not stop dual-provider ingestion', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const bot = await startBot({ config: BOTH });
		bot.realDebrid.filesOfNextTorrents = [torrentFile(1, '/Movie.mkv')];
		await bot.sendText(MAGNET);
		const promptId = lastMessageId(bot);
		bot.failTelegramMethods.add('answerCallbackQuery');

		await bot.pressButton('dest:both', promptId);

		assert.strictEqual(bot.realDebrid.torrents.size, 1);
		assert.strictEqual(bot.torbox.torrents.size, 1);
		assert.include(bot.texts().join('\n'), 'TorBox:</b> ✅ Processamento concluído.');
	} finally {
		warn.mockRestore();
	}
});

test('a Telegram failure editing the prompt text after claiming does not stop Ambos ingestion', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		const bot = await startBot({ config: BOTH });
		bot.realDebrid.filesOfNextTorrents = [torrentFile(1, '/Movie.mkv')];
		await bot.sendText(MAGNET);
		const promptId = lastMessageId(bot);
		bot.failTelegramMethods.add('editMessageText');

		await bot.pressButton('dest:both', promptId);

		assert.strictEqual(bot.realDebrid.torrents.size, 1);
		assert.strictEqual(bot.torbox.torrents.size, 1);
	} finally {
		warn.mockRestore();
		errorLog.mockRestore();
	}
});

test('recovers through read-back when creation succeeds with valid id but malformed optional details.files', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		let reads = 0;
		const client = new TorBoxClient({
			token: 'fake-key',
			minIntervalMs: 0,
			sleep: () => Promise.resolve(),
			fetch: async (input, init) => {
				const request = new Request(input, init);
				if (new URL(request.url).pathname.endsWith('/createtorrent')) {
					return Response.json({
						success: true,
						data: { torrent_id: 42, details: { id: 42, name: 'New item', files: [{ id: 'invalid', name: 'a' }] } },
					});
				}
				reads++;
				return Response.json({ success: true, data: { id: 42, name: 'New item', download_state: 'downloading', files: [{ id: 0, name: 'a' }] } });
			},
		});

		const result = await new TorBoxIngestionService(client).ingest({ kind: 'magnet', magnet: MAGNET });

		assert.strictEqual(reads, 1);
		assert.strictEqual(result.torrent.id, '42');
		assert.strictEqual(result.torrent.name, 'New item');
	} finally {
		warn.mockRestore();
	}
});

test('preserves confirmed active and queued creations when optional hash has an incompatible type', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		for (const queued of [false, true]) {
			const client = new TorBoxClient({
				token: 'fake-key',
				minIntervalMs: 0,
				sleep: () => Promise.resolve(),
				fetch: async (input) => {
					const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
					if (path.endsWith('/createtorrent')) {
						return Response.json({ success: true, data: queued ? { queued_id: 3, hash: 42 } : { torrent_id: 42, hash: 42 } });
					}
					return Response.json({ success: true, data: { id: 42, name: 'Recovered', download_state: 'downloading' } });
				},
			});

			const result = await new TorBoxIngestionService(client).ingest({ kind: 'magnet', magnet: MAGNET });
			assert.strictEqual(result.kind, queued ? 'queued' : 'active');
			assert.strictEqual(result.torrent.id, queued ? '3' : '42');
		}
	} finally {
		warn.mockRestore();
	}
});

test('treats creation torrent_id as authoritative when details carries a different id and read-back fails', async () => {
	const api = new FakeTorBox();
	api.seedTorrent({ id: 7, name: 'Other existing torrent' });
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const client = new TorBoxClient({
			token: 'fake-key',
			minIntervalMs: 0,
			sleep: () => Promise.resolve(),
			fetch: async (input, init) => {
				const request = new Request(input, init);
				if (new URL(request.url).pathname.endsWith('/createtorrent')) {
					return Response.json({ success: true, data: { torrent_id: 42, details: { id: 7, name: 'Wrong details', download_finished: true } } });
				}
				throw new Error('read-back unavailable');
			},
		});

		const result = await new TorBoxIngestionService(client).ingest({ kind: 'magnet', magnet: MAGNET });

		assert.strictEqual(result.kind, 'active');
		assert.strictEqual(result.torrent.id, '42', 'must never point actions at a different existing torrent');
	} finally {
		warn.mockRestore();
	}
});
