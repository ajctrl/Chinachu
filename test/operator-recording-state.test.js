'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { createRequire } = require('node:module');
const { PassThrough } = require('node:stream');
const vm = require('node:vm');
const { stateFixture } = require('./helpers/state');

const { changeReservation, requestStop } = require('../lib/program-state');
const { RecordingJournal } = require('../lib/recording-journal');
const { RecordingDeletions, removeIdleFile } = require('../lib/recording-deletions');

const operator = require.resolve('../app-operator');
const requireOperator = createRequire(operator);
const source = fs.readFileSync(operator, 'utf8');

describe('operator recording and SQLite write contention', function() {
	const start = new Date(2026, 0, 1, 19).getTime();
	let fixture, root, locker, checkReserves, onStoreChange;
	let inputs, outputs, retries, service, exits, postprocessed, now;
	let tunerUnavailable, tunerAttempts, hookContents;

	function setup(ids, outputIO = fs, lockAtStartup = false, seedJournal) {
		now = start;
		tunerUnavailable = false;
		tunerAttempts = 0;
		const programs = ids.map((id, index) => ({
			id, start, end: start + (index + 1) * 60000, isManualReserved: true,
			title: 'Program ' + id, channel: { type: 'GR', channel: String(index + 20), name: 'Station ' + id }
		}));
		fixture = stateFixture({ 'data/reserves.json': programs });
		root = fixture.root;
		for (const dir of ['log', 'web']) fs.mkdirSync(path.join(root, dir));
		locker = fixture.open();
		if (seedJournal) seedJournal(programs);
		if (lockAtStartup) {
			locker.replace('recording', [{ id: 'old' }, programs[1]]);
			requestStop(locker, ids[1]);
			locker.db.exec('BEGIN IMMEDIATE');
		}
		boot(outputIO);
	}

	function boot(outputIO = fs) {
		const operatorStore = fixture.open();
		operatorStore.watch = callback => { onStoreChange = callback; };
		inputs = new Map();
		outputs = [];
		retries = [];
		exits = [];
		postprocessed = [];
		hookContents = [];
		service = Object.assign(new EventEmitter(), {
			getuid: () => 1000,
			exit(code) {
				exits.push({ code, closed: outputs.every(output => output.closed),
					recording: programIds('recording'), recorded: programIds('recorded') });
			}
		});
		const modules = {
			[path.join(root, 'config.json')]: { recordedDir: root, recordedFormat: require('../config.sample.json').recordedFormat, recordedCommand: 'postprocess' },
			child_process: { spawn(command, [file, json]) {
				assert.equal(command, 'postprocess');
				postprocessed.push(JSON.parse(json));
				if (fs.existsSync(file)) hookContents.push(fs.readFileSync(file, 'utf8'));
				return { pid: 1 };
			} },
			'./lib/state-store': { StateStore: function() { return operatorStore; } },
			'./lib/logger': { log() {} },
			mirakurun: { default: class {
				async getProgramStream({ id, signal }) {
					tunerAttempts++;
					if (tunerUnavailable) throw new Error('No tuner available');
					const stream = new PassThrough();
					stream.req = { path: '/stream/' + id };
					stream.stopSignal = signal;
					inputs.set(id.toString(36), stream);
					return stream;
				}
			} },
			fs: { ...outputIO, existsSync: name => fs.existsSync(path.resolve(root, name)), createWriteStream(name, options) {
				const output = fs.createWriteStream(name, options);
				outputs.push(output);
				return output;
			} }
		};
		vm.runInNewContext(source, {
			__dirname: root, require: name => modules[name] || requireOperator(name),
			process: service, console: { info() {} }, AbortController,
			Date: class extends Date { static now() { return now; } },
			setInterval(callback, delay) { if (delay === 3000) checkReserves = callback; },
			setTimeout(callback) { retries.push(callback); return callback; }
		});
	}

	afterEach(function() {
		for (const output of outputs) output.destroy();
		fixture.close();
	});

	const programIds = name => locker.read(name).map(item => item.id);

	function holdWriterRegistration() {
		const { DatabaseSync } = require('node:sqlite');
		const reader = new DatabaseSync(path.join(root, 'data/recording-pending.sqlite'), { readOnly: true });
		reader.exec('BEGIN');
		reader.prepare('SELECT count(*) FROM writers').get();
		return reader;
	}

	it('saves buffered tuner bytes on the original connection after a journal reader releases its snapshot', async function() {
		setup(['one']);
		checkReserves();
		const reader = holdWriterRegistration();
		const input = inputs.get('one');
		try {
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(outputs.length, 0);
			assert.equal(input.destroyed, false);
			input.write('first');
		} finally { reader.close(); }
		const ended = once(input, 'end');
		input.end('+last');
		await ended;
		await once(outputs[0], 'close');
		assert.equal(tunerAttempts, 1);
		assert.equal(fs.readFileSync(locker.read('recorded')[0].recorded, 'utf8'), 'first+last');
	});

	for (const reason of ['stop', 'shutdown', 'expiry']) {
		it('releases the waiting tuner without opening a file on ' + reason, async function() {
			setup(['one']);
			checkReserves();
			const reader = holdWriterRegistration();
			const input = inputs.get('one');
			try {
				await new Promise(resolve => setImmediate(resolve));
				assert.equal(input.destroyed, false);
				const closed = once(input, 'close');
				if (reason === 'stop') {
					requestStop(locker, 'one');
					onStoreChange('recording');
				} else if (reason === 'shutdown') service.emit('SIGTERM');
				else now = locker.read('reserves')[0].end;
				await closed;
			} finally { reader.close(); }
			for (const retry of retries.splice(0)) retry();
			checkReserves();
			assert.equal(tunerAttempts, 1);
			assert.equal(outputs.length, 0);
			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(programIds('recorded'), []);
		});
	}

	for (const shared of [true, false]) {
		it('postprocesses each completed file once when a postponed recording uses ' + (shared ? 'the same path' : 'another path'), async function() {
			setup(['one']);
			now = Date.now();
			const first = { ...locker.read('reserves')[0], start: now, end: now + 8000, recordedFormat: 'first.ts' };
			locker.replace('reserves', [first]);
			onStoreChange('reserves');
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			const second = { ...first, start: first.end + 4000, end: first.end + 64000, recordedFormat: shared ? 'first.ts' : 'second.ts' };
			locker.replace('reserves', [second]);
			locker.db.exec('BEGIN IMMEDIATE');
			const firstClosed = once(outputs[0], 'close');
			inputs.get('one').end('old');
			await firstClosed;
			onStoreChange('reserves');
			now = second.start;
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			locker.db.exec('COMMIT');
			for (const retry of retries.splice(0)) retry();
			assert.equal(outputs[1].closed, false);
			assert.deepEqual(postprocessed.map(p => p.start), shared ? [] : [first.start]);
			const secondClosed = once(outputs[1], 'close');
			inputs.get('one').end('new');
			await secondClosed;
			for (const retry of retries.splice(0)) retry();
			assert.deepEqual(postprocessed.map(p => p.start), shared ? [second.start] : [first.start, second.start]);
			assert.deepEqual(postprocessed.map(p => fs.readFileSync(p.recorded, 'utf8')), shared ? ['oldnew'] : ['old', 'new']);
		});

		it('replays closed recordings with ' + (shared ? 'one hook for a shared path' : 'one hook per distinct path'), function() {
			setup(['one'], fs, false, ([program]) => {
				const journal = new RecordingJournal(fixture.open(), root);
				const first = { ...program, recorded: path.join(root, 'first.ts') };
				const second = { ...program, start: first.end, end: first.end + 60000, recorded: shared ? first.recorded : path.join(root, 'second.ts') };
				fs.writeFileSync(first.recorded, 'old');
				fs.appendFileSync(second.recorded, 'new');
				journal.append(first);
				journal.append(second, 'finished', first);
			});
			assert.deepEqual(postprocessed.map(p => fs.readFileSync(p.recorded, 'utf8')), shared ? ['oldnew'] : ['old', 'new']);
			assert.deepEqual(postprocessed.map(p => p.start), locker.read('recorded').map(p => p.start));
		});
	}

	// The database already knows about the move before the reservation watcher or
	// preparation timer sees it. Release the main writer while both streams are idle.
	async function postponeBeforePreparation(nextFormat = 'first.ts', notify = false) {
		setup(['one']);
		now = Date.now();
		const first = { ...locker.read('reserves')[0], start: now, end: now + 8000, recordedFormat: 'first.ts' };
		locker.replace('reserves', [first]);
		onStoreChange('reserves');
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		const next = { ...first, start: first.end + 60000, end: first.end + 120000, recordedFormat: nextFormat };
		locker.replace('reserves', [next]);
		locker.db.exec('BEGIN IMMEDIATE');
		const closed = once(outputs[0], 'close');
		inputs.get('one').end('old');
		await closed;
		if (notify) onStoreChange('reserves');
		locker.db.exec('COMMIT');
		for (const retry of retries.splice(0)) retry();
		assert.deepEqual(programIds('recording'), []);
		assert.deepEqual(locker.read('recorded').map(item => item.start), [first.start]);
		return next;
	}

	for (const ending of ['EOF', 'tuner error']) {
		for (const result of ['retry succeeds', 'airing expires', 'retry uses another file']) {
			it('preserves history after an empty ' + ending + ' when the ' + result, async function() {
				const separate = result === 'retry uses another file';
				const next = await postponeBeforePreparation(separate ? 'second.ts' : 'first.ts');
				const [first] = locker.read('recorded');
				onStoreChange('reserves');
				now = next.start;
				checkReserves();
				await new Promise(resolve => setImmediate(resolve));
				const closed = once(outputs.at(-1), 'close');
				if (ending === 'EOF') inputs.get('one').end();
				else inputs.get('one').destroy(new Error('tuner disconnected'));
				await closed;
				assert.deepEqual(locker.read('recorded'), [first]);
				assert.deepEqual(locker.read('reserves').map(p => p.start), [next.start]);
				assert.deepEqual(hookContents, separate ? ['old'] : []);
				if (result === 'airing expires') {
					now = next.end;
					checkReserves();
					assert.deepEqual(postprocessed, [first]);
					assert.deepEqual(hookContents, ['old']);
				} else {
					checkReserves();
					await new Promise(resolve => setImmediate(resolve));
					const retried = once(outputs.at(-1), 'close');
					inputs.get('one').end('new');
					await retried;
					assert.deepEqual(postprocessed.map(p => p.start), separate ? [first.start, next.start] : [next.start]);
					assert.deepEqual(hookContents, separate ? ['old', 'new'] : ['oldnew']);
				}
			});
		}
	}

	for (const scenario of ['while recording', 'while SQLite is locked', 'across restart']) {
		it('keeps the hook with a twice-postponed writer after cancellation ' + scenario, async function() {
			const next = await postponeBeforePreparation();
			const last = { ...next, start: next.end + 60000, end: next.end + 120000 };
			locker.replace('reserves', [last]);
			onStoreChange('reserves');
			if (scenario === 'while SQLite is locked') locker.db.exec('BEGIN EXCLUSIVE');
			now = last.start;
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			const input = inputs.get('one');
			input.write('middle');
			changeReservation(locker, 'unreserve', last.id);
			if (scenario === 'while SQLite is locked') locker.db.exec('COMMIT');
			onStoreChange('reserves');
			checkReserves();
			assert.deepEqual(hookContents, []);
			if (scenario === 'across restart') locker.db.exec('BEGIN IMMEDIATE');
			const closed = once(outputs.at(-1), 'close');
			input.end('last');
			await closed;
			if (scenario === 'across restart') {
				assert.deepEqual(hookContents, []);
				locker.db.exec('COMMIT');
				boot();
			}
			checkReserves();
			assert.deepEqual(hookContents, ['oldmiddlelast']);
			assert.deepEqual(postprocessed.map(p => p.start), [last.start]);
		});
	}

	for (const format of ['first.ts', 'other.ts']) {
		it('settles the saved hook for ' + format + ' while waiting for a tuner and across restart', async function() {
			const next = await postponeBeforePreparation();
			const [first] = locker.read('recorded');
			locker.replace('reserves', [{ ...next, recordedFormat: format }]);
			onStoreChange('reserves');
			now = next.start;
			tunerUnavailable = true;
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(tunerAttempts, 2);
			const shared = format === 'first.ts';
			assert.deepEqual(postprocessed, shared ? [] : [first]);
			assert.deepEqual(hookContents, shared ? [] : ['old']);

			service.emit('SIGTERM');
			assert.equal(exits.length, 1);
			boot();
			assert.deepEqual(hookContents, []);
			tunerUnavailable = false;
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('new');
			await closed;
			checkReserves();
			assert.deepEqual(postprocessed.map(p => p.start), [next.start]);
			assert.deepEqual(hookContents, [shared ? 'oldnew' : 'new']);
		});
	}

	for (const timing of ['before', 'after']) {
		for (const nextFormat of ['first.ts', 'another.ts']) {
			it('settles a completion ' + timing + ' the postponement notification, then records ' + nextFormat, async function() {
				const shared = nextFormat === 'first.ts';
				const next = await postponeBeforePreparation(nextFormat, timing === 'after');
				assert.deepEqual(hookContents, shared ? [] : ['old']);
				if (timing === 'before') onStoreChange('reserves');
				now = next.start;
				checkReserves();
				await new Promise(resolve => setImmediate(resolve));
				const closed = once(outputs.at(-1), 'close');
				inputs.get('one').end('new');
				await closed;
				checkReserves();
				assert.deepEqual(hookContents, shared ? ['oldnew'] : ['old', 'new']);
			});
		}
	}

	it('recovers a closed segment before preparation and retains just its hook across another restart', async function() {
		let next;
		setup(['one'], fs, false, ([program]) => {
			now = Date.now();
			const first = { ...program, start: now, end: now + 8000, recorded: path.join(root, 'first.ts') };
			next = { ...program, start: first.end + 60000, end: first.end + 120000, recordedFormat: 'first.ts' };
			locker.replace('reserves', [first]);
			locker.replace('reserves', [next]);
			fs.writeFileSync(first.recorded, 'old');
			new RecordingJournal(fixture.open(), root).append(first);
		});
		assert.deepEqual(hookContents, []);
		assert.deepEqual(programIds('recorded'), ['one']);
		service.emit('SIGTERM');
		assert.equal(exits.length, 1);
		boot();
		assert.deepEqual(hookContents, []);
		now = next.start;
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		const closed = once(outputs[0], 'close');
		inputs.get('one').end('new');
		await closed;
		assert.deepEqual(hookContents, ['oldnew']);
		boot();
		assert.deepEqual(hookContents, []);
		assert.deepEqual(locker.read('recorded').map(item => item.start), [next.start]);
	});

	for (const action of ['cancelled', 'skipped', 'tuner unavailable', 'ID reused']) {
		it('runs the saved hook once when the postponed reservation is ' + action, async function() {
			const next = await postponeBeforePreparation();
			assert.deepEqual(hookContents, []);
			if (action === 'tuner unavailable') {
				tunerUnavailable = true;
				onStoreChange('reserves');
				now = next.start;
				checkReserves();
				await new Promise(resolve => setImmediate(resolve));
				for (const retry of retries.splice(0)) retry();
				assert.deepEqual(hookContents, []);
				now = next.end;
			} else if (action === 'skipped') {
				changeReservation(locker, 'skip', next.id);
			} else {
				changeReservation(locker, 'unreserve', next.id);
				if (action === 'ID reused') {
					locker.replace('reserves', [{ ...next, start: next.end, end: next.end + 60000 }]);
				}
			}
			onStoreChange('reserves');
			checkReserves();
			checkReserves();
			assert.deepEqual(hookContents, ['old']);
			if (action === 'ID reused') {
				now = next.end;
				checkReserves();
				await new Promise(resolve => setImmediate(resolve));
				const closed = once(outputs.at(-1), 'close');
				inputs.get('one').end('new');
				await closed;
				assert.deepEqual(hookContents, ['old', 'oldnew']);
			}
		});
	}

	for (const mode of ['manual', 'automatic']) {
		it('protects a closed, unpublished file from ' + mode + ' deletion until history commits', async function() {
			setup(['one']);
			const [program] = locker.read('reserves');
			program.recordedFormat = 'shared.ts';
			const file = path.join(root, 'shared.ts');
			const old = { id: 'old', start: program.start - 86400000, recorded: file };
			fs.writeFileSync(file, 'old');
			locker.addToHistory(old);
			locker.replace('reserves', [program]);
			onStoreChange('reserves');
			locker.db.exec('BEGIN IMMEDIATE');
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('new');
			await closed;
			locker.db.exec('COMMIT');
			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(programIds('recorded'), ['old']);
			const deletions = new RecordingDeletions(locker, root);
			assert.throws(() => removeIdleFile(root, root, file), { status: 409 });
			if (mode === 'manual') {
				const request = locker.transaction(() => deletions.prepareManual(old));
				new RecordingDeletions(fixture.open(), root).recover(error => assert.equal(error.status, 409));
				assert.equal(deletions.unlinkOrDefer(request).status, 409);
			} else {
				const other = { id: 'other', start: old.start, recorded: path.join(root, 'other.ts') };
				fs.writeFileSync(other.recorded, 'other');
				locker.addToHistory(other);
				await deletions.removeOldest(error => assert.equal(error.status, 409));
				assert.equal(fs.existsSync(other.recorded), false);
			}
			for (const retry of retries.splice(0)) retry();
			assert.deepEqual(programIds('recorded'), ['old', 'one']);
			assert.equal(fs.readFileSync(file, 'utf8'), 'oldnew');
		});
	}

	for (const published of [true, false]) {
		it('keeps the automatic deletion request after a live file is renamed with the path ' + (published ? 'published' : 'unpublished'), async function() {
			setup(['one']);
			const [airing] = locker.read('reserves');
			const file = path.join(root, 'movie.ts');
			const moved = path.join(root, 'moved.ts');
			fs.writeFileSync(file, 'old');
			locker.replace('recorded', [{ ...airing, recorded: file }]);
			locker.replace('reserves', [{ ...airing, recordedFormat: 'movie.ts' }]);
			onStoreChange('reserves');
			if (!published) locker.db.exec('BEGIN IMMEDIATE');
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			if (!published) locker.db.exec('COMMIT');
			assert.equal(locker.read('recording').some(item => item.recorded === file), published);
			const deletions = new RecordingDeletions(locker, root);
			await deletions.removeOldest(error => assert.equal(error.status, 409));
			const [request] = deletions.pending();
			assert.equal(request.mode, 'retry-when-low');
			fs.renameSync(file, moved);
			function checkDeferred() {
				deletions.recover(assert.fail);
				assert.deepEqual(deletions.pending(), [request]);
				assert.deepEqual(programIds('recorded'), ['one']);
			}
			checkDeferred();

			locker.db.exec('BEGIN IMMEDIATE');
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('+end');
			await closed;
			locker.db.exec('COMMIT');
			checkDeferred();
			for (const retry of retries.splice(0)) retry();
			deletions.recover(assert.fail);
			assert.deepEqual(deletions.pending(), []);
			assert.deepEqual(programIds('recorded'), []);
			assert.equal(fs.readFileSync(moved, 'utf8'), 'old+end');
		});

		it('preserves moved recording history through close with the live path ' + (published ? 'published' : 'unpublished'), async function() {
			setup(['one']);
			const [airing] = locker.read('reserves');
			const file = path.join(root, 'series', 'movie.ts');
			const moved = path.join(root, 'archive');
			fs.mkdirSync(path.dirname(file));
			fs.writeFileSync(file, 'old');
			locker.replace('recorded', [{ ...airing, recorded: file }]);
			locker.replace('reserves', [{ ...airing, recordedFormat: 'series/movie.ts' }]);
			onStoreChange('reserves');
			if (!published) locker.db.exec('BEGIN IMMEDIATE');
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(outputs.length, 1);
			fs.renameSync(path.dirname(file), moved);
			if (!published) locker.db.exec('COMMIT');
			assert.equal(locker.read('recording').some(item => item.recorded === file), published);
			const deletions = new RecordingDeletions(locker, root);
			const remove = () => deletions.deleteManual(() => locker.read('recorded')[0], fn => locker.transaction(fn));
			await assert.rejects(remove(), { status: 409 });
			assert.deepEqual(programIds('recorded'), ['one']);
			assert.deepEqual(deletions.pending(), []);

			locker.db.exec('BEGIN IMMEDIATE');
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('+end');
			await closed;
			locker.db.exec('COMMIT');
			await assert.rejects(remove(), { status: 409 });
			assert.deepEqual(programIds('recorded'), ['one']);

			for (const retry of retries.splice(0)) retry();
			await remove();
			assert.deepEqual(programIds('recorded'), []);
			assert.equal(fs.readFileSync(path.join(moved, 'movie.ts'), 'utf8'), 'old+end');
		});
	}

	it('retires a killed writer on startup without replaying it as a completed recording', async function() {
		const { spawnSync } = require('node:child_process');
		setup([], fs, false, () => {
			const file = path.join(root, 'series', 'movie.ts');
			locker.addToHistory({ id: 'old', recorded: file });
			const child = spawnSync(process.execPath, ['-e', `
				const fs = require('node:fs');
				const path = require('node:path');
				const { StateStore } = require('./lib/state-store');
				const { RecordingJournal } = require('./lib/recording-journal');
				const { openRecordingFile } = require('./common/lib/recording-path');
				const [root, file] = process.argv.slice(1);
				new RecordingJournal(new StateStore(root), root).startWriting(file);
				const fd = openRecordingFile(root, file, true);
				fs.writeSync(fd, 'partial');
				fs.renameSync(path.dirname(file), path.join(root, 'archive'));
				process.kill(process.pid, 'SIGKILL');
			`, root, file], { cwd: path.dirname(operator) });
			assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
			const journal = new (require('node:sqlite').DatabaseSync)(path.join(root, 'data/recording-pending.sqlite'), { readOnly: true });
			try { assert.equal(journal.prepare('SELECT filename FROM writers').get().filename, file); }
			finally { journal.close(); }
		});
		assert.deepEqual(programIds('recorded'), ['old']);
		assert.deepEqual(postprocessed, []);
		const deletions = new RecordingDeletions(locker, root);
		await deletions.deleteManual(() => locker.read('recorded')[0], fn => locker.transaction(fn));
		assert.deepEqual(programIds('recorded'), []);
		assert.equal(fs.readFileSync(path.join(root, 'archive', 'movie.ts'), 'utf8'), 'partial');
	});

	it('protects the journaled file when startup replays a deletion before committing history', function() {
		setup(['one'], fs, false, ([program]) => {
			const file = path.join(root, 'shared.ts');
			const old = { id: 'old', start: program.start - 86400000, recorded: file };
			locker.addToHistory(old);
			fs.writeFileSync(file, 'oldnew');
			const previous = fixture.open();
			const journal = new RecordingJournal(previous, root);
			// The original journal format stored the program directly.
			previous.db.prepare('INSERT INTO recovery.pending(program) VALUES (?)')
				.run(JSON.stringify({ ...program, recorded: file }));
			const deletions = new RecordingDeletions(locker, root);
			locker.transaction(() => deletions.prepareManual(old));
			assert.equal(journal.pending().length, 1);
		});
		assert.deepEqual(programIds('recorded'), ['old', 'one']);
		assert.equal(fs.readFileSync(postprocessed[0].recorded, 'utf8'), 'oldnew');
	});

	it('retains the writer lock until the completion journal can accept the file', async function() {
		setup(['one']);
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		const file = locker.read('recording')[0].recorded;
		const busy = new (require('node:sqlite').DatabaseSync)(path.join(root, 'data/recording-pending.sqlite'));
		try {
			busy.exec('BEGIN IMMEDIATE');
			const finished = once(outputs[0], 'finish');
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('saved');
			await finished;
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(outputs[0].closed, false);
			assert.throws(() => removeIdleFile(root, root, file), { status: 409 });
			busy.exec('COMMIT');
			for (const retry of retries.splice(0)) retry();
			await closed;
			assert.deepEqual(programIds('recorded'), ['one']);
			assert.equal(fs.readFileSync(file, 'utf8'), 'saved');
		} finally { busy.close(); }
	});

	it('revises the journal when the filesystem reports a writeback error at close', async function() {
		setup(['one'], { ...fs, close(fd, callback) {
			fs.close(fd, () => callback(Object.assign(new Error('writeback failed'), { code: 'EIO' })));
		} });
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		locker.db.exec('BEGIN IMMEDIATE');
		const closed = new Promise(resolve => outputs[0].once('close', resolve));
		inputs.get('one').end('saved bytes');
		await closed;
		const db = new (require('node:sqlite').DatabaseSync)(path.join(root, 'data/recording-pending.sqlite'), { readOnly: true });
		try { assert.equal(JSON.parse(db.prepare('SELECT program FROM pending').get().program).outcome, 'write-failed'); }
		finally { db.close(); }
		locker.db.exec('COMMIT');
		for (const retry of retries.splice(0)) retry();
		assert.deepEqual(postprocessed, []);
		assert.deepEqual(programIds('reserves'), ['one']);
	});

	it('recovers write failures without restarting a stopped airing or flagging its history', async function() {
		setup(['one', 'two'], fs, true, programs => {
			const previous = fixture.open();
			const journal = new RecordingJournal(previous, root);
			for (const program of programs) {
				program.recordedFormat = '<id>.ts';
				program.recorded = path.join(root, program.id + '.ts');
				fs.writeFileSync(program.recorded, 'before');
			}
			locker.replace('reserves', programs);
			journal.append(programs[0], 'write-failed');
			// The stopped airing was journaled by the previous format.
			previous.db.prepare('INSERT INTO recovery.pending(program) VALUES (?)')
				.run(JSON.stringify({ ...programs[1], isPartial: true }));
		});
		locker.db.exec('COMMIT');
		retries.pop()(); // Publish live state before either recovered history entry commits.
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual([...inputs.keys()], ['one']);
		for (const retry of retries.splice(0)) retry();
		assert.deepEqual(programIds('reserves'), ['one']);
		assert.deepEqual(postprocessed, []);
		const closed = once(outputs[0], 'close');
		inputs.get('one').end('after');
		await closed;
		checkReserves();
		assert.equal(tunerAttempts, 1);
		assert.equal(fs.readFileSync(path.join(root, 'one.ts'), 'utf8'), 'beforeafter');
		assert.equal(fs.readFileSync(path.join(root, 'two.ts'), 'utf8'), 'before');
		assert.deepEqual(programIds('recorded').sort(), ['one', 'two']);
		const stored = locker.db.prepare("SELECT value FROM items WHERE name = 'recorded'").all();
		for (const row of stored) assert.ok(!Object.hasOwn(JSON.parse(row.value), 'isPartial'));
		assert.deepEqual(postprocessed.map(program => program.id), ['one']);
	});

	it('retries a failed tuner acquisition and records bytes while SQLite still has a writer', async function() {
		setup(['one']);
		tunerUnavailable = true;
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		tunerUnavailable = false;
		checkReserves(); // The five-second backoff has not elapsed.
		assert.equal(tunerAttempts, 1);
		locker.db.exec('BEGIN IMMEDIATE');
		retries.shift()(); // End the backoff; clearing the published preparation cannot commit.
		checkReserves();
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(tunerAttempts, 2);
		assert.equal(outputs.length, 1);
		const closed = once(outputs[0], 'close');
		inputs.get('one').end('recorded under lock');
		await closed;
		assert.deepEqual(programIds('recorded'), []);
		locker.db.exec('COMMIT');
		assert.equal(retries.length, 2);
		retries.shift()();
		retries.shift()();
		assert.equal(fs.readFileSync(locker.read('recorded')[0].recorded, 'utf8'), 'recorded under lock');
		assert.deepEqual(programIds('recording'), []);
	});

	for (const action of ['stop and reserve again', 'unreserve']) {
		it('checks a committed ' + action + ' before retrying an unpublished tuner failure', async function() {
			setup(['one']);
			locker.replace('schedule', [{ programs: locker.read('reserves') }]);
			tunerUnavailable = true;
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			if (action === 'stop and reserve again') requestStop(locker, 'one');
			changeReservation(locker, 'unreserve', 'one');
			if (action === 'stop and reserve again') changeReservation(locker, 'reserve', 'one');
			locker.db.exec('BEGIN IMMEDIATE');
			retries.shift()();
			tunerUnavailable = false;
			checkReserves(); // No watch notifications have been delivered yet.
			assert.equal(tunerAttempts, 1);
			locker.db.exec('COMMIT');
			retries.shift()();
			checkReserves();
			if (action === 'unreserve') {
				assert.equal(tunerAttempts, 1);
				return;
			}
			await new Promise(resolve => setImmediate(resolve));
			onStoreChange('recording');
			assert.equal(tunerAttempts, 2);
			assert.equal(inputs.get('one').stopSignal.aborted, false);
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('fresh reservation');
			await closed;
		});
	}

	it('delivers a stop accepted after the tuner retry but before its live state is published', async function() {
		setup(['one']);
		tunerUnavailable = true;
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		locker.db.exec('BEGIN IMMEDIATE');
		retries.shift()();
		tunerUnavailable = false;
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		locker.db.exec('COMMIT');
		requestStop(locker, 'one');
		retries.shift()();
		onStoreChange('recording');
		assert.equal(inputs.get('one').stopSignal.aborted, true);
		const closed = once(outputs[0], 'close');
		inputs.get('one').end();
		await closed;
		assert.deepEqual(programIds('reserves'), []);
	});

	async function stopUnpublishedRetry(manual, gap) {
		setup(['one']);
		now = Date.now();
		const original = { ...locker.read('reserves')[0], start: now, end: now + 8000 };
		if (!manual) delete original.isManualReserved;
		locker.replace('reserves', [original]);
		onStoreChange('reserves');
		tunerUnavailable = true;
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));

		const shifted = { ...original, start: original.end + gap, end: original.end + 60000 };
		locker.replace('schedule', [{ programs: [shifted] }]);
		locker.replace('reserves', [shifted]);
		locker.db.exec('BEGIN IMMEDIATE');
		onStoreChange('reserves');
		now += 5000;
		retries.shift()(); // Release the failed preparation while the DB still shows its times.
		tunerUnavailable = false;
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(tunerAttempts, 2);
		const stream = inputs.get('one');
		const closed = once(outputs[0], 'close');
		stream.stopSignal.addEventListener('abort', () => stream.destroy(), { once: true });
		locker.db.exec('COMMIT');
		assert.equal(requestStop(locker, 'one').start, original.start);
		return { stream, closed, shifted };
	}

	for (const manual of [false, true]) {
		for (const gap of [0, 4000]) {
			it('stops an unpublished ' + (manual ? 'manual' : 'automatic') + ' retry shifted past the old slot by ' + gap + ' ms', async function() {
				const { stream, closed, shifted } = await stopUnpublishedRetry(manual, gap);
				if (gap === 0) retries.shift()(); // Publish first. The other case delivers stop to the old row.
				onStoreChange('recording');
				assert.equal(stream.stopSignal.aborted, true);
				await closed;
				for (const retry of retries.splice(0)) retry();
				assert.deepEqual(locker.db.prepare('SELECT * FROM recording_stops').all(), []);
				assert.deepEqual(programIds('recording'), []);
				const [history] = locker.read('recorded');
				assert.equal(history.start, shifted.start);
				assert.equal(fs.statSync(history.recorded).size, 0);
				if (manual) assert.deepEqual(programIds('reserves'), []);
				else assert.equal(locker.read('reserves')[0].isSkip, true);
			});
		}
	}

	it('starts a new manual reservation made before the postponed retry acknowledges its stop', async function() {
		const { closed } = await stopUnpublishedRetry(true, 4000);
		changeReservation(locker, 'unreserve', 'one');
		changeReservation(locker, 'reserve', 'one');
		retries.shift()();
		onStoreChange('recording');
		await closed;
		assert.deepEqual(programIds('reserves'), ['one']);
		assert.deepEqual(locker.db.prepare('SELECT * FROM recording_stops').all(), []);
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(tunerAttempts, 3);
		const fresh = inputs.get('one');
		assert.equal(fresh.stopSignal.aborted, false);
		const finished = once(outputs[1], 'close');
		fresh.end('new reservation');
		await finished;
		assert.equal(fs.readFileSync(locker.read('recorded')[0].recorded, 'utf8'), 'new reservation');
	});

	it('starts scheduled streams before a startup writer releases SQLite', async function() {
		setup(['one', 'two'], fs, true);
		assert.equal(retries.length, 1);
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(outputs.length, 2);
		onStoreChange('recording');
		inputs.get('two').write('while locked');
		const firstClosed = once(outputs[0], 'close');
		inputs.get('one').end('first');
		await firstClosed;
		locker.db.exec('COMMIT');
		retries.pop()(); // Finish the first stream before publishing the new operator's live state.
		retries.shift()();
		assert.deepEqual(programIds('recording'), ['two']);
		assert.equal(locker.read('recording')[0].abort, undefined);
		assert.deepEqual(programIds('recorded'), ['one']);
		const secondClosed = once(outputs[1], 'close');
		inputs.get('two').end();
		await secondClosed;
		assert.equal(fs.readFileSync(locker.read('recorded')[1].recorded, 'utf8'), 'while locked');
	});

	it('honors a new stop accepted before the first live-state write succeeds', async function() {
		setup(['one', 'two'], fs, true);
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		locker.db.exec('COMMIT');
		requestStop(locker, 'two'); // The previous operator had already set abort on this airing.
		onStoreChange('recording');
		retries.shift()();
		assert.equal(locker.read('recording').find(item => item.id === 'two').abort, true);
		onStoreChange('recording');
		assert.equal(inputs.get('two').stopSignal.aborted, true);
		assert.equal(inputs.get('one').stopSignal.aborted, false);
		const closed = outputs.map(output => once(output, 'close'));
		for (const input of inputs.values()) input.end();
		await Promise.all(closed);
	});

	it('resumes after a first write error while SQLite still has a writer', async function() {
		let full = true;
		setup(['one'], { ...fs, write(fd, buffer, offset, length, position, callback) {
			if (full) return callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' }), 0);
			fs.write(fd, buffer, offset, length, position, callback);
		} });
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		const failed = new Promise(resolve => outputs[0].once('close', resolve));
		locker.db.exec('BEGIN IMMEDIATE');
		inputs.get('one').write('lost');
		await failed;
		assert.deepEqual(programIds('recorded'), []);
		assert.deepEqual(programIds('reserves'), ['one']);
		assert.deepEqual(postprocessed, []);

		full = false;
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(tunerAttempts, 2);
		const closed = once(outputs[1], 'close');
		inputs.get('one').end('resumed');
		await closed;
		assert.equal(fs.readFileSync(locker.read('recording')[0].recorded, 'utf8'), 'resumed');
		locker.db.exec('COMMIT');
		for (const retry of retries.splice(0)) retry();
		assert.equal(fs.readFileSync(locker.read('recorded')[0].recorded, 'utf8'), 'resumed');
		assert.deepEqual(programIds('recording'), []);
		assert.deepEqual(programIds('reserves'), []);
		assert.equal(postprocessed.length, 1);
	});

	it('honors an accepted stop after the first write fails under a SQLite writer', async function() {
		setup(['one'], { ...fs, write(fd, buffer, offset, length, position, callback) {
			callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' }), 0);
		} });
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		requestStop(locker, 'one'); // The recording watcher has not delivered this stop yet.
		locker.db.exec('BEGIN IMMEDIATE');
		const failed = new Promise(resolve => outputs[0].once('close', resolve));
		inputs.get('one').write('lost');
		await failed;
		checkReserves();
		assert.equal(tunerAttempts, 1);
		locker.db.exec('COMMIT');
		retries.shift()();
		assert.deepEqual(programIds('reserves'), []);
		assert.deepEqual(programIds('recorded'), []);
		assert.deepEqual(programIds('recording'), []);
	});

	for (const manual of [true, false]) {
		it('consumes a stopped ' + (manual ? 'manual' : 'automatic') + ' preparation and accepts a fresh attempt', async function() {
			setup(['one']);
			const [program] = locker.read('reserves');
			if (!manual) {
				delete program.isManualReserved;
				locker.replace('reserves', [program]);
				onStoreChange('reserves');
			}
			locker.replace('schedule', [{ programs: [program] }]);
			checkReserves();
			const first = inputs.get('one');
			requestStop(locker, 'one');
			locker.db.exec('BEGIN IMMEDIATE');
			onStoreChange('recording');
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(first.destroyed, true);
			assert.equal(outputs.length, 0);
			checkReserves();
			assert.equal(inputs.get('one'), first);
			locker.db.exec('COMMIT');
			retries.shift()();
			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(programIds('recorded'), []);
			assert.deepEqual(locker.db.prepare('SELECT * FROM recording_stops').all(), []);
			if (manual) assert.deepEqual(programIds('reserves'), []);
			else assert.equal(locker.read('reserves')[0].isSkip, true);
			checkReserves();
			assert.equal(inputs.get('one'), first);
			changeReservation(locker, manual ? 'reserve' : 'unskip', 'one');
			onStoreChange('reserves');
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			onStoreChange('recording');
			assert.equal(inputs.get('one').stopSignal.aborted, false);
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('new attempt');
			await closed;
			assert.deepEqual(programIds('recorded'), ['one']);
		});
	}

	for (const manual of [false, true]) {
		it('honors a postponed ' + (manual ? 'manual' : 'automatic') + ' stop after another reservation changes', async function() {
			const clock = require('node:test').mock.timers;
			clock.enable({ apis: ['Date'], now: start });
			try {
				setup(['one']);
				const [original] = locker.read('reserves');
				if (!manual) delete original.isManualReserved;
				const other = { ...original, id: 'two', start: original.end + 300000, end: original.end + 360000 };
				locker.replace('reserves', [original, other]);
				onStoreChange('reserves');
				checkReserves();
				const first = inputs.get('one');
				const postponed = { ...original, start: original.end + 60000, end: original.end + 120000 };
				locker.replace('reserves', [postponed, other]);
				clock.setTime(original.end + 1);
				changeReservation(locker, 'skip', 'two');
				requestStop(locker, 'one'); // Both edits are committed before the first notification.
				onStoreChange('reserves');
				onStoreChange('recording');
				await new Promise(resolve => setImmediate(resolve));
				assert.equal(first.stopSignal.aborted, true);
				const remaining = locker.read('reserves').find(item => item.id === 'one');
				if (manual) assert.equal(remaining, undefined);
				else assert.equal(remaining.isSkip, true);
				now = postponed.start;
				checkReserves();
				assert.equal(tunerAttempts, 1);
			} finally {
				clock.reset();
			}
		});

		for (const delivery of ['before stop', 'after stop', 'after acknowledgement']) {
			it('stops a postponed ' + (manual ? 'manual' : 'automatic') + ' reservation with the schedule notification ' + delivery, async function() {
				setup(['one']);
				now = Date.now();
				const original = { ...locker.read('reserves')[0], start: now + 10000, end: now + 70000 };
				if (!manual) delete original.isManualReserved;
				locker.replace('reserves', [original]);
				onStoreChange('reserves');
				checkReserves();
				const input = inputs.get('one');
				const postponed = { ...original, start: original.end, end: original.end + 60000 };
				locker.replace('reserves', [postponed]);
				if (delivery === 'before stop') {
					onStoreChange('reserves');
					assert.equal(locker.read('recording')[0].start, postponed.start);
				}
				requestStop(locker, 'one');
				if (delivery === 'after stop') onStoreChange('reserves');
				onStoreChange('recording');
				if (delivery === 'after acknowledgement') onStoreChange('reserves');
				await new Promise(resolve => setImmediate(resolve));
				assert.equal(input.stopSignal.aborted, true);
				assert.deepEqual(programIds('recording'), []);
				assert.deepEqual(locker.db.prepare('SELECT * FROM recording_stops').all(), []);
				if (manual) assert.deepEqual(programIds('reserves'), []);
				else assert.equal(locker.read('reserves')[0].isSkip, true);
				now = postponed.start - 10000;
				checkReserves();
				assert.equal(tunerAttempts, 1);
				assert.equal(outputs.length, 0);
			});
		}
	}

	for (const gap of [0, 4000]) {
		it('keeps a stopped manual recording closed when its reservation moves ' + gap + ' ms past its end', async function() {
			setup(['one']);
			now = Date.now();
			const original = { ...locker.read('reserves')[0], start: now, end: now + 8000 };
			locker.replace('reserves', [original]);
			onStoreChange('reserves');
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			const shifted = { ...original, start: original.end + gap, end: original.end + gap + 60000 };
			locker.replace('reserves', [shifted]);
			requestStop(locker, original.id);
			locker.db.exec('BEGIN IMMEDIATE');
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('original recording');
			await closed;
			onStoreChange('reserves');
			onStoreChange('recording');
			now = shifted.start;
			checkReserves();
			assert.equal(tunerAttempts, 1);
			assert.deepEqual(programIds('recorded'), []);
			assert.equal(locker.db.prepare('SELECT start FROM recording_stops').get().start, original.start);
			locker.db.exec('COMMIT');
			for (const retry of retries.splice(0)) retry();
			checkReserves();
			assert.equal(tunerAttempts, 1);
			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(programIds('reserves'), []);
			assert.deepEqual(locker.db.prepare('SELECT * FROM recording_stops').all(), []);
			assert.deepEqual(programIds('recorded'), ['one']);
			assert.equal(fs.readFileSync(locker.read('recorded')[0].recorded, 'utf8'), 'original recording');
		});
	}

	for (const delivery of ['before publication', 'after publication']) {
		it('delivers a stop accepted while the postponed stream is unpublished, ' + delivery, async function() {
			setup(['one']);
			now = Date.now();
			const original = { ...locker.read('reserves')[0], start: now, end: now + 8000, recordedFormat: '<id>.ts' };
			locker.replace('reserves', [original]);
			onStoreChange('reserves');
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			const shifted = { ...original, start: original.end + 4000, end: original.end + 64000 };
			locker.replace('reserves', [shifted]);
			locker.db.exec('BEGIN IMMEDIATE');
			const firstClosed = once(outputs[0], 'close');
			inputs.get('one').end('original');
			await firstClosed;
			onStoreChange('reserves');
			now = shifted.start;
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(tunerAttempts, 2);
			const stream = inputs.get('one');
			const closed = once(outputs[1], 'close');
			stream.stopSignal.addEventListener('abort', () => stream.destroy(), { once: true });
			locker.db.exec('COMMIT');
			assert.equal(requestStop(locker, 'one').start, original.start);
			if (delivery === 'before publication') onStoreChange('recording');
			for (const retry of retries.splice(0)) retry(); // Commit old history and publish the new stream.
			onStoreChange('recording');
			assert.equal(stream.stopSignal.aborted, true);
			await closed;
			checkReserves();
			assert.equal(tunerAttempts, 2);
			assert.deepEqual(programIds('reserves'), []);
			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(locker.db.prepare('SELECT * FROM recording_stops').all(), []);
			const [history] = locker.read('recorded');
			assert.equal(history.start, shifted.start);
			assert.equal(fs.readFileSync(history.recorded, 'utf8'), 'original');
		});
	}

	it('keeps a pending stop through a rolled-back time change and its retry', async function() {
		setup(['one']);
		now = Date.now();
		const original = { ...locker.read('reserves')[0], start: now, end: now + 60000 };
		locker.replace('reserves', [original]);
		onStoreChange('reserves');
		checkReserves();
		const postponed = { ...original, start: original.end + 60000, end: original.end + 120000 };
		locker.replace('reserves', [postponed]);
		requestStop(locker, original.id);
		locker.db.exec('BEGIN'); // Allow the operator to write, but block its COMMIT.
		assert.equal(locker.read('recording')[0].start, original.start);
		onStoreChange('reserves');
		assert.equal(retries.length, 1);
		locker.db.exec('COMMIT');
		assert.equal(locker.db.prepare('SELECT start FROM recording_stops').get().start, original.start);
		retries.shift()();
		assert.equal(locker.read('recording')[0].start, postponed.start);
		assert.equal(locker.db.prepare('SELECT start FROM recording_stops').get().start, postponed.start);
		onStoreChange('recording');
		await new Promise(resolve => setImmediate(resolve));
		now = postponed.start;
		checkReserves();
		assert.equal(tunerAttempts, 1);
		assert.deepEqual(programIds('reserves'), []);
	});

	it('finishes with corrected metadata and consumes a stop addressed to the published times', async function() {
		setup(['one']);
		now = Date.now();
		const original = { ...locker.read('reserves')[0], start: now, end: now + 60000 };
		locker.replace('reserves', [original]);
		onStoreChange('reserves');
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		const shifted = { ...original, start: original.end, end: original.end + 60000, title: 'Updated' };
		locker.replace('reserves', [shifted]);
		requestStop(locker, original.id);
		locker.db.exec('BEGIN IMMEDIATE');
		onStoreChange('reserves');
		onStoreChange('recording');
		const input = inputs.get('one');
		assert.equal(input.stopSignal.aborted, true);
		const closed = once(outputs[0], 'close');
		input.end('saved bytes');
		await closed;
		locker.db.exec('COMMIT');
		for (const retry of retries.splice(0)) retry();
		const [history] = locker.read('recorded');
		assert.equal(history.title, shifted.title);
		assert.equal(history.start, shifted.start);
		assert.equal(fs.readFileSync(history.recorded, 'utf8'), 'saved bytes');
		assert.deepEqual(postprocessed, [history]);
		assert.deepEqual(programIds('recording'), []);
		assert.deepEqual(programIds('reserves'), []);
		assert.deepEqual(locker.db.prepare('SELECT * FROM recording_stops').all(), []);
	});

	for (const manual of [false, true]) {
		it('records the next airing when a stopped ' + (manual ? 'manual' : 'automatic') + ' preparation has expired and its ID is reused', async function() {
			setup(['one']);
			now = Date.now() - 120000;
			const original = { ...locker.read('reserves')[0], start: now, end: now + 60000 };
			if (!manual) delete original.isManualReserved;
			locker.replace('reserves', [original]);
			onStoreChange('reserves');
			checkReserves();
			now = Date.now();
			const next = { ...original, start: now + 10000, end: now + 70000 };
			locker.replace('reserves', [next]);
			onStoreChange('reserves');
			assert.equal(locker.read('recording')[0].start, original.start);
			requestStop(locker, original.id);
			onStoreChange('recording');
			await new Promise(resolve => setImmediate(resolve));
			assert.deepEqual(locker.read('reserves'), [next]);
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(tunerAttempts, 2);
			const closed = once(outputs[0], 'close');
			inputs.get('one').end('later airing');
			await closed;
			assert.equal(locker.read('recorded')[0].start, next.start);
		});
	}

	it('preserves a manual reservation recreated before its previous preparation acknowledges stop', async function() {
		setup(['one']);
		locker.replace('schedule', [{ programs: locker.read('reserves') }]);
		checkReserves();
		requestStop(locker, 'one');
		changeReservation(locker, 'unreserve', 'one');
		changeReservation(locker, 'reserve', 'one');
		requestStop(locker, 'one'); // Repeated stop of the still-published attempt.
		onStoreChange('recording');
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(outputs.length, 0);
		assert.deepEqual(programIds('reserves'), ['one']);
		assert.deepEqual(programIds('recording'), []);
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(locker.read('recording')[0].abort, undefined);
		const closed = once(outputs[0], 'close');
		inputs.get('one').end('re-reserved');
		await closed;
	});

	for (const expired of [true, false]) {
		it('preserves bytes after a write failure ' + (expired ? 'at the end of the broadcast' : 'before retrying the broadcast'), async function() {
			let full = false;
			const written = Promise.withResolvers();
			setup(['one'], { ...fs, write(fd, buffer, offset, length, position, callback) {
				if (full) return callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' }), 0);
				fs.write(fd, buffer, offset, length, position, (...args) => { callback(...args); written.resolve(); });
			} });
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			inputs.get('one').write('saved');
			await written.promise;
			full = true;
			if (expired) now = locker.read('reserves')[0].end;
			locker.db.exec('BEGIN IMMEDIATE');
			const closed = new Promise(resolve => outputs[0].once('close', resolve));
			inputs.get('one').end('lost');
			await closed;
			assert.deepEqual(programIds('recorded'), []);
			locker.db.exec('COMMIT');
			retries.shift()();
			const [partial] = locker.read('recorded');
			assert.ok(!Object.hasOwn(partial, 'isPartial'));
			assert.equal(fs.readFileSync(partial.recorded, 'utf8'), 'saved');
			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(postprocessed, []);
			assert.deepEqual(programIds('reserves'), expired ? [] : ['one']);
			if (!expired) {
				full = false;
				checkReserves();
				await new Promise(resolve => setImmediate(resolve));
				const retried = once(outputs[1], 'close');
				inputs.get('one').end('again');
				await retried;
				assert.deepEqual(programIds('recorded'), ['one']);
				assert.equal(fs.readFileSync(partial.recorded, 'utf8'), 'savedagain');
				assert.ok(!Object.hasOwn(locker.read('recorded')[0], 'isPartial'));
				assert.deepEqual(postprocessed, locker.read('recorded'));
				assert.deepEqual(programIds('reserves'), []);
			}
		});
	}

	for (const result of ['automatic retry', 'manual retry', 'overwritten prefix']) {
		it('handles a deletion racing an active recording write after restart: ' + result, async function() {
			let diskFull = false;
			let written = Promise.withResolvers();
			setup(['one'], { ...fs, write(fd, buffer, offset, length, position, callback) {
				if (diskFull) return callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' }), 0);
				fs.write(fd, buffer, offset, length, position, (...args) => { callback(...args); written.resolve(); });
			}, writev(fd, buffers, position, done) {
				// Force a short vector write and let the stream retry the remaining bytes.
				fs.writev(fd, [buffers[0].subarray(0, 4)], position, (error, count) => done(error, count, buffers));
			} });
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			inputs.get('one').write(Buffer.alloc(300000, 65));
			await written.promise;
			diskFull = true;
			const failed = new Promise(resolve => outputs[0].once('close', resolve));
			inputs.get('one').end('lost');
			await failed;
			const [partial] = locker.read('recorded');
			fs.chmodSync(partial.recorded, 0o600);
			diskFull = false;
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			const input = inputs.get('one');
			written = Promise.withResolvers();
			input.write('first append');
			await written.promise;
			let raced = false;
			const deletions = new RecordingDeletions(locker, root, { ...fs, read(...args) {
				assert.equal(locker.db.isTransaction, false);
				raced = true;
				written = Promise.withResolvers();
				input.write('concurrent append');
				written.promise.then(() => fs.read(...args));
			} });
			const manual = service => service.deleteManual(() => locker.read('recorded')[0], fn => locker.transaction(fn));
			if (result === 'manual retry') await assert.rejects(manual(deletions), { status: 409 });
			else await deletions.removeOldest(error => assert.equal(error.status, 409));
			assert.ok(raced);
			assert.equal(deletions.pending()[0].contentHash, null);
			if (result === 'overwritten prefix') {
				const fd = fs.openSync(partial.recorded, 'r+');
				try { fs.writeSync(fd, Buffer.from('X'), 0, 1, 123456); }
				finally { fs.closeSync(fd); }
			}
			locker.db.exec('BEGIN IMMEDIATE');
			const closed = once(outputs[1], 'close');
			outputs[1].cork();
			input.write('vector write');
			input.end('final append');
			outputs[1].uncork();
			await closed;
			locker.db.exec('COMMIT');
			boot(); // Replay the journal from a new connection before reconsidering the deletion.
			fs.chmodSync(partial.recorded, 0o400); // A postprocessing hook can adjust permissions.
			// An ordinary history update must preserve the writer's private checksums.
			locker.replace('recorded', locker.read('recorded').map(item => ({ ...item, isRemoved: false })));
			const restarted = new RecordingDeletions(locker, root);
			const fail = error => { throw error; };
			restarted.recover(fail);
			await restarted.removeOldest(fail, () => false);
			assert.ok(fs.existsSync(partial.recorded));
			const newer = { id: 'two', recorded: path.join(root, 'newer.ts') };
			fs.writeFileSync(newer.recorded, 'newer');
			locker.addToHistory(newer);
			if (result === 'overwritten prefix') {
				await restarted.removeOldest(error => assert.equal(error.status, 409));
				assert.equal(fs.readFileSync(partial.recorded)[123456], 88);
				assert.deepEqual(programIds('recorded'), ['one']);
				assert.equal(restarted.pending().length, 1);
			} else {
				if (result === 'manual retry') await manual(restarted);
				else await restarted.removeOldest(fail);
				assert.equal(fs.existsSync(partial.recorded), false);
				assert.deepEqual(locker.read('recorded'), [newer]);
				assert.equal(fs.readFileSync(newer.recorded, 'utf8'), 'newer');
				assert.deepEqual(restarted.pending(), []);
			}
		});
	}

	for (const stop of [false, true]) {
		it('resumes a journaled partial recording under a write lock and ' + (stop ? 'honors a stop' : 'commits both segments in order'), async function() {
			let full = false;
			const written = Promise.withResolvers();
			setup(['one'], { ...fs, write(fd, buffer, offset, length, position, callback) {
				if (full) return callback(Object.assign(new Error('disk full'), { code: 'ENOSPC' }), 0);
				fs.write(fd, buffer, offset, length, position, (...args) => { callback(...args); written.resolve(); });
			} });
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			inputs.get('one').write('first');
			await written.promise;
			full = true;
			locker.db.exec('BEGIN IMMEDIATE');
			const failed = new Promise(resolve => outputs[0].once('close', resolve));
			inputs.get('one').end('lost');
			await failed;

			full = false;
			checkReserves();
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			assert.equal(tunerAttempts, 2);
			assert.deepEqual(programIds('recorded'), []);
			const input = inputs.get('one');
			const closed = once(outputs[1], 'close');
			input.write('second');
			if (stop) {
				locker.db.exec('COMMIT');
				retries.pop()(); // Publish the new live recording before committing the old segment.
				requestStop(locker, 'one');
				retries.shift()();
				assert.equal(locker.read('recording')[0].abort, true);
				assert.deepEqual(programIds('reserves'), ['one']);
				onStoreChange('recording');
				assert.equal(input.stopSignal.aborted, true);
			}
			input.end();
			await closed;
			if (!stop) {
				locker.db.exec('COMMIT');
				for (const retry of retries.splice(0)) retry();
			}
			const history = locker.read('recorded');
			assert.equal(history.length, 1);
			assert.ok(!Object.hasOwn(history[0], 'isPartial'));
			assert.equal(fs.readFileSync(history[0].recorded, 'utf8'), 'firstsecond');
			assert.deepEqual(postprocessed, history);
			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(programIds('reserves'), []);
		});
	}

	it('records a later airing with the same ID while the first history commit is pending', async function() {
		const closing = Promise.withResolvers();
		let delayClose = true;
		setup(['one'], { ...fs, close(fd, callback) {
			if (delayClose) closing.resolve(() => fs.close(fd, callback));
			else fs.close(fd, callback);
		} });
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		const [original] = locker.read('reserves');
		const later = { ...original, title: 'Next', start: original.end, end: original.end + 60000 };
		locker.replace('reserves', [original, later]);
		onStoreChange('reserves');
		locker.db.exec('BEGIN IMMEDIATE');
		const closed = once(outputs[0], 'close');
		inputs.get('one').end('today');
		const release = await closing.promise;
		now = later.start - 1000; // Both reservations are inside the preparation window.
		checkReserves();
		assert.equal(tunerAttempts, 1, 'the first output is still open');
		delayClose = false;
		release();
		await closed;
		checkReserves();
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(tunerAttempts, 2);
		assert.deepEqual(locker.read('recorded'), []);
		const secondClosed = once(outputs[1], 'close');
		inputs.get('one').write('tomorrow');
		locker.db.exec('COMMIT');
		// The second file can close before the first completion's retry timer runs.
		inputs.get('one').end();
		await secondClosed;
		assert.deepEqual(locker.read('reserves'), [original, later]);
		for (const retry of retries.splice(0)) retry();
		const history = locker.read('recorded');
		assert.deepEqual(history.map(p => p.id), ['one-' + original.start.toString(36), 'one']);
		assert.deepEqual(history.map(p => p.start), [original.start, later.start]);
		assert.deepEqual(history.map(p => p.title), [original.title, later.title]);
		assert.deepEqual(history.map(p => fs.readFileSync(p.recorded, 'utf8')), ['today', 'tomorrow']);
		assert.deepEqual(postprocessed.map(p => p.start), [original.start, later.start]);
		assert.deepEqual(locker.read('recording'), []);
		assert.deepEqual(locker.read('reserves'), []);
	});

	for (const endsUnderLock of [false, true]) {
		it(endsUnderLock ? 'keeps a completed recording out of a delayed live update' :
			'continues recording and publishes its path once SQLite is writable', async function() {
			setup(['one']);
			checkReserves();
			// Take the lock after preparation succeeds and before the stream promise resolves.
			locker.db.exec('BEGIN IMMEDIATE');
			await new Promise(resolve => setImmediate(resolve));
			const input = inputs.get('one');
			assert.equal(input.destroyed, false);
			assert.equal(retries.length, 1);
			const closed = once(outputs[0], 'close');
			input.write('before-');
			if (!endsUnderLock) {
				locker.db.exec('COMMIT');
				retries.shift()();
				assert.ok(fs.existsSync(locker.read('recording')[0].recorded));
			}
			input.end('end');
			await closed;
			if (endsUnderLock) {
				assert.deepEqual(locker.read('recorded'), []);
				locker.db.exec('COMMIT');
				assert.equal(retries.length, 2);
				retries.pop()(); // Complete the recording first.
				retries.shift()(); // Then run the pending live update.
			}
			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(programIds('reserves'), []);
			assert.deepEqual(programIds('recorded'), ['one']);
			assert.equal(fs.readFileSync(locker.read('recorded')[0].recorded, 'utf8'), 'before-end');
			assert.equal(retries.length, 0);
		});
	}

	it('drains three files and retries all history commits before exiting on SIGQUIT', async function() {
		const ids = ['one', 'two', 'three'];
		setup(ids);
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(programIds('recording'), ids);
		const closed = outputs.map(output => once(output, 'close'));
		for (const [id, stream] of inputs) stream.write(id + '-video');
		locker.db.exec('BEGIN IMMEDIATE');
		service.emit('SIGQUIT');
		service.emit('SIGQUIT');
		await Promise.all(closed);
		assert.deepEqual(exits, []);
		assert.deepEqual(programIds('recorded'), []);
		assert.equal(retries.length, 3);

		locker.db.exec('COMMIT');
		retries.shift()();
		retries.shift()();
		assert.equal(programIds('recorded').length, 2);
		assert.deepEqual(exits, []);
		retries.shift()();
		assert.equal(exits.length, 1);
		assert.deepEqual(exits[0], { code: 0, closed: true, recording: [], recorded: programIds('recorded') });
		assert.deepEqual(programIds('recorded').sort(), [...ids].sort());
		assert.deepEqual(programIds('reserves'), []);
		for (const { id, recorded } of locker.read('recorded')) {
			assert.equal(fs.readFileSync(recorded, 'utf8'), id + '-video');
		}
	});

	it('waits for a delayed file close even when SQLite can commit immediately', async function() {
		const closing = Promise.withResolvers();
		setup(['one'], { ...fs, close(fd, callback) { closing.resolve(() => fs.close(fd, callback)); } });
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		inputs.get('one').write('buffered');
		const closed = once(outputs[0], 'close');
		inputs.get('one').end();
		const release = await closing.promise;
		service.emit('SIGTERM');
		assert.deepEqual(exits, []);
		assert.deepEqual(programIds('recorded'), []);
		release();
		await closed;
		assert.deepEqual(exits, [{ code: 0, closed: true, recording: [], recorded: ['one'] }]);
	});

	it('cancels pending preparations and keeps their reservations for the next start', async function() {
		setup(['one']);
		checkReserves();
		const original = inputs.get('one');
		locker.db.exec('BEGIN IMMEDIATE');
		service.emit('SIGINT'); // Stream requested, but its promise has not been delivered.
		checkReserves();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(inputs.get('one'), original);
		assert.equal(original.destroyed, true);
		assert.equal(outputs.length, 0);
		assert.deepEqual(exits, []);
		locker.db.exec('COMMIT');
		assert.equal(retries.length, 1);
		retries.shift()();
		assert.deepEqual(exits, [{ code: 0, closed: true, recording: [], recorded: [] }]);
		assert.deepEqual(programIds('reserves'), ['one']);
	});

	for (const locked of [false, true]) {
		it('records three 19:00 reservations in one timer tick ' + (locked ? 'with a SQLite writer' : 'without contention'), async function() {
			const ids = ['one', 'two', 'three'];
			setup(ids);
			if (locked) locker.db.exec('BEGIN IMMEDIATE');
			checkReserves();
			await new Promise(resolve => setImmediate(resolve));
			assert.deepEqual([...inputs.keys()], ids);
			assert.equal(outputs.length, 3);
			const closed = outputs.map(output => once(output, 'close'));
			for (const [id, stream] of inputs) stream.write(id + '-start');
			if (locked) {
				assert.deepEqual(programIds('recording'), []);
				locker.db.exec('COMMIT');
				assert.equal(retries.length, 1);
				retries.shift()();
			}
			assert.deepEqual(programIds('recording'), ids);
			assert.equal(new Set(locker.read('recording').map(item => item.recorded)).size, 3);

			if (locked) locker.db.exec('BEGIN IMMEDIATE');
			inputs.get('one').end('-end');
			await closed[0];
			for (const id of ['two', 'three']) inputs.get(id).write('-middle');
			if (locked) {
				assert.deepEqual(programIds('recorded'), []);
				locker.db.exec('COMMIT');
				assert.equal(retries.length, 1);
				retries.shift()();
			}
			assert.deepEqual(programIds('recorded'), ['one']);
			assert.deepEqual(programIds('recording'), ['two', 'three']);
			assert.deepEqual(programIds('reserves'), ['two', 'three']);
			inputs.get('two').end('-end');
			inputs.get('three').end('-end');
			await Promise.all(closed);

			assert.deepEqual(programIds('recording'), []);
			assert.deepEqual(programIds('reserves'), []);
			assert.deepEqual(programIds('recorded').sort(), [...ids].sort());
			for (const { id, recorded } of locker.read('recorded')) {
				const expected = id + (id === 'one' ? '-start-end' : '-start-middle-end');
				assert.equal(fs.readFileSync(recorded, 'utf8'), expected);
			}
			assert.equal(retries.length, 0);
		});
	}
});
