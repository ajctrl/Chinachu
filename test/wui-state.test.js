'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { on, once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { MessageChannel, Worker } = require('node:worker_threads');
const { stateFixture } = require('./helpers/state');
const { RecordingDeletions } = require('../lib/recording-deletions');
const { openRecordingFile } = require('../common/lib/recording-path');

describe('schedule response snapshot', function () {
	it('releases SQLite before encoding and skips schedule reads for plain HEAD and 304', async function () {
		const fixture = stateFixture();
		try {
			const reader = fixture.open(), writer = fixture.open();
			const first = [{ programs: [{ id: 'first' }] }], next = [{ programs: [{ id: 'next' }] }];
			writer.replace('schedule', first);
			writer.db.exec('PRAGMA busy_timeout = 0');
			const { Script } = require('node:vm');
			const script = new Script(fs.readFileSync(require.resolve('../api/script-schedule.vm.js'), 'utf8'));
			const zlib = require('node:zlib');
			const read = reader.read.bind(reader);
			let reads = 0;
			reader.read = name => {
				assert.ok(reader.db.isTransaction);
				reads++;
				return read(name);
			};
			async function request(method, encoding, headers = {}, stringify = JSON.stringify) {
				const done = Promise.withResolvers();
				const result = { headers: {} };
				script.runInNewContext({ store: reader, request: { method, encoding, headers }, JSON: { stringify }, zlib,
					response: {
						setHeader(key, value) { result.headers[key] = value; },
						head(status) { result.status = status; },
						end: done.resolve, error: done.reject
					}
				});
				result.body = await done.promise;
				return result;
			}
			const head = await request('HEAD', '');
			assert.equal(head.status, 200);
			assert.equal(head.body, undefined);
			const headers = { 'if-none-match': head.headers.etag };
			for (const method of ['HEAD', 'GET']) assert.equal((await request(method, 'deflate', headers)).status, 304);
			assert.equal(reads, 0);
			const get = await request('GET', '', {}, value => {
				writer.replace('schedule', next);
				return JSON.stringify(value);
			});
			assert.equal(get.headers.etag, head.headers.etag);
			assert.deepEqual(JSON.parse(get.body), first);
			const zipped = await request('GET', 'deflate', headers);
			const zippedHead = await request('HEAD', 'deflate', headers);
			assert.notEqual(zipped.headers.etag, get.headers.etag);
			assert.deepEqual(JSON.parse(zlib.inflateSync(zipped.body)), next);
			assert.equal(zippedHead.headers['content-length'], zipped.body.length);
			assert.equal(zippedHead.body, undefined);
		} finally { fixture.close(); }
	});
});

