'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { RecordingDeletions } = require('../lib/recording-deletions');
const { RecordingJournal } = require('../lib/recording-journal');
const { openRecordingFile } = require('../common/lib/recording-path');
const { stateFixture } = require('./helpers/state');

describe('durable recording deletion', function () {
	let fixture, store, deletions, file, program;
	beforeEach(function () {
		fixture = stateFixture();
		store = fixture.open();
		deletions = new RecordingDeletions(store, fixture.root);
		file = path.join(fixture.root, 'episode.ts');
		program = { id: 'one', start: 10, recorded: file };
		fs.writeFileSync(file, 'first');
		store.replace('recorded', [program]);
	});
	afterEach(function () { fixture.close(); });
	const prepare = () => store.transaction(() => deletions.prepare(program));
	const fail = error => { throw error; };
	const deleteManual = service => service.deleteManual(
		() => store.read('recorded').findLast(item => item.id === program.id), work => store.transaction(work));

	async function deferWhileRecording() {
		store.replace('recording', [program]);
		await assert.rejects(deleteManual(deletions), { status: 409 });
		store.replace('recording', []);
		assert.ok(deletions.pending()[0].contentHash);
	}

	function moveRecordingToArchive() {
		const archive = path.join(fixture.root, 'archive');
		fs.mkdirSync(archive);
		program.recorded = path.join(archive, 'episode.ts');
		fs.renameSync(file, program.recorded);
		store.replace('recorded', [program]);
		return archive;
	}

	for (const phase of ['before unlink', 'after unlink']) {
		it('recovers after process death ' + phase, function () {
			const child = spawnSync(process.execPath, ['-e', `
				const { StateStore } = require('./lib/state-store');
				const { RecordingDeletions } = require('./lib/recording-deletions');
				const [root, phase] = process.argv.slice(1);
				const store = new StateStore(root), deletions = new RecordingDeletions(store, root);
				const request = store.transaction(() => deletions.prepare(store.read('recorded')[0]));
				if (phase === 'after unlink') deletions.unlink(request);
				process.kill(process.pid, 'SIGKILL');
			`, fixture.root, phase], { cwd: path.join(__dirname, '..') });
			assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
			assert.equal(fs.existsSync(file), phase === 'before unlink');
			assert.deepEqual(store.read('recorded'), [program]);
			assert.equal(deletions.pending().length, 1);
			deletions.recover(fail);
			assert.equal(fs.existsSync(file), false);
			assert.deepEqual(store.read('recorded'), []);
			assert.deepEqual(deletions.pending(), []);
		});
	}

	for (const phase of ['normal completion', 'restart before unlink', 'restart after unlink', 'legacy manual recovery']) {
		it('finishes deleting a renamed history entry during ' + phase, function () {
			const request = prepare();
			if (phase !== 'restart before unlink') assert.equal(deletions.unlinkOrDefer(request), true);
			if (phase === 'legacy manual recovery') {
				store.db.prepare("UPDATE recording_deletions SET mode = 'manual' WHERE token = ?").run(request.token);
			}
			const next = { ...program, start: program.start + 100, recorded: path.join(fixture.root, 'later.ts') };
			fs.writeFileSync(next.recorded, 'later');
			fixture.open().addToHistory(next);
			if (phase === 'normal completion') store.transaction(() => deletions.finish(request));
			else new RecordingDeletions(fixture.open(), fixture.root).recover(fail);
			assert.deepEqual(store.read('recorded'), [next]);
			assert.equal(fs.existsSync(file), false);
			assert.equal(fs.readFileSync(next.recorded, 'utf8'), 'later');
			assert.deepEqual(deletions.pending(), []);
		});
	}

	it('leaves the file intact when the intent cannot commit', function () {
		const reader = fixture.open();
		reader.db.exec('BEGIN');
		reader.read('recorded');
		store.db.exec('PRAGMA busy_timeout = 0');
		assert.throws(prepare, /locked/);
		reader.db.exec('ROLLBACK');
		assert.equal(fs.readFileSync(file, 'utf8'), 'first');
		assert.deepEqual(deletions.pending(), []);
	});

	for (const unlinked of [false, true]) {
		it('recovers an older manual intent with its file ' + (unlinked ? 'already deleted' : 'still present'), function () {
			const request = prepare();
			if (unlinked) deletions.unlink(request);
			store.db.prepare("UPDATE recording_deletions SET mode = 'manual' WHERE token = ?").run(request.token);
			deletions.recover(fail);
			assert.equal(fs.existsSync(file), !unlinked);
			assert.deepEqual(store.read('recorded'), unlinked ? [] : [program]);
			if (!unlinked) deletions.resume(prepare());
			assert.equal(fs.existsSync(file), false);
			assert.deepEqual(deletions.pending(), []);
		});
	}

	it('coalesces retries and keeps an intent when history cannot commit', function () {
		const request = prepare();
		assert.equal(prepare().token, request.token);
		store.db.exec("CREATE TRIGGER full BEFORE DELETE ON items BEGIN SELECT RAISE(ABORT, 'full'); END");
		assert.throws(() => deletions.resume(request), /full/);
		assert.equal(fs.existsSync(file), false);
		assert.equal(prepare().token, request.token);
		store.db.exec('DROP TRIGGER full');
		deletions.resume(request);
		deletions.resume(request);
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(deletions.pending(), []);
	});

	it('protects an active append even before its first byte or live-state publication', async function () {
		const request = prepare();
		const fd = openRecordingFile(fixture.root, file, true);
		try {
			assert.throws(() => deletions.resume(request), { status: 409 });
			await deletions.rememberContent(request);
			fs.writeSync(fd, '-new');
		} finally { fs.closeSync(fd); }
		assert.throws(() => deletions.resume(request), { status: 409 });
		assert.equal(fs.readFileSync(file, 'utf8'), 'first-new');
		assert.deepEqual(store.read('recorded'), [program]);

		store.replace('recording', [program]);
		assert.throws(prepare, { status: 409 });
		store.replace('recording', []);
		deletions.recover(error => assert.equal(error.status, 409));
		assert.equal(deletions.pending()[0].token, request.token);
		const retry = await deletions.prepareWithProof(proof => store.transaction(() => deletions.prepareManual(program, proof)));
		assert.notEqual(retry.token, request.token);
		deletions.resume(request);
		assert.equal(fs.readFileSync(file, 'utf8'), 'first-new');
		deletions.resume(retry);
		assert.equal(fs.existsSync(file), false);
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(deletions.pending(), []);
	});

	it('rejects a fresh request for a different file at the same path', function () {
		const request = prepare();
		fs.renameSync(file, file + '.old');
		fs.writeFileSync(file, 'unrelated recording');
		assert.throws(prepare, { status: 409 });
		assert.equal(deletions.pending()[0].token, request.token);
		assert.equal(fs.readFileSync(file, 'utf8'), 'unrelated recording');
	});

	for (const legacy of [false, true]) {
		it('retries after read permission is restored to ' + (legacy ? 'a legacy' : 'a current') + ' deletion target', function () {
			fs.chmodSync(file, 0o200);
			// Exercise the same denial when the tests run as root.
			const io = { ...fs, openSync(target, ...args) {
				if (target.endsWith('/episode.ts') && !(fs.statSync(target).mode & 0o400)) {
					throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
				}
				return fs.openSync(target, ...args);
			} };
			const service = new RecordingDeletions(store, fixture.root, io);
			const request = store.transaction(() => service.prepareManual(program));
			if (legacy) {
				request.fingerprint = request.fingerprint.split(':').slice(0, 4).join(':');
				store.db.prepare('UPDATE recording_deletions SET fingerprint = ?').run(request.fingerprint);
			}
			assert.equal(service.unlinkOrDefer(request).status, 403);
			fs.chmodSync(file, 0o644);
			service.recover(fail);
			assert.equal(fs.readFileSync(file, 'utf8'), 'first');
			const retry = store.transaction(() => service.prepareManual(program));
			assert.notEqual(retry.token, request.token);
			service.resume(retry);
			assert.equal(fs.existsSync(file), false);
			assert.deepEqual(store.read('recorded'), []);
		});
	}

	it('preserves a recording overwritten in place with the same size', function () {
		const request = prepare();
		fs.writeFileSync(file, 'other');
		fs.utimesSync(file, 1, 1);
		assert.throws(prepare, { status: 409 });
		assert.throws(() => deletions.resume(request), { status: 409 });
		assert.equal(fs.readFileSync(file, 'utf8'), 'other');
	});

	for (const manual of [true, false]) {
		for (const overwrite of [true, false]) {
			it((manual ? 'manual' : 'automatic') + ' deletion verifies identical size and mtime after ' +
				(overwrite ? 'an overwrite' : 'chmod'), async function () {
				fs.utimesSync(file, 1000, 1000);
				await deferWhileRecording();
				if (overwrite) {
					fs.writeFileSync(file, 'other');
					fs.utimesSync(file, 1000, 1000);
				} else fs.chmodSync(file, 0o400);
				const service = new RecordingDeletions(fixture.open(), fixture.root);
				if (manual) {
					const attempt = service.deleteManual(() => program, work => service.store.transaction(work));
					if (overwrite) await assert.rejects(attempt, { status: 409 });
					else await attempt;
				} else await service.removeOldest(error => assert.equal(error.status, 409));
				assert.deepEqual(store.read('recorded'), overwrite ? [program] : []);
				assert.equal(service.pending().length, overwrite ? 1 : 0);
				if (overwrite) assert.equal(fs.readFileSync(file, 'utf8'), 'other');
				else assert.equal(fs.existsSync(file), false);
			});
		}
	}

	it('holds an automatic metadata-only retry without a hash for explicit confirmation', async function () {
		await deferWhileRecording();
		store.db.exec('ALTER TABLE recording_deletions DROP COLUMN contentHash');
		fs.chmodSync(file, 0o400);
		await deletions.removeOldest(error => assert.equal(error.status, 409));
		assert.equal(fs.readFileSync(file, 'utf8'), 'first');
		assert.deepEqual(store.read('recorded'), [program]);
		await deleteManual(deletions);
		assert.equal(fs.existsSync(file), false);
	});

	for (const change of ['airing', 'token']) {
		it('rejects a manual retry if another connection changes the ' + change + ' during verification', async function () {
			await deferWhileRecording();
			fs.appendFileSync(file, '-resumed');
			const other = fixture.open();
			const next = { ...program, start: 20, recorded: path.join(fixture.root, 'next.ts') };
			const service = new RecordingDeletions(store, fixture.root, { ...fs, read(...args) {
				if (change === 'airing') {
					fs.writeFileSync(next.recorded, 'new airing');
					other.addToHistory(next);
				} else {
					other.db.exec("UPDATE recording_deletions SET token = 'newer', mode = 'retry-when-low'");
				}
				fs.read(...args);
			} });
			await assert.rejects(deleteManual(service), { status: 409 });
			assert.equal(fs.readFileSync(file, 'utf8'), 'first-resumed');
			assert.equal(service.pending().length, 1);
			if (change === 'airing') {
				assert.equal(fs.readFileSync(next.recorded, 'utf8'), 'new airing');
				assert.deepEqual(store.read('recorded').map(item => item.recorded), [file, next.recorded]);
			} else {
				assert.deepEqual(store.read('recorded'), [program]);
				assert.equal(service.pending()[0].token, 'newer');
				assert.equal(service.pending()[0].mode, 'retry-when-low');
			}
		});
	}

	it('recovers an unchanged legacy fingerprint after restart', function () {
		const request = prepare();
		store.db.prepare('UPDATE recording_deletions SET fingerprint = ?').run(request.fingerprint.split(':').slice(0, 4).join(':'));
		deletions.recover(fail);
		assert.equal(fs.existsSync(file), false);
		assert.deepEqual(store.read('recorded'), []);
	});

	it('keeps both histories if a missing shared file reappears during deletion', function () {
		const other = { ...program, id: 'two' };
		store.replace('recorded', [program, other]);
		fs.unlinkSync(file);
		const request = prepare();
		const service = new RecordingDeletions(store, fixture.root, { ...fs, lstatSync(target, options) {
			try { return fs.lstatSync(target, options); }
			catch (error) {
				if (error.code === 'ENOENT') fs.writeFileSync(file, 'restored');
				throw error;
			}
		} });
		assert.equal(service.unlinkOrDefer(request).status, 409);
		assert.deepEqual(store.read('recorded'), [program, other]);
		assert.equal(fs.readFileSync(file, 'utf8'), 'restored');
	});

	it('keeps history while an unpublished writer owns a file moved out of a recreated directory', async function () {
		const archive = moveRecordingToArchive();
		const journal = new RecordingJournal(fixture.open(), fixture.root);
		const writer = journal.startWriting(program.recorded);
		fs.renameSync(archive, archive + '.moved');
		fs.mkdirSync(archive);
		// Opening another journal connection must preserve the live writer.
		new RecordingJournal(fixture.open(), fixture.root);
		await assert.rejects(deleteManual(deletions), { status: 409 });
		assert.deepEqual(store.read('recorded'), [program]);
		journal.closeWriter(writer);
		await deleteManual(deletions);
		assert.deepEqual(store.read('recorded'), []);
		assert.equal(fs.readFileSync(path.join(archive + '.moved', 'episode.ts'), 'utf8'), 'first');
	});

	it('requires the original parent and an idle path to delete missing shared history on retry', async function () {
		const archive = moveRecordingToArchive();
		const other = { ...program, id: 'two' };
		store.replace('recorded', [program, other]);
		await assert.rejects(deleteManual(deletions), { status: 409 });
		fs.renameSync(archive, archive + '.offline');
		fs.mkdirSync(archive);
		await assert.rejects(deleteManual(deletions), { status: 409 });
		assert.deepEqual(store.read('recorded'), [program, other]);
		fs.rmdirSync(archive);
		fs.renameSync(archive + '.offline', archive);
		fs.unlinkSync(program.recorded);
		store.replace('recording', [other]);
		await assert.rejects(deleteManual(deletions), { status: 409 });
		assert.deepEqual(store.read('recorded'), [program, other]);
		store.replace('recording', []);
		await deleteManual(deletions);
		assert.deepEqual(store.read('recorded'), [other]);
		assert.deepEqual(deletions.pending(), []);
	});

	it('removes only the missing history entry on a read-only NFS recording directory', function () {
		fs.unlinkSync(file);
		const io = { ...fs, statfsSync: () => ({ type: 0x6969 }), openSync(target, ...args) {
			if (target.endsWith('/.chinachu-delete.lock')) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
			return fs.openSync(target, ...args);
		} };
		const service = new RecordingDeletions(store, fixture.root, io);
		const request = store.transaction(() => service.prepareManual(program));
		service.resume(request);
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(service.pending(), []);
	});

	it('keeps the history when a fresh manual deletion cannot open the recording root', async function () {
		const directory = moveRecordingToArchive();
		const offline = directory + '.offline';
		fs.renameSync(directory, offline);
		const service = new RecordingDeletions(store, directory);

		await assert.rejects(deleteManual(service), { status: 403, code: 'ENOENT' });
		assert.deepEqual(store.read('recorded'), [program]);
		assert.deepEqual(service.pending(), []);
		assert.equal(fs.readFileSync(path.join(offline, path.basename(program.recorded)), 'utf8'), 'first');
	});

	it('invalidates a request already read by another worker when manual preparation is rejected', function () {
		const original = prepare();
		const other = new RecordingDeletions(fixture.open(), fixture.root);
		const [snapshot] = other.pending();
		store.replace('recording', [program]);
		const rejection = store.transaction(() => deletions.prepareManual(program));
		assert.equal(rejection.status, 409);
		store.replace('recording', []);
		other.resume(snapshot);
		other.recover(fail);
		assert.equal(fs.readFileSync(file, 'utf8'), 'first');
		assert.deepEqual(store.read('recorded'), [program]);
		const retry = prepare();
		assert.notEqual(retry.token, original.token);
		other.resume(snapshot);
		assert.equal(fs.existsSync(file), true);
		deletions.resume(retry);
		assert.deepEqual(deletions.pending(), []);
	});

	it('preserves a replacement file and a later airing with the same ID and path', function () {
		const request = prepare();
		deletions.unlink(request);
		fs.writeFileSync(file, 'later');
		assert.throws(() => deletions.resume(request), { status: 409 });
		assert.throws(() => store.transaction(() => deletions.finish(request)), { status: 409 });
		const later = { ...program, start: 20 };
		store.addToHistory(later);
		deletions.recover(fail);
		assert.deepEqual(store.read('recorded'), [later]);
		assert.equal(fs.readFileSync(file, 'utf8'), 'later');
		assert.deepEqual(deletions.pending(), []);
	});

	it('recovers an automatic request interrupted before unlink', function () {
		store.transaction(() => deletions.prepare(program, 'automatic'));
		deletions.recover(fail);
		assert.equal(fs.existsSync(file), false);
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(deletions.pending(), []);
	});

	it('rechecks a completed append before deleting a newer recording on a fresh low-space check', async function () {
		const fd = openRecordingFile(fixture.root, file, true);
		try {
			await deletions.removeOldest(error => assert.equal(error.status, 409));
			fs.writeSync(fd, '-resumed');
		} finally { fs.closeSync(fd); }
		const newer = { id: 'two', recorded: path.join(fixture.root, 'second.ts') };
		fs.writeFileSync(newer.recorded, 'second');
		store.addToHistory(newer);
		const restarted = new RecordingDeletions(fixture.open(), fixture.root);
		restarted.recover(fail);
		assert.equal(fs.readFileSync(file, 'utf8'), 'first-resumed');
		await restarted.removeOldest(fail);
		assert.equal(fs.existsSync(file), false);
		assert.deepEqual(store.read('recorded'), [newer]);
		assert.equal(fs.readFileSync(newer.recorded, 'utf8'), 'second');
	});

	it('lets a writer open the file while verifying the prefix and discards the stale result', async function () {
		store.replace('recording', [program]);
		await deletions.removeOldest(error => assert.equal(error.status, 409));
		store.replace('recording', []);
		fs.appendFileSync(file, '-resumed');
		let reads = 0;
		const other = fixture.open();
		other.db.exec('PRAGMA busy_timeout = 0');
		const service = new RecordingDeletions(store, fixture.root, { ...fs, read(...args) {
			reads++;
			other.transaction(() => {
				const writer = openRecordingFile(fixture.root, file, true);
				try { fs.writeSync(writer, '-again'); }
				finally { fs.closeSync(writer); }
			});
			fs.read(...args);
		} });
		await service.removeOldest(error => assert.equal(error.status, 409));
		assert.equal(reads, 1);
		assert.equal(fs.readFileSync(file, 'utf8'), 'first-resumed-again');
		assert.deepEqual(store.read('recorded'), [program]);
		assert.equal(service.pending()[0].mode, 'retry-when-low');
	});

	it('preserves a replacement file on subsequent low-space checks', async function () {
		store.replace('recording', [program]);
		await deletions.removeOldest(error => assert.equal(error.status, 409));
		store.replace('recording', []);
		fs.renameSync(file, file + '.old');
		fs.writeFileSync(file, 'a different recording');
		await deletions.removeOldest(error => assert.equal(error.status, 409));
		deletions.recover(fail);
		assert.equal(fs.readFileSync(file, 'utf8'), 'a different recording');
		assert.deepEqual(store.read('recorded'), [program]);
	});

	for (const manual of [false, true]) {
		it('retries a failed initial hash while recording on a later ' + (manual ? 'manual' : 'automatic') + ' request', async function () {
			store.replace('recording', [program]);
			let reads = 0;
			const service = new RecordingDeletions(store, fixture.root, { ...fs, read(...args) {
				assert.equal(store.db.isTransaction, false);
				if (++reads === 1) return args.at(-1)(Object.assign(new Error('unavailable'), { code: 'EIO' }));
				return fs.read(...args);
			} });
			const blocked = () => manual ? assert.rejects(deleteManual(service), { status: 409 }) :
				service.removeOldest(error => assert.equal(error.status, 409));
			await blocked();
			const [request] = service.pending();
			assert.equal(request.contentHash, null);
			await blocked();
			assert.equal(reads, 2);
			assert.equal(service.pending()[0].token, request.token);
			assert.ok(service.pending()[0].contentHash);
			assert.equal(fs.readFileSync(file, 'utf8'), 'first');
			fs.appendFileSync(file, '-resumed');
			store.replace('recording', []);
			if (manual) await deleteManual(service);
			else await service.removeOldest(fail);
			assert.equal(fs.existsSync(file), false);
			assert.deepEqual(store.read('recorded'), []);
		});
	}

	for (const change of ['token', 'owner', 'content']) {
		it('discards an initial hash when the ' + change + ' changes during retry', async function () {
			store.replace('recording', [program]);
			const other = fixture.open();
			other.db.exec('PRAGMA busy_timeout = 0');
			let reads = 0;
			const service = new RecordingDeletions(store, fixture.root, { ...fs, read(...args) {
				if (++reads === 1) return args.at(-1)(Object.assign(new Error('unavailable'), { code: 'EIO' }));
				if (change === 'token') other.db.exec("UPDATE recording_deletions SET token = 'replacement'");
				if (change === 'owner') other.addToHistory({ ...program, id: 'another' });
				if (change === 'content') fs.appendFileSync(file, '-changed');
				return fs.read(...args);
			} });
			for (let i = 0; i < 2; i++) await service.removeOldest(error => assert.equal(error.status, 409));
			assert.equal(reads, 2);
			assert.equal(service.pending()[0].contentHash, null);
			assert.equal(fs.existsSync(file), true);
			assert.ok(store.read('recorded').some(item => item.id === program.id));
		});
	}

	it('skips a proven mismatch until the request or file changes, but retries failed reads', async function () {
		await deferWhileRecording();
		fs.writeFileSync(file, 'other-longer');
		const newer = { id: 'two', recorded: path.join(fixture.root, 'second.ts') };
		let reads = 0;
		const service = new RecordingDeletions(store, fixture.root, { ...fs, read(...args) {
			if (++reads === 1) return args.at(-1)(Object.assign(new Error('unavailable'), { code: 'EIO' }));
			return fs.read(...args);
		} });
		const conflict = error => assert.equal(error.status, 409);
		await service.removeOldest(conflict);
		await service.removeOldest(conflict);
		assert.equal(reads, 2);
		fs.writeFileSync(newer.recorded, 'second');
		store.addToHistory(newer);
		await service.removeOldest(conflict);
		assert.equal(reads, 2);
		assert.equal(fs.existsSync(newer.recorded), false);
		assert.deepEqual(store.read('recorded'), [program]);
		store.db.exec("UPDATE recording_deletions SET token = 'new-request'");
		await service.removeOldest(conflict);
		assert.equal(reads, 3);
		assert.equal(fs.readFileSync(file, 'utf8'), 'other-longer');
		fs.writeFileSync(file, 'first-resumed');
		await service.removeOldest(fail);
		assert.equal(reads, 4);
		assert.equal(fs.existsSync(file), false);
		assert.deepEqual(service.pending(), []);
	});

	it('keeps a deferred request when space recovers while verifying an append', async function () {
		await deferWhileRecording();
		const pending = deletions.pending();
		fs.appendFileSync(file, '-resumed');
		let spaceLow = true;
		const service = new RecordingDeletions(store, fixture.root, { ...fs, read(...args) {
			spaceLow = false;
			return fs.read(...args);
		} });
		await service.removeOldest(fail, () => spaceLow);
		assert.equal(spaceLow, false);
		assert.deepEqual(service.pending(), pending);
		assert.deepEqual(store.read('recorded'), [program]);
		assert.equal(fs.readFileSync(file, 'utf8'), 'first-resumed');
	});

	for (const legacy of [false, true]) {
		it('retains ' + (legacy ? 'growth without a saved digest' : 'a longer in-place overwrite') + ' across restart and repeated low-space checks', async function () {
			const original = Buffer.alloc(700000, 65);
			fs.writeFileSync(file, original);
			store.replace('recording', [program]);
			await deletions.removeOldest(error => assert.equal(error.status, 409));
			if (legacy) store.db.exec('ALTER TABLE recording_deletions DROP COLUMN contentHash');
			const restarted = new RecordingDeletions(fixture.open(), fixture.root);
			const [{ token }] = restarted.pending();
			store.replace('recording', []);
			const replacement = Buffer.concat([original, Buffer.from('-extra')]);
			if (!legacy) replacement[350000] = 66; // Preserve both ends of the original range.
			fs.writeFileSync(file, replacement);
			restarted.recover(fail);
			for (let sweep = 0; sweep < 2; sweep++) {
				await restarted.removeOldest(error => assert.equal(error.status, 409));
				assert.deepEqual(fs.readFileSync(file), replacement);
				assert.deepEqual(store.read('recorded'), [program]);
				assert.equal(restarted.pending()[0].token, token);
			}
		});
	}

	for (const legacy of [false, true]) {
		it('preserves a reused inode without a birth time for ' + (legacy ? 'a legacy' : 'a current') + ' deletion request', async function () {
			const ino = fs.statSync(file, { bigint: true }).ino;
			function simulateReusedInode(stat) {
				if (stat.isFile() && typeof stat.ino === 'bigint') {
					stat.ino = ino;
					stat.birthtimeNs = 0n;
				}
				return stat;
			}
			const service = new RecordingDeletions(store, fixture.root, {
				...fs,
				lstatSync: (...args) => simulateReusedInode(fs.lstatSync(...args)),
				fstatSync: (...args) => simulateReusedInode(fs.fstatSync(...args))
			});
			store.replace('recording', [program]);
			await service.removeOldest(error => assert.equal(error.status, 409));
			if (legacy) {
				const fingerprint = service.pending()[0].fingerprint.split(':').slice(0, 4).join(':');
				store.db.prepare('UPDATE recording_deletions SET fingerprint = ?').run(fingerprint);
			}
			store.replace('recording', []);
			fs.unlinkSync(file);
			fs.writeFileSync(file, 'a longer replacement');
			const pending = service.pending();
			await service.removeOldest(error => assert.equal(error.status, 409));
			service.recover(fail);
			assert.equal(fs.readFileSync(file, 'utf8'), 'a longer replacement');
			assert.deepEqual(store.read('recorded'), [program]);
			assert.deepEqual(service.pending(), pending);
		});
	}

	it('settles a pending automatic deletion before selecting another file', async function () {
		const second = { id: 'two', recorded: path.join(fixture.root, 'second.ts') };
		fs.writeFileSync(second.recorded, 'second');
		store.replace('recorded', [program, second]);
		const request = store.transaction(() => deletions.prepare(program, 'automatic'));
		deletions.unlink(request);
		await deletions.removeOldest(fail, () => false);
		assert.deepEqual(store.read('recorded'), [second]);
		assert.deepEqual(deletions.pending(), []);
		assert.equal(fs.readFileSync(second.recorded, 'utf8'), 'second');
	});

	it('removes successive recordings without rewriting the rest of a large history', async function () {
		const second = { id: 'two', recorded: path.join(fixture.root, 'second.ts') };
		fs.writeFileSync(file, Buffer.alloc(4096));
		fs.writeFileSync(second.recorded, 'second');
		const rest = Array.from({ length: 2000 }, (_, index) => ({
			id: String(index), detail: 'description '.repeat(140), recorded: path.join(fixture.root, index + '.ts')
		}));
		store.replace('recorded', [program, second, ...rest]);
		const revision = store.revision('recorded').revision;
		store.db.exec(`
			CREATE TEMP TRIGGER keep_other_recordings BEFORE DELETE ON items
			WHEN OLD.name = 'recorded' AND json_extract(OLD.value, '$.id') NOT IN ('one', 'two')
			BEGIN SELECT RAISE(ABORT, 'unrelated history rewrite'); END
		`);

		await deletions.removeOldest(fail);
		assert.equal(fs.existsSync(file), false);
		assert.equal(fs.readFileSync(second.recorded, 'utf8'), 'second');
		assert.deepEqual(store.read('recorded'), [second, ...rest]);
		assert.deepEqual(deletions.pending(), []);
		assert.equal(store.revision('recorded').revision, revision + 1);

		await deletions.removeOldest(fail);
		assert.equal(fs.existsSync(second.recorded), false);
		assert.deepEqual(store.read('recorded'), rest);
		assert.deepEqual(deletions.pending(), []);
		assert.equal(store.revision('recorded').revision, revision + 2);
	});

	it('reads the history once per low-space sweep over 600 shared-path entries', async function () {
		this.timeout(15000);
		const history = Array.from({ length: 600 }, (_, i) => ({ ...program, id: String(i) }));
		store.replace('recorded', history);
		const read = store.read.bind(store);
		let reads = 0;
		store.read = name => {
			if (name === 'recorded') reads++;
			return read(name);
		};
		for (let sweep = 1; sweep <= 2; sweep++) {
			await deletions.removeOldest(error => assert.equal(error.status, 409));
			assert.equal(reads, sweep);
		}
		assert.deepEqual(read('recorded'), history);
		assert.equal(fs.readFileSync(file, 'utf8'), 'first');
	});

	for (const collection of ['recorded', 'recording']) {
		it('rechecks a new ' + collection + ' owner between preparation and automatic unlink', async function () {
			const other = fixture.open();
			const unlink = deletions.unlinkOrDefer.bind(deletions);
			deletions.unlinkOrDefer = (...args) => {
				other.replace(collection, [...other.read(collection), { ...program, id: 'two' }]);
				return unlink(...args);
			};
			await deletions.removeOldest(error => assert.equal(error.status, 409));
			assert.equal(deletions.pending()[0].mode, 'retry-when-low');
			assert.equal(fs.readFileSync(file, 'utf8'), 'first');
		});
	}

	it('reads history once for a deferred sweep and once more only when retiring candidates', function () {
		const { rootIdentity } = prepare();
		const programs = Array.from({ length: 1500 }, (_, i) => ({ id: String(i), start: i, recorded: path.join(fixture.root, i + '.ts') }));
		store.transaction(() => {
			store.replace('recorded', programs);
			store.db.exec('DELETE FROM recording_deletions');
			const insert = store.db.prepare("INSERT INTO recording_deletions (token, recording, filename, mode, rootIdentity) VALUES (?, ?, ?, 'retry-manually', ?)");
			for (const p of programs) insert.run(p.id, JSON.stringify([p.id, p.start, p.recorded]), p.recorded, rootIdentity);
		});
		const read = store.read.bind(store);
		let reads = 0;
		store.read = name => {
			if (name === 'recorded') reads++;
			return read(name);
		};
		deletions.recover(fail);
		assert.equal(reads, 1);
		store.db.exec("UPDATE recording_deletions SET mode = 'retry-when-low' WHERE token IN ('0', '1')");
		reads = 0;
		deletions.recover(fail);
		assert.equal(reads, 2);
		assert.deepEqual(read('recorded'), programs.slice(2));
		assert.equal(deletions.pending().length, programs.length - 2);
	});

	it('rechecks a missing file inside the transaction before retiring its deferred history', function () {
		const request = prepare();
		store.db.prepare("UPDATE recording_deletions SET mode = 'retry-when-low' WHERE token = ?").run(request.token);
		fs.unlinkSync(file);
		const io = { ...fs, lstatSync(target, options) {
			try { return fs.lstatSync(target, options); }
			catch (error) {
				if (error.code === 'ENOENT') fs.writeFileSync(file, 'replacement');
				throw error;
			}
		} };
		new RecordingDeletions(store, fixture.root, io).recover(fail);
		assert.deepEqual(store.read('recorded'), [program]);
		assert.equal(deletions.pending()[0].token, request.token);
	});

	it('keeps a deferred deletion while the recording root is unavailable', async function () {
		const directory = path.join(fixture.root, 'recordings');
		fs.mkdirSync(directory);
		program.recorded = path.join(directory, 'episode.ts');
		fs.renameSync(file, program.recorded);
		store.replace('recorded', [program]);
		store.replace('recording', [program]);
		const service = new RecordingDeletions(store, directory);
		await service.removeOldest(error => assert.equal(error.status, 409));
		const pending = service.pending();
		assert.equal(pending[0].mode, 'retry-when-low');
		store.replace('recording', []);

		fs.renameSync(directory, directory + '.offline');
		const errors = [];
		service.recover(error => errors.push(error));
		assert.deepEqual(store.read('recorded'), [program]);
		assert.deepEqual(service.pending(), pending);
		assert.equal(errors.length, 1);

		// An unmounted volume may expose an empty directory at the same path.
		fs.mkdirSync(directory);
		service.recover(error => assert.equal(error.status, 409));
		await service.removeOldest(error => assert.equal(error.status, 409));
		assert.deepEqual(store.read('recorded'), [program]);
		assert.deepEqual(service.pending(), pending);
		fs.rmdirSync(directory);
		fs.renameSync(directory + '.offline', directory);
		service.recover(fail);
		assert.equal(fs.readFileSync(program.recorded, 'utf8'), 'first');
		await service.removeOldest(fail);
		assert.equal(fs.existsSync(program.recorded), false);
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(service.pending(), []);
	});

	it('keeps a missing legacy target until a new manual request confirms its storage', function () {
		prepare();
		store.db.exec('ALTER TABLE recording_deletions DROP COLUMN rootIdentity');
		fs.unlinkSync(file);
		deletions.recover(error => assert.equal(error.status, 409));
		assert.deepEqual(store.read('recorded'), [program]);
		assert.equal(deletions.pending().length, 1);
		deletions.resume(prepare());
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(deletions.pending(), []);
	});

	it('settles a deferred deletion only when the file is missing from its original subdirectory', async function () {
		const archive = moveRecordingToArchive();
		store.replace('recording', [program]);
		await deletions.removeOldest(error => assert.equal(error.status, 409));
		const pending = deletions.pending();
		assert.equal(pending[0].mode, 'retry-when-low');
		store.replace('recording', []);

		fs.renameSync(archive, archive + '.offline');
		const restarted = new RecordingDeletions(fixture.open(), fixture.root);
		restarted.recover(error => assert.equal(error.code, 'ENOENT'));
		assert.deepEqual(store.read('recorded'), [program]);
		assert.deepEqual(restarted.pending(), pending);
		fs.mkdirSync(archive);
		restarted.recover(error => assert.equal(error.status, 409));
		await restarted.removeOldest(error => assert.equal(error.status, 409));
		assert.deepEqual(store.read('recorded'), [program]);
		assert.deepEqual(restarted.pending(), pending);

		fs.rmdirSync(archive);
		fs.renameSync(archive + '.offline', archive);
		restarted.recover(fail);
		assert.equal(fs.readFileSync(program.recorded, 'utf8'), 'first');
		assert.deepEqual(store.read('recorded'), [program]);
		fs.unlinkSync(program.recorded);
		restarted.recover(fail);
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(restarted.pending(), []);
	});

	it('rechecks the parent between unlink and the history commit', function () {
		const archive = moveRecordingToArchive();
		const request = prepare();
		deletions.unlink(request);
		fs.renameSync(archive, archive + '.offline');
		fs.mkdirSync(archive);
		assert.throws(() => store.transaction(() => deletions.finish(request)), { status: 409 });
		deletions.recover(error => assert.equal(error.status, 409));
		assert.deepEqual(store.read('recorded'), [program]);
		assert.equal(deletions.pending()[0].token, request.token);
		fs.rmdirSync(archive);
		fs.renameSync(archive + '.offline', archive);
		deletions.recover(fail);
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(deletions.pending(), []);
	});

	it('keeps a restored file without a deletion request when committing the cleanup scan', async function () {
		const { cleanupRecorded } = require('../lib/recorded-cleanup');
		const missing = { id: 'two', recorded: path.join(fixture.root, 'missing.ts') };
		store.replace('recorded', [program, missing]);
		fs.unlinkSync(file);
		const result = await cleanupRecorded(deletions, { write(work) {
			fs.writeFileSync(file, 'restored');
			return store.transaction(work);
		} });
		assert.deepEqual(result.actions, ['exist', 'removed']);
		assert.deepEqual(result.kept, [program]);
		assert.deepEqual(store.read('recorded'), [program]);
	});

	it('protects a deletion request created after the cleanup scan without a history revision change', async function () {
		const { cleanupRecorded } = require('../lib/recorded-cleanup');
		const archive = moveRecordingToArchive();
		fs.unlinkSync(program.recorded);
		const writer = fixture.open();
		const other = new RecordingDeletions(writer, fixture.root);
		const result = await cleanupRecorded(deletions, { write(work) {
			fs.writeFileSync(program.recorded, 'video');
			writer.transaction(() => other.prepare(program, 'automatic'));
			fs.renameSync(archive, archive + '.offline');
			fs.mkdirSync(archive);
			return store.transaction(work);
		} });
		assert.deepEqual(result.kept, [program]);
		assert.deepEqual(store.read('recorded'), [program]);
		assert.equal(other.pending().length, 1);
	});

	it('scans each file once per concurrent cleanup when history is unchanged', async function () {
		const { cleanupRecorded } = require('../lib/recorded-cleanup');
		const history = Array.from({ length: 40 }, (_, index) => {
			const recorded = path.join(fixture.root, index + '.ts');
			fs.writeFileSync(recorded, 'video');
			return { id: String(index), recorded };
		});
		store.replace('recorded', history);
		const before = store.revision('recorded');
		const exists = fs.exists;
		let checks = 0;
		fs.exists = (filename, callback) => {
			checks++;
			exists(filename, callback);
		};
		try {
			const results = await Promise.all(Array.from({ length: 8 }, () => cleanupRecorded(deletions)));
			for (const result of results) assert.deepEqual(result.kept, history);
			assert.equal(checks, 8 * history.length);
			assert.deepEqual(store.revision('recorded'), before);
		} finally { fs.exists = exists; }
	});

	it('retains a root-only legacy request until the original nested file can be verified', async function () {
		const archive = moveRecordingToArchive();
		store.transaction(() => deletions.prepare(program, 'automatic'));
		store.db.exec('ALTER TABLE recording_deletions DROP COLUMN parentIdentity');
		fs.renameSync(archive, archive + '.offline');
		fs.mkdirSync(archive);
		deletions.recover(error => assert.equal(error.status, 409));
		await deletions.removeOldest(error => assert.equal(error.status, 409));
		deletions.recover(fail);
		assert.deepEqual(store.read('recorded'), [program]);
		assert.equal(deletions.pending()[0].mode, 'retry-when-low');
		fs.rmdirSync(archive);
		fs.renameSync(archive + '.offline', archive);
		await deletions.removeOldest(fail);
		assert.equal(fs.existsSync(program.recorded), false);
		assert.deepEqual(store.read('recorded'), []);
		assert.deepEqual(deletions.pending(), []);
	});
});
