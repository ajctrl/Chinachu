'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function journalFile(root) {
	return path.join(root, 'data', 'recording-pending.sqlite');
}

// Linux /proc stat field 22 is the process start time within this boot.
function processStart(pid) {
	try {
		const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
		const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
		return fields[0] === 'Z' || fields[0] === 'X' ? null : fields[19];
	} catch (error) {
		if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
		throw error;
	}
}

// Use a separate reader so unrelated main DB writes cannot lock this journal.
function journalOwnsFile(root, filename) {
	const file = journalFile(root);
	if (!fs.statSync(file, { throwIfNoEntry: false })) return false;
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		// Read both tables in one snapshot while the operator hands ownership to a completion.
		db.exec('BEGIN');
		const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
		if (hasTable.get('writers') && db.prepare('SELECT 1 FROM writers WHERE filename = ?').get(filename)) return true;
		if (!hasTable.get('pending')) return false;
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
			store.db.exec(`CREATE TABLE IF NOT EXISTS recovery.writers (
				token TEXT PRIMARY KEY, filename TEXT NOT NULL, pid INTEGER NOT NULL, owner TEXT NOT NULL
			)`);
			const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':';
			this.owner = boot + processStart(process.pid);
			// A crashed writer has no completion to replay. Preserve other live writers and closed recordings.
			const retire = store.db.prepare('DELETE FROM recovery.writers WHERE pid = ? AND owner = ?');
			for (const { pid, owner } of store.db.prepare('SELECT DISTINCT pid, owner FROM recovery.writers').all()) {
				if (owner.startsWith(boot)) {
					try { if (owner === boot + processStart(pid)) continue; }
					catch (error) {
						// A restricted /proc cannot establish that another writer has exited.
						if (error.code === 'EACCES' || error.code === 'EPERM') continue;
						throw error;
					}
				}
				retire.run(pid, owner);
			}
			this.addWriter = store.db.prepare('INSERT INTO recovery.writers(token, filename, pid, owner) VALUES (?, ?, ?, ?)');
			this.removeWriter = store.db.prepare('DELETE FROM recovery.writers WHERE token = ?');
			this.insert = store.db.prepare('INSERT INTO recovery.pending(program) VALUES (?)');
			this.remove = store.db.prepare('DELETE FROM recovery.pending WHERE sequence = ?');
			this.complete = store.db.prepare('UPDATE recovery.pending SET program = ? WHERE sequence = ?');
		} catch (error) {
			store.db.exec('DETACH DATABASE recovery');
			throw error;
		}
	}

	startWriting(filename) {
		const token = randomUUID();
		this.addWriter.run(token, path.resolve(filename), process.pid, this.owner);
		return token;
	}

	closeWriter(token, completion) {
		// BEGIN deferred touches only the journal. The main database may already have a writer.
		return this.store.transaction(() => {
			this.removeWriter.run(token);
			if (completion) return this.append(completion.program, completion.outcome, completion.publishedAiring,
				completion.hookSequences, completion.segment);
		}, false);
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
