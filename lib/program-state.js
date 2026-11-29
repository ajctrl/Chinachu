'use strict';

const planner = require('./reservation-planner');

function fail(status, message) {
	throw Object.assign(new Error(message), { status });
}

function changeReservation(store, action, id, { start, oneSeg, simulation = false } = {}) {
	return store.transaction(() => {
		const reserves = store.read('reserves');
		const index = reserves.findIndex(program => program.id === id);
		// The legacy lookup returns the last matching ID, while reservation edits
		// affect the first entry. Imported schedules can contain reused IDs.
		let program = reserves.findLast(item => item.id === id);
		if (action === 'reserve') {
			program = store.program(id);
			if (!program) fail(404, '見つかりません');
			if (index >= 0) fail(409, '既に予約されています');
			program.isManualReserved = true;
			if (oneSeg) program['1seg'] = true;
			// A stop for the previous attempt may still be waiting for the operator.
			if (!simulation) {
				ensureStopRequests(store);
				store.db.prepare('UPDATE recording_stops SET keep_manual = 1 WHERE id = ?').run(id);
			}
			reserves.push(program);
			reserves.sort((a, b) => a.start - b.start);
		} else {
			if (!program) fail(404, '見つかりません');
			if (start !== undefined && Number(start) !== program.start) fail(409, '番組の開始時刻が変更されています');
			switch (action) {
			case 'unreserve':
				if (!program.isManualReserved) fail(409, '自動予約された番組は解除できません。自動予約ルールを編集してください');
				reserves.splice(index, 1);
				break;
			case 'skip':
				// The legacy HTTP handler returned a CLI failure for repeated actions.
				if (program.isSkip) fail(500, '既にスキップが有効になっています');
				planner.skip(reserves[index]);
				break;
			case 'unskip':
				if (!program.isSkip) fail(500, '既にスキップは解除されています');
				planner.unskip(reserves[index]);
				break;
			default:
				fail(400, '不明な予約操作です');
			}
		}
		if (!simulation) store.replace('reserves', reserves);
		return program;
	}, !simulation);
}

function sameAiring(a, b) {
	return a.id === b.id && (a.start === b.start || (a.start < b.end && b.start < a.end));
}

// A retry may own a stream before its updated times can replace the live row.
const unpublishedRetries = new WeakMap();
function publishedAiringOf(program) {
	return unpublishedRetries.get(program) ?? program;
}

// Imported reservations can contain several airings with the same ID. Follow
// a disjoint time change only when the replacement is unambiguous.
function currentReservation(store, program, reserves) {
	const airing = reserves.findLast(item => sameAiring(program, item));
	if (airing) return airing;
	const candidates = reserves.filter(item => item.id === program.id);
	if (candidates.length !== 1 || program.start == null) return;
	if (store.wasRescheduled(program, candidates[0])) return candidates[0];
}

const airingPredicate = 'id = ? AND (start IS ? OR (start < ? AND ? < end))';
function airingParams(program) {
	return [program.id, program.start ?? null, program.end ?? null, program.start ?? null];
}

// A writer can delay publication of a failed preparation while stop and
// reservation changes committed before that writer are already visible.
function reservationForRetry(store, program, startupRevision, previousAttempt, completions) {
	return store.transaction(() => {
		const reserves = store.read('reserves');
		const retry = reserves.find(item => !item.isSkip && sameAiring(item, program));
		if (!retry) return;
		const pending = completions.findLast(entry => sameAiring(entry.program, retry) || currentReservation(store, entry.program, reserves) === retry);
		if (pending && (!pending.sequence || (sameAiring(pending.program, retry) && pending.outcome !== 'write-failed'))) return;
		const published = publishedAiringOf(previousAttempt ?? pending?.publishedAiring ?? pending?.program ?? retry);
		if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'recording_stops'").get()) {
			const stop = store.db.prepare('SELECT id, start, end FROM recording_stops WHERE id = ? AND revision > ?').get(program.id, startupRevision);
			// A closed stream may still own a stop addressed to the reservation's former times.
			if (stop && (sameAiring(stop, program) || sameAiring(stop, published) || currentReservation(store, stop, reserves) === retry)) return;
		}
		// Recovery can replay a journal after a later attempt published new times.
		const live = store.read('recording').findLast(item => sameAiring(item, published) || sameAiring(item, retry));
		if (live && (retry.start !== live.start || retry.end !== live.end)) {
			unpublishedRetries.set(retry, { id: live.id, start: live.start, end: live.end });
		}
		return { program: retry, pending };
	}, false);
}

// Created inside a write transaction so existing v1 databases can still
// start the operator while another process holds the writer lock.
function ensureStopRequests(store) {
	store.db.exec(`CREATE TABLE IF NOT EXISTS recording_stops
		(id TEXT PRIMARY KEY, start INTEGER, end INTEGER, revision INTEGER NOT NULL, keep_manual INTEGER NOT NULL DEFAULT 0)`);
	if (!store.db.prepare("SELECT 1 FROM pragma_table_info('recording_stops') WHERE name = 'keep_manual'").get()) {
		store.db.exec('ALTER TABLE recording_stops ADD COLUMN keep_manual INTEGER NOT NULL DEFAULT 0');
	}
}

