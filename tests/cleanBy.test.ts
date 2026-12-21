import type { Message } from 'grammy/types';
import { assert, test } from 'vitest';
import { LibraryService } from '@/services/LibraryService.ts';
import { TorBoxClient } from '@/torbox/TorBoxClient.ts';
import { startBot } from './support/botHarness.ts';
import { FakeTorBox } from './support/fakeTorBox.ts';

const BOTH = { torboxToken: 'tb-key' };
const TORBOX_ONLY = { realDebridToken: undefined, torboxToken: 'tb-key' };

function confirmCallback(bot: Awaited<ReturnType<typeof startBot>>): string {
	return (
		bot
			.buttons()
			.find((button) => button.startsWith('✅ Sim, deletar'))
			?.split('=')[1] ?? ''
	);
}

test('Real-Debrid-only /clean_by stays immediate and reports read failures instead of claiming 0 deleted', async () => {
	const bot = await startBot();
	bot.realDebrid.seedTorrent({ id: 'A', filename: 'Zelda' });
	bot.realDebrid.failListTorrents = true;

	await bot.sendText('/clean_by zelda');

	assert.include(bot.texts().at(-1) ?? '', 'Serviço indisponível');
	assert.notInclude(bot.texts().join('\n'), '0 torrent(s)');
});

test('TorBox-only /clean_by previews, cancels and confirms before deleting, ignoring the waiting queue', async () => {
	const bot = await startBot({ config: TORBOX_ONLY });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda BOTW' });
	bot.torbox.seedTorrent({ id: 2, name: 'Zelda TOTK' });
	bot.torbox.seedTorrent({ id: 3, name: 'Mario' });
	bot.torbox.seedQueued({ id: 4, name: 'Zelda queued' });

	await bot.sendText('/clean_by zelda');
	assert.include(bot.texts()[0], 'Prévia da limpeza');
	assert.include(bot.texts()[0], 'Confirmar a exclusão de 2 torrent(s)');
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0, 'preview must not delete');

	await bot.pressButton('cby:no', bot.lastMessageId());
	assert.strictEqual(bot.torbox.torrents.size, 3);

	await bot.sendText('/clean_by zelda');
	const previewId = bot.lastMessageId();
	await bot.pressButton(confirmCallback(bot), previewId);
	assert.deepStrictEqual([...bot.torbox.torrents.keys()], [3]);
	assert.strictEqual(bot.torbox.queued.has(4), true, 'queued entries are never matched by /clean_by');
});

test('dual-provider /clean_by chooses the account and asks for a new confirmation when the list changes', async () => {
	const clock = 1_800_000_000_000;
	const bot = await startBot({ config: BOTH, now: () => clock });
	bot.realDebrid.seedTorrent({ id: 'RD1', filename: 'Zelda RD' });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB' });

	await bot.sendText('/clean_by zelda');
	const choiceId = bot.lastMessageId();
	assert.include(bot.texts()[0], 'Em qual conta?');

	await bot.pressButton('cby:both', choiceId);
	const previewId = bot.lastMessageId();
	assert.include(bot.texts().at(-1) ?? '', 'Confirmar a exclusão de 2 torrent(s)');
	const staleConfirm = confirmCallback(bot);

	bot.torbox.seedTorrent({ id: 2, name: 'Zelda TB 2' });
	await bot.pressButton(staleConfirm, previewId);

	assert.strictEqual(bot.realDebrid.torrents.has('RD1'), true, 'changed list must not delete anything on the first tap');
	assert.strictEqual(bot.torbox.torrents.size, 2);
	assert.include(bot.texts().at(-1) ?? '', 'A lista de torrents mudou desde a prévia anterior');
	assert.include(bot.texts().at(-1) ?? '', 'Confirmar a exclusão de 3 torrent(s)');

	const newPreviewId = bot.lastMessageId();
	await bot.pressButton(confirmCallback(bot), newPreviewId);

	assert.strictEqual(bot.realDebrid.torrents.has('RD1'), false);
	assert.deepStrictEqual([...bot.torbox.torrents.keys()], []);
	const summary = bot.texts().at(-1) ?? '';
	assert.include(summary, '3 torrent(s) com "zelda" no nome deletado(s)');
	assert.include(summary, 'Real-Debrid: 1');
	assert.include(summary, 'TorBox: 2');

	await bot.pressButton(confirmCallback(bot), newPreviewId);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 2);
});