describe('WUI writes during recording verification', function () {
	it('allows writes during a history scan and cleans the latest revision', async function () {
		this.timeout(6000);
		const fixture = stateFixture();
		const db = fixture.open();
		const root = fixture.root;
		const { port1, port2 } = new MessageChannel();
		let worker;
		try {
			fs.symlinkSync(path.resolve(__dirname, '../api'), path.join(root, 'api'));
			fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ recordedDir: root }));
			const missing = { id: 'gone', recorded: path.join(root, 'gone.ts') };
			const existing = { id: 'new', recorded: path.join(root, 'new.ts') };
			fs.writeFileSync(existing.recorded, 'new');
			db.replace('recorded', [missing]);
			db.replace('recording', [{ id: 'live', start: 20, end: 100, isManualReserved: true }]);
			worker = new Worker(`
				const { workerData } = require('node:worker_threads');
				const fs = require('node:fs');
				const exists = fs.exists;
				fs.exists = (...args) => {
					fs.exists = exists;
					workerData.gate.postMessage('scanning');
					workerData.gate.once('message', () => exists(...args));
				};
				require(workerData.module);
			`, { eval: true, workerData: { root, role: 'writer', gate: port2, module: require.resolve('../lib/wui-state-worker') }, transferList: [port2] });
			const signal = AbortSignal.timeout(4500);
			const messages = on(worker, 'message', { signal });
			const next = async () => (await messages.next()).value[0];
			assert.ok((await next()).ready);
			const scan = once(port1, 'message', { signal });
			const deadline = performance.now() + 10000;
			worker.postMessage({ id: 1, script: 'recorded', deadline, request: { method: 'PUT' } });
			await scan;
			db.db.exec('PRAGMA busy_timeout = 0');
			db.replace('recorded', [missing, existing]);
			worker.postMessage({ historyFlag: { revision: db.revision('recorded').revision, index: 1, isRemoved: false } });
			worker.postMessage({ id: 2, script: 'recording-program', deadline, request: { method: 'DELETE', param: { id: 'live' } } });
			const stop = await next();
			assert.equal(stop.id, 2);
			assert.equal(stop.result.status, 200);
			port1.postMessage('resume');
			const cleanup = await next();
			assert.equal(cleanup.id, 1);
			assert.equal(cleanup.result.status, 200);
			const kept = [{ ...existing, isRemoved: false }];
			assert.deepEqual(JSON.parse(cleanup.result.body), kept);
			assert.deepEqual(db.read('recorded'), kept);
			await messages.return();
		} finally {
			port1.close();
			if (worker) await worker.terminate();
			fixture.close();
		}
	});

	it('commits an unrelated stop before the file read resumes and drains the pending deletion', async function () {
		this.timeout(6000);
		const fixture = stateFixture();
		const db = fixture.open();
		const { port1, port2 } = new MessageChannel();
		let worker;
		try {
			const root = fixture.root;
			fs.symlinkSync(path.resolve(__dirname, '../api'), path.join(root, 'api'));
			fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ recordedDir: root }));
			const program = { id: 'old', start: 10, recorded: path.join(root, 'old.ts') };
			const live = { id: 'live', start: 20, end: 100, isManualReserved: true };
			fs.writeFileSync(program.recorded, 'first');
			db.replace('recorded', [program]);
			db.replace('recording', [program, live]);

			worker = new Worker(`
				const { workerData } = require('node:worker_threads');
				const fs = require('node:fs');
				const read = fs.read;
				fs.read = (...args) => {
					workerData.gate.postMessage('reading');
					workerData.gate.once('message', () => read(...args));
				};
				require(workerData.module);
			`, { eval: true, workerData: { root, role: 'writer', gate: port2, module: require.resolve('../lib/wui-state-worker') }, transferList: [port2] });
			const signal = AbortSignal.timeout(4500);
			const messages = on(worker, 'message', { signal });
			const next = async () => (await messages.next()).value[0];
			assert.ok((await next()).ready);
			const blocked = once(port1, 'message', { signal });
			const remove = (id, script, programId) => worker.postMessage({ id, script, deadline: performance.now() + 10000,
				request: { method: 'DELETE', param: { id: programId } } });
			remove(1, 'recorded-program', program.id);
			await blocked;
			remove(2, 'recording-program', live.id);
			worker.postMessage({ id: 3, drain: true });
			const stop = await next();
			assert.equal(stop.id, 2);
			assert.equal(stop.result.status, 200);
			assert.ok(db.read('recording').find(item => item.id === live.id).abort);

			port1.postMessage('resume');
			const deletion = await next();
			assert.equal(deletion.id, 1);
			assert.equal(deletion.error.status, 409);
			assert.equal((await next()).id, 3);
			assert.ok(new RecordingDeletions(db, root).pending()[0].contentHash);
			await messages.return();
		} finally {
			port1.close();
			if (worker) await worker.terminate();
			fixture.close();
		}
	});
});