function requestStop(store, id, { simulation = false } = {}) {
	return store.transaction(() => {
		const recording = store.read('recording');
		const program = recording.findLast(item => item.id === id);
		if (!program) fail(404, '見つかりません');
		program.abort = true;
		if (simulation) return program;
		if (!program.isManualReserved) {
			const reserves = store.read('reserves');
			const reserve = currentReservation(store, program, reserves);
			if (reserve) {
				reserve.isSkip = true;
				store.replace('reserves', reserves);
			}
		}
		store.replace('recording', recording);
		ensureStopRequests(store);
		store.db.prepare(`INSERT INTO recording_stops(id, start, end, revision) VALUES (?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET start = excluded.start, end = excluded.end, revision = excluded.revision,
			keep_manual = CASE WHEN start IS excluded.start OR (start < excluded.end AND excluded.start < end)
				THEN keep_manual ELSE 0 END`)
			.run(id, program.start ?? null, program.end ?? null, store.revision('recording').revision);
		return program;
	}, !simulation);
}

function removeManualReservation(store, program, reserves, stop) {
	const reserve = stop ? currentReservation(store, program, reserves) :
		reserves.find(item => item.isManualReserved && sameAiring(item, program));
	if (reserve?.isManualReserved) {
		reserves.splice(reserves.indexOf(reserve), 1);
		store.replace('reserves', reserves);
	}
	return reserves;
}

// The operator owns the live stream objects. The CLI and WUI can set abort
// between stream callbacks, so carry pending stop requests into each update.
function saveRecording(store, recording, startupRevision = 0, releasedAttempts = [], recovering = [], receivedUpdates) {
	const updates = new Map();
	const updatedReserves = store.transaction(() => {
		ensureStopRequests(store);
		const stale = store.db.prepare('SELECT id, start, end FROM recording_stops WHERE revision <= ?').all(startupRevision);
		for (const stop of stale) {
			// The journal still owns any stop accepted before this operator restarted.
			if (!recovering.some(program => sameAiring(stop, program))) {
				store.db.prepare('DELETE FROM recording_stops WHERE id = ?').run(stop.id);
			}
		}
		for (const program of releasedAttempts) {
			const stop = consumeStop(store, publishedAiringOf(program));
			if (stop && program.isManualReserved && !stop.keep_manual) removeManualReservation(store, program, store.read('reserves'), stop);
		}
		const stopping = store.db.prepare('SELECT id, start, end FROM recording_stops').all();
		store.replace('recording', recording.map(item => {
			const published = publishedAiringOf(item);
			const stop = stopping.find(request => sameAiring(request, published));
			const reserve = item._abortController && receivedUpdates?.get(item);
			if (reserve) {
				updates.set(item, reserve);
				item = { ...item, ...reserve };
			} else if (!item._abortController && published !== item) {
				// The closing attempt's journal entry will acknowledge the published times.
				item = { ...item, ...published };
			}
			if (stop && (stop.start !== item.start || stop.end !== item.end)) {
				store.db.prepare('UPDATE recording_stops SET start = ?, end = ? WHERE id = ?')
					.run(item.start ?? null, item.end ?? null, stop.id);
			}
			return stop ? { ...item, abort: true } : item;
		}));
		if (releasedAttempts.length) return store.read('reserves');
	});
	// Keep stream callbacks on the published times if the commit has to be retried.
	for (const [program, reserve] of updates) {
		Object.assign(program, reserve);
		receivedUpdates.delete(program);
	}
	for (const program of recording) {
		if (program._abortController) unpublishedRetries.delete(program);
	}
	return updatedReserves;
}

function consumeStop(store, program) {
	return store.db.prepare('DELETE FROM recording_stops WHERE ' + airingPredicate + ' RETURNING keep_manual')
		.get(...airingParams(program));
}

function finishRecording(store, program, { retryWrite = false, now = Date.now(), publishedAiring = program, segment } = {}) {
	return store.transaction(() => {
		const historyEntry = store.addToHistory(program, segment);
		store.replace('recording', store.read('recording').filter(item => !sameAiring(item, publishedAiring)));
		ensureStopRequests(store);
		const stop = consumeStop(store, publishedAiring);
		let reserves;
		if (program.isManualReserved) {
			reserves = store.read('reserves');
			const canResume = retryWrite && !stop && reserves.some(item => sameAiring(item, program) && item.end > now);
			if (!canResume && !stop?.keep_manual) removeManualReservation(store, program, reserves, stop);
		} else if (stop) {
			reserves = store.read('reserves');
		}
		return { reserves, historyEntry };
	});
}

module.exports = { changeReservation, requestStop, saveRecording, finishRecording, sameAiring, publishedAiringOf, currentReservation, reservationForRetry };
