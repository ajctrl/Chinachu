'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const files = require('../common/lib/recording-path');
const { journalOwnsFile } = require('./recording-journal');

function recordingKeys(program) {
	const { id, start, recorded } = program;
	const keys = [JSON.stringify([id, start, recorded])];
	// addToHistory archives a reused ID by appending the original start in base 36.
	// An intent written before that rename still refers to the same airing and file.
	if (typeof id === 'string' && Number.isSafeInteger(start)) {
		const suffix = '-' + start.toString(36);
		if (id.endsWith(suffix)) keys.push(JSON.stringify([id.slice(0, -suffix.length), start, recorded]));
	}
	return keys;
}

function historyIndexes(history, matches) {
	const indexes = new Set();
	history.forEach((item, index) => {
		if (matches(item)) indexes.add(index);
	});
	return indexes;
}

function deferred(request) {
	// Older manual rows did not distinguish a crash from a DELETE rejected with 409.
	return request.mode === 'manual' || request.mode === 'retry-manually' || request.mode === 'retry-when-low';
}

function fileOperation(work) {
	try { return work(); }
	catch (error) { error.status ??= 403; throw error; }
}

function checkRecordingJournal(root, filename) {
	if (journalOwnsFile(root, path.resolve(filename))) {
		throw Object.assign(new Error('録画中、または録画履歴の保存を待っています。'), { status: 409 });
	}
}

function removeIdleFile(root, directory, filename, io, expected, rootIdentity, parentIdentity) {
	return files.removeRecordingFile(directory, filename, io, expected, rootIdentity, parentIdentity,
		() => checkRecordingJournal(root, filename));
}

class RecordingDeletions {
	constructor(store, directory, io) {
		this.store = store;
		this.directory = directory;
		this.io = io;
		this.mismatchedFiles = new Map();
	}

	ensureTable() {
		const db = this.store.db;
		db.exec(`CREATE TABLE IF NOT EXISTS recording_deletions (
			token TEXT PRIMARY KEY, recording TEXT UNIQUE NOT NULL, filename TEXT NOT NULL, fingerprint TEXT, mode TEXT NOT NULL,
			rootIdentity TEXT, parentIdentity TEXT, contentHash TEXT
		)`);
		if (!db.prepare("SELECT 1 FROM pragma_table_info('recording_deletions') WHERE name = 'rootIdentity'").get()) {
			db.exec('ALTER TABLE recording_deletions ADD COLUMN rootIdentity TEXT');
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('recording_deletions') WHERE name = 'parentIdentity'").get()) {
			db.exec('ALTER TABLE recording_deletions ADD COLUMN parentIdentity TEXT');
		}
		if (!db.prepare("SELECT 1 FROM pragma_table_info('recording_deletions') WHERE name = 'contentHash'").get()) {
			db.exec('ALTER TABLE recording_deletions ADD COLUMN contentHash TEXT');
		}
	}

	prepare(program, mode = 'manual', ownership, proof) {
		if (!program) throw Object.assign(new Error('番組が見つかりません'), { status: 404 });
		this.ensureTable();
		const db = this.store.db;
		const [recording, formerKey = recording] = recordingKeys(program);
		const activeMode = mode === 'manual' ? 'pending-manual' : mode;
		const previous = db.prepare('SELECT * FROM recording_deletions WHERE recording IN (?, ?) ORDER BY recording = ? DESC LIMIT 1')
			.get(recording, formerKey, recording);
		if (proof && previous?.token !== proof.token) throw Object.assign(new Error('削除要求の対象が変わりました。'), { status: 409 });
		if (previous) {
			if (mode !== 'manual' && !deferred(previous)) return previous;
			let target;
			try {
				const manual = mode === 'manual';
				const owned = this.ownedDeletionTarget(previous, ownership, manual);
				if (!owned) throw Object.assign(new Error('録画履歴が変更されています。'), { status: 409 });
				target = fileOperation(() => files.recordingTargetForRetry(this.directory, owned, this.io, manual, proof));
			} catch (error) {
				if (!previous.contentHash && (error.status === 403 || error.status === 409)) error.baselineRequest = previous;
				throw error;
			}
			const { fingerprint, rootIdentity, parentIdentity } = target;
			if (fingerprint === previous.fingerprint && activeMode === previous.mode &&
				previous.rootIdentity === rootIdentity && previous.parentIdentity === parentIdentity) return previous;
			const token = randomUUID();
			const contentHash = fingerprint?.split(':')[2] === previous.fingerprint?.split(':')[2] ? previous.contentHash : null;
			db.prepare('UPDATE recording_deletions SET token = ?, fingerprint = ?, mode = ?, rootIdentity = ?, parentIdentity = ?, contentHash = ? WHERE token = ?')
				.run(token, fingerprint, activeMode, rootIdentity, parentIdentity, contentHash, previous.token);
			return { ...previous, token, fingerprint, mode: activeMode, rootIdentity, parentIdentity, contentHash };
		}
		const filename = program.recorded;
		const target = fileOperation(() => files.recordingTarget(this.directory, filename, this.io, {
			allowMissingParent: mode === 'manual'
		}));
		if (target === null) return null;
		const { fingerprint, rootIdentity, parentIdentity } = target;
		const token = randomUUID();
		db.prepare('INSERT INTO recording_deletions (token, recording, filename, fingerprint, mode, rootIdentity, parentIdentity) VALUES (?, ?, ?, ?, ?, ?, ?)')
			.run(token, recording, filename, fingerprint, activeMode, rootIdentity, parentIdentity);
		return { token, recording, filename, fingerprint, mode: activeMode, rootIdentity, parentIdentity };
	}

