'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawn } = require('node:child_process');
const { once } = require('node:events');
const { log } = require('./logger');

function removeSnapshots(dir, command) {
	try { fs.rmSync(dir, { recursive: true, force: true }); }
	catch (error) { log('ERROR: ' + command + ': ' + error.message); }
}

const stopSignals = ['SIGTERM', 'SIGINT', 'SIGQUIT'];
const snapshotNames = ['rules', 'reserves', 'schedule'];

function createSnapshotDirectory() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'chinachu-hook-'));
}

function writeSnapshots(dir, snapshot) {
	return snapshotNames.map((name, index) => {
		const file = path.join(dir, name + '.json');
		fs.writeFileSync(file, JSON.stringify(snapshot[index]));
		return file;
	});
}

function startEndHook(command, counts, snapshot) {
	const helper = fork(__filename, [command, String(process.pid), ...counts], {
		execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc']
	});
	helper.on('error', error => log('ERROR: ' + command + ': ' + error.message));
	helper.on('message', message => {
		if (typeof message === 'string') {
			log(message);
			helper.disconnect();
			return;
		}
		try {
			helper.send(writeSnapshots(message.dir, snapshot));
		} catch (error) {
			log('ERROR: ' + command + ': ' + error.message);
			if (helper.connected) helper.disconnect();
		}
	});
	helper.once('disconnect', () => helper.unref());
}

// Hooks receive the original three JSON arguments as private snapshots.
async function runSchedulerHook(store, command, { wait = false, counts = [], schedule } = {}) {
	let dir, child, stopSignal;
	function stop(signal) {
		stopSignal = signal;
		// A start hook has its own process group so direct and group shutdowns
		// both reach the hook and its subprocesses once.
		if (child?.pid) {
			try { process.kill(-child.pid, signal); }
			catch (error) { if (error.code !== 'ESRCH') log('ERROR: ' + command + ': ' + error.message); }
		}
	}
	if (wait) {
		for (const signal of stopSignals) process.on(signal, stop);
	}
	try {
		const snapshot = store.transaction(() => snapshotNames.map(name =>
			name === 'schedule' && schedule !== undefined ? schedule : store.read(name)), false);
		if (wait) {
			dir = createSnapshotDirectory();
			const args = [String(process.pid), ...writeSnapshots(dir, snapshot), ...counts];
			child = spawn(command, args, { detached: true, stdio: 'ignore' });
			child.once('spawn', () => log('SPAWN: ' + command + ' (pid=' + child.pid + ')'));
			await once(child, 'close');
		} else {
			startEndHook(command, counts, snapshot);
		}
	} catch (error) {
		log('ERROR: ' + command + ': ' + error.message);
	} finally {
		if (wait) {
			if (dir) removeSnapshots(dir, command);
			for (const signal of stopSignals) process.off(signal, stop);
		}
	}
	if (stopSignal) process.exitCode = 128 + os.constants.signals[stopSignal];
	return !stopSignal;
}

if (require.main === module && process.send) {
	const [command, pid, ...counts] = process.argv.slice(2);
	let dir, child;
	// Own the directory from creation. During staging a stop or a lost parent
	// cancels the hook. Once spawned, the hook receives service group signals directly.
	process.once('exit', () => { if (dir) removeSnapshots(dir, command); });
	function stopBeforeSpawn() { if (!child) process.exit(0); }
	for (const signal of stopSignals) process.on(signal, stopBeforeSpawn);
	process.once('disconnect', stopBeforeSpawn);
	const report = message => {
		if (process.connected) process.send(message, () => {}); // The scheduler may already have exited.
	};
	try {
		dir = createSnapshotDirectory();
		process.once('message', files => {
			child = spawn(command, [pid, ...files, ...counts], { stdio: 'ignore' });
			child.once('spawn', () => report('SPAWN: ' + command + ' (pid=' + child.pid + ')'));
			child.once('error', error => report('ERROR: ' + command + ': ' + error.message));
		});
		report({ dir });
	} catch (error) {
		report('ERROR: ' + command + ': ' + error.message);
	}
}

module.exports = { runSchedulerHook };