describe('WUI database contention over HTTP', function () {
	this.timeout(15000);
	let fixture, db, child, exited, base;
	beforeEach(async function () {
		fixture = stateFixture();
		const root = fixture.root;
		db = fixture.open();
		const repo = path.join(__dirname, '..');
		for (const item of ['api', 'lib', 'web', 'node_modules', 'package.json', 'processes.json']) {
			fs.symlinkSync(path.join(repo, item), path.join(root, item));
		}
		fs.copyFileSync(path.join(repo, 'app-wui.js'), path.join(root, 'app-wui.js'));
		fs.mkdirSync(path.join(root, 'log'));
		const probe = net.createServer();
		probe.listen(0, '127.0.0.1');
		await once(probe, 'listening');
		const port = probe.address().port;
		await new Promise(resolve => probe.close(resolve));
		fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
			uid: process.getuid(), gid: process.getgid(), wuiPort: port, wuiUsers: [], recordedDir: root
		}));
		base = 'http://127.0.0.1:' + port + '/api/';
		child = spawn(process.execPath, ['app-wui.js'], {
			cwd: root, env: { ...process.env, pm_id: '' }, stdio: ['ignore', 'pipe', 'pipe']
		});
		exited = once(child, 'exit');
		let logs = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { logs += part; });
		for (let i = 0; i < 100 && !logs.includes('backend listening on'); i++) {
			assert.equal(child.exitCode, null, logs);
			await delay(30);
		}
		assert.match(logs, /backend listening on/);
	});
	afterEach(async function () {
		if (db?.db.isTransaction) db.db.exec('ROLLBACK');
		if (child && child.exitCode === null && !child.signalCode) child.kill('SIGQUIT');
		if (exited) await exited;
		fixture.close();
	});

	function request(name, options = {}) {
		return fetch(base + name, { signal: AbortSignal.timeout(3000), ...options });
	}

	async function cleanup() {
		const res = await request('recorded.json', { method: 'PUT', headers: { 'x-requested-with': 'XMLHttpRequest' } });
		assert.equal(res.status, 200);
		return res.json();
	}

	it('saves a new detail flag once when cleanup keeps every recording', async function () {
		const program = { id: 'one', recorded: path.join(fixture.root, 'one.ts') };
		fs.writeFileSync(program.recorded, 'video');
		db.replace('recorded', [program]);
		const revision = db.revision('recorded').revision;
		const annotated = { ...program, isRemoved: false };
		for (let attempt = 0; attempt < 2; attempt++) {
			const detail = await request('recorded/one.json');
			assert.deepEqual(await detail.json(), annotated);
			assert.deepEqual(await cleanup(), [annotated]);
			assert.deepEqual(db.read('recorded'), [annotated]);
			assert.equal(db.revision('recorded').revision, revision + 1);
		}
	});

	for (const retry of [false, true]) {
		it('deletes only the requested history for a missing shared file on ' + (retry ? 'retry' : 'first request'), async function () {
			const file = path.join(fixture.root, 'shared.ts');
			const one = { id: 'one', start: 1, recorded: file };
			const two = { id: 'two', start: 2, recorded: file };
			fs.writeFileSync(file, 'shared');
			db.replace('recorded', [one, two]);
			const remove = id => request('recorded/' + id + '.json', {
				method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' }
			});
			const deletions = new RecordingDeletions(db, fixture.root);
			assert.equal((await remove(two.id)).status, 409);
			const otherRequest = deletions.pending();
			assert.equal(otherRequest.length, 1);
			if (retry) assert.equal((await remove(one.id)).status, 409);
			assert.equal(fs.readFileSync(file, 'utf8'), 'shared');
			fs.unlinkSync(file);

			assert.equal((await remove(one.id)).status, 200);
			assert.deepEqual(db.read('recorded'), [two]);
			assert.deepEqual(deletions.pending(), otherRequest);
		});
	}

	it('deletes only the requested history entry when its subdirectory has moved', async function () {
		const series = path.join(fixture.root, 'series');
		const archive = path.join(fixture.root, 'archive');
		const program = { id: 'one', start: 1, recorded: path.join(series, 'season', 'one.ts') };
		const other = { id: 'two', start: 2, recorded: path.join(series, 'season', 'two.ts') };
		fs.mkdirSync(path.dirname(program.recorded), { recursive: true });
		fs.writeFileSync(program.recorded, 'first video');
		fs.writeFileSync(other.recorded, 'second video');
		db.replace('recorded', [program, other]);
		fs.renameSync(series, archive);

		db.replace('recording', [{ ...program, id: 'live' }]);
		const busy = await request('recorded/one.json', {
			method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' }
		});
		assert.equal(busy.status, 409);
		assert.deepEqual(db.read('recorded'), [program, other]);
		db.replace('recording', []);

		const removed = await request('recorded/one.json', {
			method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' }
		});
		assert.equal(removed.status, 200);
		assert.deepEqual(await removed.json(), {});
		assert.equal((await request('recorded/one.json')).status, 404);
		assert.deepEqual(db.read('recorded'), [other]);
		assert.deepEqual(new RecordingDeletions(db, fixture.root).pending(), []);
		assert.equal(fs.readFileSync(path.join(archive, 'season', 'one.ts'), 'utf8'), 'first video');
		assert.equal(fs.readFileSync(path.join(archive, 'season', 'two.ts'), 'utf8'), 'second video');
	});

	it('keeps a deferred recording through cleanup until its original parent confirms absence', async function () {
		const archive = path.join(fixture.root, 'archive');
		const program = { id: 'one', start: 1, recorded: path.join(archive, 'video.ts') };
		fs.mkdirSync(archive);
		fs.writeFileSync(program.recorded, 'video');
		db.replace('recorded', [program]);
		db.replace('recording', [program]);
		const deletions = new RecordingDeletions(db, fixture.root);
		await deletions.removeOldest(error => assert.equal(error.status, 409));
		const pending = deletions.pending();
		assert.equal(pending[0].mode, 'retry-when-low');
		db.replace('recording', []);
		fs.renameSync(archive, archive + '.offline');
		fs.mkdirSync(archive);
		assert.deepEqual(await cleanup(), [program]);
		assert.deepEqual(deletions.pending(), pending);
		deletions.recover(error => assert.equal(error.status, 409));
		assert.deepEqual(db.read('recorded'), [program]);
		fs.rmdirSync(archive);
		fs.renameSync(archive + '.offline', archive);
		assert.equal(fs.readFileSync(program.recorded, 'utf8'), 'video');
		fs.unlinkSync(program.recorded);
		assert.deepEqual(await cleanup(), []);
		assert.deepEqual(deletions.pending(), []);
		assert.deepEqual(db.read('recorded'), []);
	});

	it('serves the scheduler log while a rule commit waits for an existing reader', async function () {
		const log = 'RESERVE: one\n';
		fs.writeFileSync(path.join(fixture.root, 'log/scheduler'), log);
		const probe = fixture.open();
		probe.db.exec('PRAGMA busy_timeout = 0');
		db.db.exec('BEGIN');
		db.read('rules'); // Hold a shared lock through the log request.
		const rule = { sid: 1 };
		const pending = request('rules.json', { method: 'POST', body: JSON.stringify(rule),
			headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' }
		});
		try {
			// The writer has acquired its write lock once another BEGIN IMMEDIATE fails.
			// Our shared lock prevents it from committing until the log has been served.
			let blocked = false;
			for (let i = 0; i < 100 && !blocked; i++) {
				try { probe.db.exec('BEGIN IMMEDIATE; ROLLBACK'); }
				catch (error) {
					if ((error.errcode & 255) !== 5) throw error;
					blocked = true;
				}
				if (!blocked) await delay(10);
			}
			assert.ok(blocked, 'writer did not reach commit');
			const response = await request('scheduler.txt');
			assert.equal(response.status, 200);
			assert.equal(await response.text(), log);
			assert.deepEqual(db.read('rules'), []);
		} finally {
			db.db.exec('COMMIT');
			await pending;
		}
		assert.equal((await pending).status, 201);
		assert.deepEqual(db.read('rules'), [rule]);
	});
	it('serves reads and media while a write waits, and reports success only after commit', async function () {
		const file = path.join(fixture.root, 'one.ts');
		fs.writeFileSync(file, 'sample TS');
		db.replace('recorded', [{ id: 'one', recorded: file }]);
		db.db.exec('BEGIN IMMEDIATE');
		const rule = { reserve_titles: ['ニュース'] };
		let completed = false;
		const pending = request('rules.json', { method: 'POST', body: JSON.stringify(rule),
			headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' }
		}).then(response => { completed = true; return response; });
		try {
			await delay(100);
			assert.deepEqual(await (await request('rules.json')).json(), []);
			assert.equal(await (await request('recorded/one/file.m2ts')).text(), 'sample TS');
			assert.equal(completed, false);
			assert.deepEqual(db.read('rules'), []);
		} finally {
			db.db.exec('COMMIT');
			await pending;
		}
		assert.equal((await pending).status, 201);
		assert.deepEqual(db.read('rules'), [rule]);
	});

	it('reports a failed history commit and completes the same DELETE on retry', async function () {
		const recorded = path.join(fixture.root, 'episode.ts');
		fs.writeFileSync(recorded, 'video');
		db.replace('recorded', [{ id: 'episode', recorded }]);
		db.db.exec(`CREATE TRIGGER refuse_delete BEFORE DELETE ON items WHEN OLD.name = 'recorded'
			BEGIN SELECT RAISE(ABORT, 'history unavailable'); END`);
		const remove = () => request('recorded/episode.json', {
			method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' }
		});
		assert.equal((await remove()).status, 500);
		assert.equal(fs.existsSync(recorded), false);
		assert.equal(db.read('recorded').length, 1);
		const pending = db.db.prepare('SELECT count(*) AS count FROM recording_deletions');
		assert.equal(pending.get().count, 1);
		db.db.exec('DROP TRIGGER refuse_delete');
		assert.equal((await remove()).status, 200);
		assert.equal(pending.get().count, 0);
		assert.deepEqual(db.read('recorded'), []);
	});

	it('keeps a recording after a rejected DELETE until the user retries', async function () {
		const recorded = path.join(fixture.root, 'episode.ts');
		fs.writeFileSync(recorded, 'video');
		const program = { id: 'episode', recorded };
		db.replace('recorded', [program]);
		const remove = () => request('recorded/episode.json', {
			method: 'DELETE', headers: { 'x-requested-with': 'XMLHttpRequest' }
		});
		const writer = openRecordingFile(fixture.root, recorded, true);
		try { assert.equal((await remove()).status, 409); }
		finally { fs.closeSync(writer); }
		new RecordingDeletions(db, fixture.root).recover(error => { throw error; });
		assert.equal(fs.readFileSync(recorded, 'utf8'), 'video');
		assert.deepEqual(db.read('recorded'), [program]);
		assert.equal((await remove()).status, 200);
		assert.equal(fs.existsSync(recorded), false);
		assert.deepEqual(db.read('recorded'), []);
	});

	it('drains a pending write on service shutdown', async function () {
		const wui = require('../processes.json').apps.find(app => app.name === 'chinachu-wui');
		db.db.exec('BEGIN IMMEDIATE');
		const rule = { reserve_titles: ['pending'] };
		const pending = request('rules.json', { method: 'POST', body: JSON.stringify(rule),
			headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' } });
		let forceKill;
		try {
			await delay(100);
			assert.deepEqual(await (await request('rules.json')).json(), []);
			child.kill('SIGINT');
			forceKill = setTimeout(() => child.kill('SIGKILL'), wui.kill_timeout ?? 1600);
			await delay(1800);
			assert.equal(child.exitCode, null);
			assert.equal(child.signalCode, null);
		} finally {
			db.db.exec('COMMIT');
			try {
				assert.equal((await pending).status, 201);
				if (forceKill) assert.deepEqual(await exited, [0, null]);
			}
			finally { clearTimeout(forceKill); }
		}
		assert.deepEqual(db.read('rules'), [rule]);
	});

	it('returns a database error if the handler finishes but its commit fails', async function () {
		db.db.exec(`
			CREATE TABLE parents (id INTEGER PRIMARY KEY);
			CREATE TABLE children (parent INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
			CREATE TRIGGER fail_rule_commit AFTER INSERT ON items WHEN NEW.name = 'rules'
			BEGIN INSERT INTO children VALUES (1); END;
		`);
		const before = db.revision('rules').revision;
		const response = await request('rules.json', { method: 'POST', body: '{"reserve_titles":["test"]}',
			headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' } });
		assert.equal(response.status, 500);
		assert.deepEqual(db.read('rules'), []);
		assert.equal(db.revision('rules').revision, before);
	});

	it('serves status while an exclusive lock blocks the schedule read', async function () {
		db.db.exec('BEGIN EXCLUSIVE');
		let completed = false;
		const pending = request('schedule.json').then(response => { completed = true; return response; });
		try {
			await delay(100);
			assert.equal((await request('status.json')).status, 200);
			assert.equal(completed, false);
		} finally {
			db.db.exec('ROLLBACK');
			await pending;
		}
		assert.deepEqual(await (await pending).json(), []);
	});
});