	// Return a rejection to the caller so the surrounding write transaction
	// commits the deferred state before the API reports the error.
	beforeUnlink(keys, mode, work) {
		try { return work(); }
		catch (error) {
			if (error.status !== 409 && error.status !== 403) throw error;
			const defer = this.store.db.prepare('UPDATE recording_deletions SET mode = ? WHERE recording = ?');
			for (const key of keys) defer.run(mode === 'automatic' ? 'retry-when-low' : 'retry-manually', key);
			return error;
		}
	}

	prepareManual(program, proof) {
		// The first pass committed retry-manually before reading the file. A stale
		// proof must not create, reauthorize or defer another airing's request.
		if (proof) {
			if (!program) throw Object.assign(new Error('録画履歴が変更されています。'), { status: 409 });
			return this.prepare(program, 'manual', undefined, proof);
		}
		if (!program) throw Object.assign(new Error('番組が見つかりません'), { status: 404 });
		return this.beforeUnlink(recordingKeys(program), 'manual', () => this.prepare(program));
	}

	async rememberContent(request, ownership = {}) {
		if (request.contentHash) return;
		const soleOwner = () => {
			const { keys, pathCounts } = this.historyOwners(ownership);
			return keys.has(request.recording) && pathCounts.get(path.resolve(request.filename)) === 1;
		};
		if (!this.store.transaction(soleOwner, false)) return;
		const prefix = await files.recordingPrefix(this.directory, request, this.io);
		if (!prefix) return;
		this.store.transaction(() => {
			if (!soleOwner()) return;
			this.ensureTable();
			this.store.db.prepare('UPDATE recording_deletions SET contentHash = ? WHERE token = ? AND fingerprint = ? AND contentHash IS NULL')
				.run(prefix.digest, request.token, prefix.fingerprint);
		});
	}

	async prepareWithProof(prepare, ownership) {
		let result;
		try { result = await prepare(); }
		catch (error) {
			if (!error.contentRequest && !error.baselineRequest) throw error;
			result = error;
		}
		const request = result?.contentRequest ?? result?.writerRequest;
		if (!request) {
			if (!result?.baselineRequest) return result;
			await this.rememberContent(result.baselineRequest, ownership);
			throw result;
		}
		if (ownership && this.mismatchedFiles.get(request.token) === result.currentFingerprint) throw result;
		let content;
		if (result.writerRequest) {
			content = this.store.recordingContent(request.recording);
			if (!content) throw result;
		}
		const proof = await files.recordingPrefix(this.directory, request, this.io, content);
		if (!proof) throw result;
		if (content ? !proof.writerVerified : proof.digest !== request.contentHash) {
			if (ownership) this.mismatchedFiles.set(request.token, proof.fingerprint);
			throw result;
		}
		return prepare(proof);
	}

	async deleteManual(getProgram, write, getHistory) {
		const deletion = await this.prepareWithProof(proof => write(() => {
			const program = getProgram();
			const request = this.prepareManual(program, proof);
			if (request === null) {
				// A writer can still hold the file in a renamed directory.
				this.checkLivePath(path.resolve(program.recorded));
				checkRecordingJournal(this.store.root, program.recorded);
				const [recording] = recordingKeys(program);
				const annotatedHistory = getHistory?.();
				const history = annotatedHistory ?? this.store.read('recorded');
				this.store.pruneHistory(historyIndexes(history, item => recordingKeys(item)[0] === recording), annotatedHistory);
			}
			return request;
		}));
		if (deletion === null) return;
		if (deletion instanceof Error) throw deletion;
		const current = write(() => this.unlinkOrDefer(deletion));
		if (current instanceof Error) {
			await this.rememberContent(deletion);
			throw current;
		}
		write(() => this.finish(deletion, getHistory?.()));
		if (!current) throw Object.assign(new Error('録画履歴が変更されています。'), { status: 409 });
	}

