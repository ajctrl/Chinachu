'use strict';

const fs = require('node:fs');
const { recordingKeys } = require('./recording-deletions');

function pendingByRecording(deletions) {
	return new Map(deletions.pending().map(request => [request.recording, request]));
}

function matchingRequests(program, pending) {
	if (!pending.size) return [];
	return recordingKeys(program).map(key => pending.get(key)).filter(Boolean);
}

function confirmedMissing(deletions, requests) {
	try { return requests.every(request => deletions.missingFromOriginalParent(request)); }
	catch { return false; } // An unavailable or replaced directory cannot confirm absence.
}

async function cleanupRecorded(deletions, { simulation = false, readHistory, write } = {}) {
	const store = deletions.store;
	const commit = write ?? (work => store.transaction(work));
	for (;;) {
		const { revision, history, pending } = store.transaction(() => ({
			revision: store.revision('recorded').revision,
			history: store.read('recorded'),
			pending: pendingByRecording(deletions)
		}), false);
		const actions = [];
		for (const program of history) {
			if (await new Promise(resolve => fs.exists(program.recorded, resolve))) actions.push('exist');
			else if (confirmedMissing(deletions, matchingRequests(program, pending))) actions.push('removed');
			else actions.push('retained');
		}
		const keep = items => items.filter((_, index) => actions[index] !== 'removed');
		if (simulation) return { history, kept: keep(history), actions };

		const result = commit(() => {
			if (store.revision('recorded').revision !== revision) return null;
			// A deletion request can change without changing the history revision.
			const current = pendingByRecording(deletions);
			const retired = new Set();
			for (const [index, program] of history.entries()) {
				if (actions[index] !== 'removed') continue;
				const requests = matchingRequests(program, current);
				// Restoring a file while we wait for the write lock does not change the history revision.
				if (!requests.length && fs.existsSync(program.recorded)) {
					actions[index] = 'exist';
					continue;
				}
				if (confirmedMissing(deletions, requests)) {
					for (const request of requests) retired.add(request.token);
				} else actions[index] = 'retained';
			}
			if (retired.size) {
				const remove = store.db.prepare('DELETE FROM recording_deletions WHERE token = ?');
				for (const token of retired) remove.run(token);
			}
			// The WUI may have received detail flags for this revision during the scan.
			const items = readHistory ? readHistory() : history;
			const kept = keep(items);
			if (kept.length !== history.length ||
				(readHistory && items.some((item, index) => item.isRemoved !== history[index].isRemoved))) {
				store.replace('recorded', kept);
			}
			return { history: items, kept, actions };
		});
		if (result) return result;
	}
}

module.exports = { cleanupRecorded };
