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