	unlinkOrDefer(request, ownership) {
		return this.store.transaction(() =>
			this.beforeUnlink([request.recording], request.mode, () => this.unlink(request, ownership)));
	}

	pending() {
		const db = this.store.db;
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'recording_deletions'").get()) return [];
		return db.prepare('SELECT * FROM recording_deletions ORDER BY rowid').all();
	}

	// Called inside the caller's transaction. A low-space sweep can reuse these
	// counts across candidates until another transaction changes the history.
	historyOwners(snapshot = {}) {
		const { revision } = this.store.revision('recorded');
		if (snapshot.revision === revision) return snapshot;
		const history = this.store.read('recorded');
		const keys = new Set();
		const pathCounts = new Map();
		for (const item of history) {
			for (const key of recordingKeys(item)) keys.add(key);
			if (typeof item.recorded !== 'string') continue;
			const filename = path.resolve(item.recorded);
			pathCounts.set(filename, (pathCounts.get(filename) || 0) + 1);
		}
		return Object.assign(snapshot, { revision, history, keys, pathCounts });
	}

	ownedDeletionTarget(request, ownership, manual) {
		const { keys, pathCounts } = this.historyOwners(ownership);
		if (!keys.has(request.recording)) return null;
		const filename = path.resolve(request.filename);
		if (pathCounts.get(filename) > 1) {
			if (!manual || !fileOperation(() => this.missingFromOriginalParent(request))) {
				throw Object.assign(new Error('別の録画がこのファイルを使用しています。'), { status: 409 });
			}
			// Only absence is authorized. A file restored before unlink must fail its fingerprint check.
			request = { ...request, fingerprint: null };
		}
		this.checkLivePath(filename);
		return request;
	}

	checkLivePath(filename) {
		const samePath = item => typeof item.recorded === 'string' && path.resolve(item.recorded) === filename;
		if (this.store.read('recording').some(samePath)) {
			throw Object.assign(new Error('別の録画がこのファイルを使用しています。'), { status: 409 });
		}
	}

	unlink(request, ownership) {
		const store = this.store;
		return store.transaction(() => {
			const pending = store.db.prepare('SELECT * FROM recording_deletions WHERE recording = ?').get(request.recording);
			if (!pending) return true;
			if (pending.token !== request.token || pending.mode !== request.mode || deferred(pending)) return false;
			const owned = this.ownedDeletionTarget(pending, ownership, pending.mode === 'pending-manual');
			if (!owned) return false;
			let { rootIdentity } = pending;
			let parentIdentity = files.savedParentIdentity(this.directory, pending);
			const needsIdentity = !rootIdentity || !parentIdentity;
			if (needsIdentity) {
				({ rootIdentity, parentIdentity } = fileOperation(() => files.recordingTarget(this.directory, request.filename, this.io, {
					expectedRoot: rootIdentity, expectedParent: parentIdentity
				})));
			}
			const unlinked = fileOperation(() => removeIdleFile(store.root, this.directory, owned.filename, this.io, owned.fingerprint, rootIdentity, parentIdentity));
			// A recreated directory can be empty while the original file is still open elsewhere.
			if (!unlinked) checkRecordingJournal(store.root, owned.filename);
			if (needsIdentity) {
				// Bind a legacy request to this directory only after removing the original file.
				if (!unlinked) throw Object.assign(new Error('以前の削除要求の保存先を確認できません。'), { status: 409 });
				this.ensureTable();
				store.db.prepare('UPDATE recording_deletions SET rootIdentity = ?, parentIdentity = ? WHERE token = ?')
					.run(rootIdentity, parentIdentity, pending.token);
			}
			return true;
		});
	}

	missingFromOriginalParent(request) {
		const parentIdentity = files.savedParentIdentity(this.directory, request);
		return Boolean(request.rootIdentity && parentIdentity &&
			files.recordingTarget(this.directory, request.filename, this.io, {
				expectedRoot: request.rootIdentity, expectedParent: parentIdentity
			}).fingerprint === null);
	}

