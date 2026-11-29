'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function journalFile(root) {
	return path.join(root, 'data', 'recording-pending.sqlite');
}

// Called while holding the target file lock.
// Use a separate reader so unrelated main DB writes cannot lock this journal.
function journalOwnsFile(root, filename) {
	const file = journalFile(root);
	if (!fs.statSync(file, { throwIfNoEntry: false })) return false;
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pending'").get()) return false;
		const rows = db.prepare("SELECT coalesce(json_extract(program,'$.program.recorded'),json_extract(program,'$.recorded')) AS recorded FROM pending");
		for (const { recorded } of rows.iterate()) {
			if (typeof recorded === 'string' && path.resolve(recorded) === filename) return true;
		}
		return false;
	} finally { db.close(); }
}

// Only the operator attaches this database. A standalone INSERT can commit
// here while another client has the write lock on the main database.
class RecordingJournal {
	constructor(store, root) {
		this.store = store;
		const filename = journalFile(root);
		try { fs.closeSync(fs.openSync(filename, 'wx', 0o660)); }
		catch (error) { if (error.code !== 'EEXIST') throw error; }
		store.db.prepare('ATTACH DATABASE ? AS recovery').run(filename);
		try {
			store.db.exec('CREATE TABLE IF NOT EXISTS recovery.pending (sequence INTEGER PRIMARY KEY, program TEXT NOT NULL)');
			this.insert = store.db.prepare('INSERT INTO recovery.pending(program) VALUES (?)');
			this.remove = store.db.prepare('DELETE FROM recovery.pending WHERE sequence = ?');
			this.complete = store.db.prepare('UPDATE recovery.pending SET program = ? WHERE sequence = ?');
		} catch (error) {
			store.db.exec('DETACH DATABASE recovery');
			throw error;
		}
	}

	append(program, outcome = 'finished', publishedAiring, hookSequences, segment) {
		return this.insert.run(JSON.stringify({ program, outcome, publishedAiring, hookSequences, segment })).lastInsertRowid;
	}

	revise(sequence, program, outcome, publishedAiring, hookSequences, segment) {
		this.complete.run(JSON.stringify({ program, outcome, publishedAiring, hookSequences, segment }), sequence);
	}

	discard(sequence) { this.remove.run(sequence); }

	pending() {
		return this.store.db.prepare('SELECT sequence, program FROM recovery.pending ORDER BY sequence').all()
			.map(row => {
				const saved = JSON.parse(row.program);
				if (saved.outcome && saved.program) return { sequence: row.sequence, ...saved };
				// Older journals stored the program itself, including any write failure.
				const { isPartial, ...program } = saved;
				return { sequence: row.sequence, program, outcome: isPartial ? 'write-failed' : 'finished' };
			});
	}

	finish(sequence, work) {
		return this.store.transaction(() => {
			const result = work();
			if (result.hookSuccessor) {
				this.complete.run(JSON.stringify({ program: result.historyEntry, outcome: 'pending-hook', successor: result.hookSuccessor }), sequence);
			} else {
				this.remove.run(sequence);
			}
			return result;
		});
	}
}

module.exports = { RecordingJournal, journalOwnsFile };
