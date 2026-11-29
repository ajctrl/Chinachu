'use strict';

const { Worker } = require('node:worker_threads');

// Socket, file descriptor and stream ownership stays with the HTTP server.
const mediaCollections = new Map([
	['channel-logo', 'channel'], ['channel-watch', 'channel'],
	['recorded-program-file', 'recorded'], ['recorded-program-preview', 'recorded'], ['recorded-program-watch', 'recorded'],
	['recording-program-preview', 'recording'], ['recording-program-watch', 'recording']
]);

const stateScripts = new Set([
	'exclusion-rules', 'rules', 'rules-rule', 'rules-rule-action', 'program',
	'reserves', 'reserves-program', 'reserves-program-action', 'recording', 'recording-program',
	'recorded', 'recorded-program', 'schedule', 'schedule-programs', 'schedule-broadcasting',
	'schedule-channel', 'schedule-channel-programs', 'schedule-channel-broadcasting', 'scheduler', 'storage'
]);

function openWuiState(root, onChange, onFatal) {
	let nextId = 0;
	const pending = new Map();
	let failure;
	function startWorker(role) {
		const worker = new Worker(require.resolve('./wui-state-worker'), { workerData: { root, role } });
		const ready = Promise.withResolvers();
		worker.on('message', message => {
			if (failure) return;
			if (message.ready) return ready.resolve();
			if (message.change) return onChange(message.change);
			if (message.historyFlag) return writer.worker.postMessage(message);
			const job = pending.get(message.id);
			pending.delete(message.id);
			if (message.error) job.reject(Object.assign(new Error(message.error.message), { status: message.error.status }));
			else job.resolve(message.result);
		});
		function fail(error) {
			ready.reject(error);
			if (failure) return;
			failure = error;
			for (const job of pending.values()) job.reject(error);
			pending.clear();
			onFatal(error);
		}
		worker.on('error', fail);
		worker.once('exit', code => fail(new Error('WUI ' + role + ' worker exited: ' + code)));
		return { worker, ready: ready.promise };
	}

	const writer = startWorker('writer');
	// Finish migration and deletion recovery before opening the reader's connection.
	let reader;
	const ready = writer.ready.then(() => {
		reader = startWorker('reader');
		return reader.ready;
	});

	function send(worker, message) {
		if (failure) return Promise.reject(failure);
		const id = ++nextId;
		return new Promise((resolve, reject) => {
			worker.postMessage({ id, ...message });
			pending.set(id, { resolve, reject });
		});
	}
	let draining;
	return {
		ready,
		request(script, request) {
			if (draining) return Promise.reject(Object.assign(new Error('WUI shutting down'), { status: 503 }));
			// Scheduler PUT runs a separate process; its hooks can call back into the WUI.
			const write = stateScripts.has(script) && script !== 'scheduler' && ['PUT', 'POST', 'DELETE'].includes(request.method);
			const deadline = write ? performance.now() + 10000 : undefined;
			return ready.then(() => send(write ? writer.worker : reader.worker, { script, request, deadline }));
		},
		drainWrites() {
			draining ??= ready.then(() => send(writer.worker, { drain: true }));
			return draining;
		}
	};
}

module.exports = { openWuiState, stateScripts, mediaCollections };