	// Re-read the history in the final write transaction. Other recordings may
	// have completed while the filesystem operation was in progress.
	finish(request, annotatedHistory) {
		const removed = this.store.db.prepare('DELETE FROM recording_deletions WHERE token = ? AND mode = ? RETURNING *').get(request.token, request.mode);
		if (!removed) return;
		const history = annotatedHistory ?? this.store.read('recorded');
		const indexes = historyIndexes(history, item => recordingKeys(item).includes(removed.recording));
		if (!indexes.size) return;
		// A new recording can open this path between unlink and the metadata commit.
		if (!fileOperation(() => this.missingFromOriginalParent(removed))) {
			throw Object.assign(new Error('録画ファイルが置き換えられました。'), { status: 409 });
		}
		this.store.pruneHistory(indexes, annotatedHistory);
	}

	resume(request) {
		this.unlink(request);
		this.store.transaction(() => this.finish(request));
	}

	recoverDeferred(requests, log) {
		if (!requests.length) return;
		const eligible = (request, historyKeys) => {
			if (!historyKeys.has(request.recording)) return true;
			if (request.mode === 'retry-manually') return false;
			try { return this.missingFromOriginalParent(request); }
			catch (error) { log(error); return false; }
		};
		const snapshot = new Set(this.store.read('recorded').flatMap(recordingKeys));
		const candidates = requests.filter(request => eligible(request, snapshot));
		if (!candidates.length) return;
		this.store.transaction(() => {
			const history = this.store.read('recorded');
			const currentKeys = new Set(history.flatMap(recordingKeys));
			const livePaths = new Set(this.store.read('recording')
				.filter(item => typeof item.recorded === 'string').map(item => path.resolve(item.recorded)));
			const removedKeys = new Set();
			const retire = this.store.db.prepare('DELETE FROM recording_deletions WHERE token = ? AND mode = ?');
			for (const request of candidates) {
				if (!eligible(request, currentKeys)) continue;
				if (currentKeys.has(request.recording)) {
					// A renamed file can still belong to a writer or a completion awaiting publication.
					const filename = path.resolve(request.filename);
					try { if (livePaths.has(filename) || journalOwnsFile(this.store.root, filename)) continue; }
					catch (error) { log(error); continue; }
				}
				if (retire.run(request.token, request.mode).changes && currentKeys.has(request.recording)) {
					removedKeys.add(request.recording);
				}
			}
			if (removedKeys.size) this.store.pruneHistory(historyIndexes(history, item => recordingKeys(item).some(key => removedKeys.has(key))));
		});
	}

	recover(log) {
		let pending;
		try { pending = this.pending(); }
		catch (error) { log(error); return; }
		const waiting = [];
		for (const request of pending) {
			if (deferred(request)) waiting.push(request);
			else {
				try { this.resume(request); }
				catch (error) { log(error); }
			}
		}
		try { this.recoverDeferred(waiting, log); }
		catch (error) { log(error); }
	}

	async tryCleanup(request, log, ownership) {
		const current = this.unlinkOrDefer(request, ownership);
		if (current instanceof Error) {
			log(current);
			await this.rememberContent(request, ownership);
			return false;
		}
		// Once unlink succeeded, even a failed metadata commit must stop this sweep.
		this.store.transaction(() => this.finish(request));
		return true;
	}

	async removeOldest(log, isSpaceLow = () => true) {
		if (this.sweeping) return;
		this.sweeping = true;
		try { await this.sweep(log, isSpaceLow); }
		finally { this.sweeping = false; }
	}

	async sweep(log, isSpaceLow) {
		const ownership = {};
		const requests = this.pending();
		const tokens = new Set(requests.map(request => request.token));
		for (const token of this.mismatchedFiles.keys()) {
			if (!tokens.has(token)) this.mismatchedFiles.delete(token);
		}
		const pending = requests.filter(request => !deferred(request));
		const tried = new Set(pending.map(request => request.recording));
		for (const request of pending) {
			if (await this.tryCleanup(request, log, ownership)) return;
		}
		const { history, revision } = this.store.transaction(() => this.historyOwners(ownership), false);
		for (const item of history) {
			if (recordingKeys(item).some(key => tried.has(key))) continue;
			let request;
			try {
				request = await this.prepareWithProof(async proof => {
					if (!await isSpaceLow()) return null;
					return this.store.transaction(() => {
						if (this.store.revision('recorded').revision !== revision) return null;
						return this.prepare(item, 'automatic', ownership, proof);
					});
				}, ownership);
			} catch (error) {
				if (error.status !== 403 && error.status !== 409) throw error;
				log(error);
				continue;
			}
			if (!request || await this.tryCleanup(request, log, ownership)) return;
		}
	}
}

module.exports = { RecordingDeletions, recordingKeys, removeIdleFile };