test('single-account /clean_by only deletes the chosen account and reports partial failures', async () => {
	const bot = await startBot({ config: BOTH });
	bot.realDebrid.seedTorrent({ id: 'RD1', filename: 'Zelda RD' });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB1' });
	bot.torbox.seedTorrent({ id: 2, name: 'Zelda TB2' });
	bot.torbox.refusesDeletion.add(2);

	await bot.sendText('/clean_by zelda');
	const choiceId = bot.lastMessageId();
	await bot.pressButton('cby:tb', choiceId);
	const previewId = bot.lastMessageId();
	await bot.pressButton(confirmCallback(bot), previewId);

	assert.strictEqual(bot.realDebrid.torrents.has('RD1'), true);
	assert.deepStrictEqual([...bot.torbox.torrents.keys()], [2]);
	assert.include(bot.texts().at(-1) ?? '', '1 torrent(s) com "zelda" no nome deletado(s)');
	assert.include(bot.texts().at(-1) ?? '', 'Zelda TB2 (<code>2</code>): TorBox: autenticação do TorBox recusada.');
});

test('/clean_by bypasses TorBox cache on both preview and confirmation and detects renames', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB' });
	bot.torbox.seedTorrent({ id: 2, name: 'Zelda TB 2' });

	await bot.sendText('/clean_by zelda');
	const choiceId = bot.lastMessageId();
	await bot.pressButton('cby:tb', choiceId);
	const previewId = bot.lastMessageId();

	const torrent = bot.torbox.torrents.get(1);
	if (torrent) torrent.name = 'Mario TB';
	await bot.pressButton(confirmCallback(bot), previewId);

	assert.strictEqual(bot.torbox.torrents.has(1), true);
	assert.include(bot.texts().at(-1) ?? '', 'A lista de torrents mudou desde a prévia');
	assert.include(bot.texts().at(-1) ?? '', 'Confirmar a exclusão de 1 torrent(s)');
	const listReads = bot.torbox.requestsTo('GET', '/torrents/mylist');
	assert.isTrue(listReads.length >= 2);
	assert.isTrue(listReads.every((request) => request.query.get('bypass_cache') === 'true'));
});

test('/clean_by signature is structural and cannot be forged with newlines/colons in torrent names', async () => {
	const bot = await startBot({ config: TORBOX_ONLY });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda A\ntb:2:Zelda B' });

	await bot.sendText('/clean_by zelda');
	const previewId = bot.lastMessageId();
	const confirm = confirmCallback(bot);

	const torrent = bot.torbox.torrents.get(1);
	if (torrent) torrent.name = 'Zelda A';
	bot.torbox.seedTorrent({ id: 2, name: 'Zelda B' });
	await bot.pressButton(confirm, previewId);

	assert.strictEqual(bot.torbox.torrents.size, 2, 'an item added via delimiter collision must not be deleted');
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);
	assert.include(bot.texts().at(-1) ?? '', 'A lista de torrents mudou desde a prévia anterior');
});

test('a failed /clean_by revalidation offers retry on a new message without deleting', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB' });

	await bot.sendText('/clean_by zelda');
	const choiceId = bot.lastMessageId();
	await bot.pressButton('cby:tb', choiceId);
	const previewId = bot.lastMessageId();
	const confirm = confirmCallback(bot);

	bot.torbox.failNextRead = { status: 503, code: 'NO_SERVERS_AVAILABLE_ERROR' };
	await bot.pressButton(confirm, previewId);

	assert.strictEqual(bot.torbox.torrents.has(1), true);
	assert.include(bot.texts().at(-1) ?? '', 'Não foi possível revalidar a lista agora');
	assert.deepStrictEqual(bot.buttons(), [`🔄 Tentar novamente=${confirm}`, '❌ Cancelar=cby:no']);

	await bot.pressButton(confirm, bot.lastMessageId());
	assert.strictEqual(bot.torbox.torrents.has(1), false);
	assert.include(bot.texts().at(-1) ?? '', '1 torrent(s) com "zelda" no nome deletado(s)');
});

test('two queued taps carrying the original /clean_by confirmation snapshot only delete once', async () => {
	const bot = await startBot({ config: TORBOX_ONLY });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB' });
	await bot.sendText('/clean_by zelda');
	const promptId = bot.lastMessageId();
	const confirm = confirmCallback(bot);
	const staleSnapshot = structuredClone(bot.messages.get(promptId)) as Message;

	await bot.pressButtonSnapshot(confirm, staleSnapshot);
	await bot.pressButtonSnapshot(confirm, staleSnapshot);

	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 1);
});

test('a duplicate tap of the old confirmation snapshot cannot trigger the retry screen after a transient failure', async () => {
	const bot = await startBot({ config: BOTH });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB' });

	await bot.sendText('/clean_by zelda');
	const choiceId = bot.lastMessageId();
	await bot.pressButton('cby:tb', choiceId);
	const previewId = bot.lastMessageId();
	const confirm = confirmCallback(bot);
	const staleSnapshot = structuredClone(bot.messages.get(previewId)) as Message;

	bot.torbox.failNextRead = { status: 503, code: 'NO_SERVERS_AVAILABLE_ERROR' };
	await bot.pressButtonSnapshot(confirm, staleSnapshot);
	assert.strictEqual(bot.torbox.torrents.has(1), true);

	await bot.pressButtonSnapshot(confirm, staleSnapshot);
	assert.strictEqual(bot.torbox.torrents.has(1), true);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);

	await bot.pressButton(confirm, bot.lastMessageId());
	assert.strictEqual(bot.torbox.torrents.has(1), false);
});

