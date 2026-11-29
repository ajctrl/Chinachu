'use strict';

const { parentPort, workerData: { root, role } } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const child_process = require('node:child_process');
const chinachu = require('chinachu-common');
const { StateStore } = require('./state-store');
const { stateScripts, mediaCollections } = require('./wui-state');
const { changeReservation, requestStop } = require('./program-state');
const { editRule } = require('./rule-state');
const { log } = require('./logger');

const define = { CONFIG_FILE: path.join(root, 'config.json'), SCHEDULER_LOG_FILE: path.join(root, 'log/scheduler') };
const config = require(define.CONFIG_FILE);
const store = new StateStore(root);
// Detail GETs annotate the reader's snapshot. Apply the same flags when a history
// edit saves that revision, without allowing a GET to write to the database.
let flagRevision;
const historyFlags = new Map();
let historyRevision, historySnapshot;
const data = {
	get reserves() { return store.read('reserves'); },
	get recording() { return store.read('recording'); },
	get recorded() {
		// Detail requests annotate this revision's snapshot with isRemoved.
		return store.transaction(() => {
			const { revision } = store.revision('recorded');
			if (historyRevision !== revision) {
				historySnapshot = store.read('recorded');
				historyRevision = revision;
			}
			if (flagRevision === revision) {
				for (const [index, isRemoved] of historyFlags) historySnapshot[index].isRemoved = isRemoved;
			}
			historyFlags.clear();
			return historySnapshot;
		}, false);
	}
};

function write(work, deadline) {
	const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
	store.db.exec('PRAGMA busy_timeout = ' + remaining);
	return store.transaction(() => {
		store.db.exec('PRAGMA busy_timeout = 10000');
		return work();
	});
}

async function dispatch(script, request, deadline) {
	const collection = mediaCollections.get(script);
	if (collection === 'channel') return { channel: store.channelMetadata(request.param.chid) };
	if (collection) {
		const program = chinachu.getProgramById(request.param.id, data[collection]);
		return { [collection]: program ? [program] : [] };
	}
	if (!stateScripts.has(script)) throw new Error('Unknown WUI state API: ' + script);
	const filename = path.join(root, 'api', 'script-' + script + '.vm.js');
	const done = Promise.withResolvers();
	const headers = {};
	let status;
	const response = {
		setHeader(name, value) { headers[name] = value; },
		head(code) { status = code; },
		end(body) { done.resolve({ status, headers, body }); },
		error(code) { done.resolve({ error: code }); }
	};
	function run() {
		return vm.runInNewContext(fs.readFileSync(filename), {
			request, response, store, changeReservation, requestStop, editRule,
			chinachu, config, data, define, fs, zlib, child_process, log,
			reportHistoryFlag(index, isRemoved) {
				parentPort.postMessage({ historyFlag: { revision: historyRevision, index, isRemoved } });
			}
		}, { filename });
	}
	if (deadline !== undefined) write(run, deadline);
	else run();
	return done.promise;
}

async function reply(id, script, request, deadline) {
	try {
		const result = await dispatch(script, request, deadline);
		parentPort.postMessage({ id, result });
	} catch (error) {
		parentPort.postMessage({ id, error: { message: error.message, status: error.status || 500 } });
	}
}

if (role === 'writer') {
	const writes = new Set();
	parentPort.on('message', ({ id, script, request, deadline, drain, historyFlag }) => {
		if (historyFlag) {
			if (flagRevision !== historyFlag.revision) historyFlags.clear();
			flagRevision = historyFlag.revision;
			historyFlags.set(historyFlag.index, historyFlag.isRemoved);
			return;
		}
		if (drain) {
			Promise.all(writes).then(() => parentPort.postMessage({ id }));
			return;
		}
		const job = reply(id, script, request, deadline);
		writes.add(job);
		job.then(() => writes.delete(job));
	});
} else {
	store.watch(change => parentPort.postMessage({ change }));
	parentPort.on('message', ({ id, script, request }) => reply(id, script, request));
}
parentPort.postMessage({ ready: true });