test('/clean_by refuses confirmations older than 15 minutes without deleting', async () => {
	let clock = 1_800_000_000_000;
	const bot = await startBot({ config: TORBOX_ONLY, now: () => clock });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB' });

	await bot.sendText('/clean_by zelda');
	const confirm = confirmCallback(bot);
	const previewId = bot.lastMessageId();
	clock += 16 * 60 * 1000;
	await bot.pressButton(confirm, previewId);

	assert.strictEqual(bot.torbox.torrents.has(1), true);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);
	assert.include(bot.texts().at(-1) ?? '', 'expirou (limite de 15 minutos)');
});

test('the 15-minute /clean_by deadline stays anchored to the original command across steps', async () => {
	let clock = 1_800_000_000_000;
	const bot = await startBot({ config: BOTH, now: () => clock });
	bot.torbox.seedTorrent({ id: 1, name: 'Zelda TB' });

	await bot.sendText('/clean_by zelda');
	const choiceId = bot.lastMessageId();
	clock += 13 * 60 * 1000;
	await bot.pressButton('cby:tb', choiceId);
	const previewId = bot.lastMessageId();
	const confirm = confirmCallback(bot);

	clock += 3 * 60 * 1000;
	await bot.pressButton(confirm, previewId);

	assert.strictEqual(bot.torbox.torrents.has(1), true);
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);
	assert.include(bot.texts().at(-1) ?? '', 'expirou (limite de 15 minutos)');
});

test('bulk deletion deadline includes time spent before deletions begin', async () => {
	const api = new FakeTorBox();
	api.seedTorrent({ id: 1, name: 'Zelda 1' });
	api.seedTorrent({ id: 2, name: 'Zelda 2' });
	let clock = 0;
	const client = new TorBoxClient({ token: 'fake-key', fetch: api.fetch, minIntervalMs: 0, sleep: () => Promise.resolve(), now: () => clock });
	const library = new LibraryService({ torbox: client }, { now: () => clock, bulkTimeBudgetMs: 10_000 });

	const preview = await library.previewBulkDelete('zelda', ['tb']);
	clock = 11_000;
	const result = await library.executeBulkDelete(preview, { deadline: 10_000 });

	assert.deepStrictEqual([result.interrupted, result.deleted.length, api.torrents.size], [true, 0, 2]);
});

test('/clean_by preview stays within 4096 chars under heavy HTML entity expansion', async () => {
	const bot = await startBot({ config: BOTH });
	for (let index = 0; index < 15; index++) bot.torbox.seedTorrent({ id: 100 + index, name: `Zelda ${'&'.repeat(200)}` });

	await bot.sendText('/clean_by zelda');

	for (const text of bot.texts()) assert.isBelow(text.length, 4096);
});

test('/clean_by never matches synthetic fallback names or hashes when the real name is unresolved', async () => {
	const bot = await startBot({ config: TORBOX_ONLY });
	// Simulate a magnet whose metadata has not resolved a name yet, and another matched only by hash.
	bot.torbox.torrents.set(42, { id: 42, hash: 'deadbeef' });
	bot.torbox.torrents.set(43, { id: 43, hash: 'zelda-hash' });

	await bot.sendText('/clean_by torrent');
	assert.include(bot.texts()[0], 'Nenhum torrent encontrado');
	await bot.sendText('/clean_by zelda');
	assert.include(bot.texts().at(-1) ?? '', 'Nenhum torrent encontrado');
	assert.strictEqual(bot.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);
	assert.strictEqual(bot.torbox.torrents.size, 2);
});

test('revalidated /clean_by preview with a divergence warning stays within 4096 chars', async () => {
	const bot = await startBot({ config: BOTH });
	for (let index = 0; index < 15; index++) bot.torbox.seedTorrent({ id: 100_000_000 + index, name: `Zelda ${'&'.repeat(100)}` });

	await bot.sendText('/clean_by zelda');
	const choiceId = bot.lastMessageId();
	await bot.pressButton('cby:tb', choiceId);
	const previewId = bot.lastMessageId();

	bot.torbox.seedTorrent({ id: 200_000_000, name: `Zelda ${'&'.repeat(100)}` });
	await bot.pressButton(confirmCallback(bot), previewId);

	assert.strictEqual(bot.torbox.torrents.size, 16);
	assert.include(bot.texts().at(-1) ?? '', 'A lista de torrents mudou desde a prévia anterior');
	for (const text of bot.texts()) assert.isBelow(text.length, 4096);
});
