'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { DatabaseSync } = require('node:sqlite');
const { sameRecordingExtent } = require('../common/lib/recording-path');
const { sameReservation } = require('./reservation-planner');

const legacyFiles = {
	schedule: 'data/schedule.json',
	reserves: 'data/reserves.json',
	recording: 'data/recording.json',
	recorded: 'data/recorded.json',
	rules: 'rules.json',
	excludes: 'excludes.json'
};

function omitLegacyHistoryFlag(name, items) {
	if (name === 'recorded' && Array.isArray(items)) {
		for (const item of items) {
			if (item && typeof item === 'object') delete item.isPartial;
		}
	}
	return items;
}

function readLegacy(root, name) {
	const filename = path.join(root, legacyFiles[name]);
	try {
		const text = fs.readFileSync(filename, 'utf8');
		if (text === '' && name !== 'excludes') return [];
		return omitLegacyHistoryFlag(name, JSON.parse(text));
	} catch (error) {
		if (error.code !== 'ENOENT') throw new Error(filename + ': ' + error.message, { cause: error });
		if (name !== 'excludes') return [];
		const configText = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
		const config = JSON.parse(configText.replace(/^\uFEFF/, ''));
		return config.autoExclusionRules === undefined ? [] : config.autoExclusionRules;
	}
}

function checkList(name, items) {
	if (!Array.isArray(items) || !items.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
		throw new Error(name + ' はJSONオブジェクトの配列にしてください。');
	}
}

function uniqueReservations(items) {
	const byId = new Map();
	for (const item of items) {
		if (item.id != null) byId.set(item.id, byId.has(item.id) ? null : item);
	}
	return byId;
}

class StateStore {
	constructor(root, { simulation = false } = {}) {
		this.root = root;
		const filename = path.join(root, 'data', 'chinachu.sqlite');
		if (!simulation) {
			// Let administrators share the DB through the service group and umask.
			try { fs.closeSync(fs.openSync(filename, 'wx', 0o660)); }
			catch (error) { if (error.code !== 'EEXIST') throw error; }
		}
		// A simulation on a legacy installation imports into memory only.
		const inMemory = simulation && !fs.existsSync(filename);
		this.db = new DatabaseSync(inMemory ? ':memory:' : filename, { readOnly: simulation && !inMemory });
		try {
			this.db.exec('PRAGMA busy_timeout = 10000');
			if (this.version() === 0) {
				if (simulation && !inMemory) {
					// Retry an incomplete legacy migration without changing its DB.
					this.close();
					this.db = new DatabaseSync(':memory:');
				}
				this.transaction(() => {
					if (this.version() === 0) this.importLegacy(root);
				});
			}
			if (this.version() !== 1) throw new Error('未対応のデータベース形式です: ' + filename);
		} catch (error) {
			this.close();
			throw error;
		}
	}

	version() { return this.db.prepare('PRAGMA user_version').get().user_version; }

	close() { this.db.close(); }

	// Acquire the write lock before reading values that will be changed. Nested
	// operations participate in the same commit, including revision changes.
	transaction(work, write = true) {
		if (this.db.isTransaction) return work();
		this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
		try {
			const result = work();
			this.db.exec('COMMIT');
			return result;
		} catch (error) {
			if (this.db.isTransaction) this.db.exec('ROLLBACK');
			throw error;
		}
	}

	importLegacy(root) {
		this.db.exec(`
			CREATE TABLE revisions (
				name TEXT PRIMARY KEY, revision INTEGER NOT NULL, modified INTEGER NOT NULL, previous_modified INTEGER NOT NULL
			);
			CREATE TABLE items (
				name TEXT NOT NULL REFERENCES revisions(name), position INTEGER NOT NULL, value TEXT NOT NULL,
				PRIMARY KEY (name, position)
			) WITHOUT ROWID;
			CREATE INDEX recorded_id ON items(json_extract(value, '$.id')) WHERE name = 'recorded';
			CREATE TABLE previous_excludes (position INTEGER PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE channels (
				position INTEGER PRIMARY KEY, value TEXT NOT NULL,
				id GENERATED ALWAYS AS (json_extract(value, '$.id')) VIRTUAL
			);
			CREATE INDEX channel_id ON channels(id);
			CREATE TABLE programs (
				channel_position INTEGER NOT NULL REFERENCES channels(position) ON DELETE CASCADE,
				position INTEGER NOT NULL, value TEXT NOT NULL,
				id GENERATED ALWAYS AS (json_extract(value, '$.id')) VIRTUAL,
				start INTEGER GENERATED ALWAYS AS (json_extract(value, '$.start')) VIRTUAL,
				end INTEGER GENERATED ALWAYS AS (json_extract(value, '$.end')) VIRTUAL,
				PRIMARY KEY (channel_position, position)
			) WITHOUT ROWID;
			CREATE INDEX program_id ON programs(id);
			CREATE INDEX channel_airtime ON programs(channel_position, start, end);
			CREATE INDEX airtime ON programs(start, end);
		`);
		const insert = this.db.prepare('INSERT INTO revisions VALUES (?, 0, 0, 0)');
		for (const [name, filename] of Object.entries(legacyFiles)) {
			const original = readLegacy(root, name);
			insert.run(name);
			try {
				this.replace(name, original);
				if (name === 'schedule') {
					const stat = fs.statSync(path.join(root, filename), { throwIfNoEntry: false });
					if (stat) this.db.prepare("UPDATE revisions SET modified = ? WHERE name = 'schedule'").run(stat.mtime.getTime());
				}
				if (!isDeepStrictEqual(this.read(name), original)) throw new Error('移行後の照合に失敗しました。');
			} catch (error) {
				throw new Error(filename + ': ' + error.message, { cause: error });
			}
		}
		this.db.exec('PRAGMA user_version = 1');
	}

	read(name) {
		if (name === 'schedule') {
			return this.transaction(() => {
				const channels = this.db.prepare('SELECT value FROM channels ORDER BY position').all()
					.map(row => ({ ...JSON.parse(row.value), programs: [] }));
				for (const row of this.db.prepare('SELECT channel_position, value FROM programs ORDER BY channel_position, position').iterate()) {
					channels[row.channel_position].programs.push(JSON.parse(row.value));
				}
				return channels;
			}, false);
		}
		const items = this.db.prepare('SELECT value FROM items WHERE name = ? ORDER BY position').all(name)
			.map(row => JSON.parse(row.value));
		return omitLegacyHistoryFlag(name, items);
	}

	programs(channelPosition = null, time = null) {
		const conditions = [], params = [];
		if (channelPosition !== null) { conditions.push('channel_position = ?'); params.push(channelPosition); }
		if (time !== null) { conditions.push('start <= ? AND end >= ?'); params.push(time, time); }
		const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
		return this.db.prepare('SELECT value FROM programs' + where + ' ORDER BY channel_position, position').all(...params)
			.map(row => JSON.parse(row.value));
	}

	channelMetadata(id) {
		// Channel rows contain only metadata. Program listings live in the programs table.
		const row = this.db.prepare('SELECT value FROM channels WHERE id = ? ORDER BY position DESC LIMIT 1').get(id);
		return row ? JSON.parse(row.value) : null;
	}

	channel(id, time = null) {
		return this.transaction(() => {
			const row = this.db.prepare('SELECT position, value FROM channels WHERE id = ? ORDER BY position DESC LIMIT 1').get(id);
			return row ? { ...JSON.parse(row.value), programs: this.programs(row.position, time) } : null;
		}, false);
	}

	program(id) {
		if (id == null) return null;
		const row = this.db.prepare('SELECT value FROM programs WHERE id = ? ORDER BY channel_position DESC, position DESC LIMIT 1').get(id);
		return row ? JSON.parse(row.value) : null;
	}

	// Scheduler logs resolve a reused ID to the first airing in schedule order.
	firstProgramsById(ids) {
		const result = new Map();
		if (!ids.length) return result;
		const rows = this.db.prepare(`
			SELECT ids.value AS id, (
				SELECT value FROM programs WHERE id = ids.value
				ORDER BY channel_position, position LIMIT 1
			) AS program FROM json_each(?) AS ids
		`).all(JSON.stringify([...new Set(ids)]));
		for (const row of rows) {
			if (row.program !== null) result.set(row.id, JSON.parse(row.program));
		}
		return result;
	}

	hasReservationMoves() {
		return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'reservation_moves'").get());
	}

	wasRescheduled(previous, current) {
		if (!this.hasReservationMoves()) {
			// Existing v1 database, before its first reservation write.
			return sameReservation(previous, current, this.revision('reserves').modified);
		}
		return Boolean(this.db.prepare('SELECT 1 FROM reservation_moves WHERE id = ? AND start = ?').get(previous.id, previous.start));
	}

	// Keep former starts for the lifetime of a single, unambiguous reservation.
	// Capture the move in the transaction which first sees the new schedule.
	trackReservationMoves(items) {
		const previous = uniqueReservations(this.read('reserves'));
		const next = uniqueReservations(items);
		const firstWrite = !this.hasReservationMoves();
		if (firstWrite) this.db.exec('CREATE TABLE reservation_moves (id, start INTEGER, PRIMARY KEY (id, start)) WITHOUT ROWID');
		const moved = this.db.prepare('INSERT OR IGNORE INTO reservation_moves VALUES (?, ?)');
		const forget = this.db.prepare('DELETE FROM reservation_moves WHERE id = ?');
		if (firstWrite) {
			// A v1 database may already have a postponed, still-published recording.
			const modified = this.revision('reserves').modified;
			for (const live of this.read('recording')) {
				const reserve = previous.get(live.id);
				if (reserve && live.start != null && live.start !== reserve.start && sameReservation(live, reserve, modified)) {
					moved.run(live.id, live.start);
				}
			}
		}
		const at = Date.now();
		for (const [id, old] of previous) {
			const reserve = next.get(id);
			if (old && reserve && old.start === reserve.start) continue;
			if (old && reserve && old.start != null && sameReservation(old, reserve, at)) moved.run(id, old.start);
			else forget.run(id);
		}
	}

	replace(name, items) {
		if (!Object.hasOwn(legacyFiles, name)) throw new Error('不明なデータ種別です: ' + name);
		checkList(name, items);
		this.transaction(() => {
			if (name === 'schedule') {
				this.db.exec('DELETE FROM channels');
				const channel = this.db.prepare('INSERT INTO channels(position, value) VALUES (?, ?)');
				const program = this.db.prepare('INSERT INTO programs(channel_position, position, value) VALUES (?, ?, ?)');
				items.forEach((station, index) => {
					checkList('programs', station.programs);
					// Keep the original key position when serializing legacy HTTP responses.
					channel.run(index, JSON.stringify({ ...station, programs: [] }));
					station.programs.forEach((item, position) => program.run(index, position, JSON.stringify(item)));
				});
			} else {
				// The initial JSON import has no preceding reservation list.
				if (name === 'reserves' && this.revision(name).revision > 0) this.trackReservationMoves(items);
				if (name === 'excludes') {
					this.db.exec(`DELETE FROM previous_excludes;
						INSERT INTO previous_excludes SELECT position, value FROM items WHERE name = 'excludes'`);
				}
				// A history cleanup can reorder survivors or update their WUI flags.
				const retainContent = name === 'recorded' && this.hasRecordingContent();
				const saved = new Map();
				if (retainContent) {
					for (const row of this.db.prepare("SELECT value, content FROM items WHERE name = 'recorded' AND content IS NOT NULL").iterate()) {
						const { id, start, recorded } = JSON.parse(row.value);
						saved.set(JSON.stringify([id, start, recorded]), row.content);
					}
				}
				this.db.prepare('DELETE FROM items WHERE name = ?').run(name);
				if (saved.size) {
					const insert = this.db.prepare('INSERT INTO items(name, position, value, content) VALUES (?, ?, ?, ?)');
					items.forEach((item, index) => insert.run(name, index, JSON.stringify(item),
						saved.get(JSON.stringify([item.id, item.start, item.recorded])) ?? null));
				} else {
					const insert = this.db.prepare('INSERT INTO items(name, position, value) VALUES (?, ?, ?)');
					items.forEach((item, index) => insert.run(name, index, JSON.stringify(item)));
				}
			}
			this.markChanged(name);
		});
	}

	// The caller selects indexes from the current history in the same write
	// transaction. Keep the surviving positions to avoid rewriting their pages.
	pruneHistory(indexes, annotatedHistory) {
		if (!indexes.size) return;
		this.transaction(() => {
			const columns = annotatedHistory ? 'position, value' : 'position';
			const rows = this.db.prepare(`SELECT ${columns} FROM items WHERE name = 'recorded' ORDER BY position`).all();
			const remove = this.db.prepare("DELETE FROM items WHERE name = 'recorded' AND position = ?");
			for (const index of indexes) remove.run(rows[index].position);
			if (annotatedHistory) {
				// Detail GETs can annotate the WUI snapshot before a history edit.
				const update = this.db.prepare("UPDATE items SET value = ? WHERE name = 'recorded' AND position = ?");
				for (const [index, row] of rows.entries()) {
					if (indexes.has(index)) continue;
					const item = JSON.parse(row.value);
					const { isRemoved } = annotatedHistory[index];
					if (item.isRemoved === isRemoved) continue;
					item.isRemoved = isRemoved;
					update.run(JSON.stringify(item), row.position);
				}
			}
			this.markChanged('recorded');
		});
	}

	// Mirakurun can reuse a program ID. Retain the older file under its
	// time-suffixed ID, or move the same recording to the end of the history.
	addToHistory(program, segment) {
		return this.transaction(() => {
			const previous = this.db.prepare(`SELECT * FROM items WHERE name = 'recorded'
				AND json_extract(value, '$.id') = ? ORDER BY position LIMIT 1`).get(program.id);
			if (previous) {
				const item = JSON.parse(previous.value);
				if (item.recorded === program.recorded) {
					this.db.prepare("DELETE FROM items WHERE name = 'recorded' AND position = ?").run(previous.position);
				} else {
					item.id += '-' + item.start.toString(36);
					this.db.prepare("UPDATE items SET value = ? WHERE name = 'recorded' AND position = ?").run(JSON.stringify(item), previous.position);
				}
			}
			const { position } = this.db.prepare(`INSERT INTO items(name, position, value) SELECT 'recorded', coalesce(max(position), -1) + 1, ?
				FROM items WHERE name = 'recorded' RETURNING position`).get(JSON.stringify(program));
			if (segment) {
				const prior = previous?.content && JSON.parse(previous.content);
				let content;
				if (segment.before.split(':')[2] === '0') {
					content = { origin: segment.before, parts: [] };
				} else if (sameRecordingExtent(prior?.fingerprint, segment.before) && JSON.parse(previous.value).recorded === program.recorded) {
					content = prior;
				}
				if (content) {
					content.fingerprint = segment.after;
					if (segment.size) content.parts.push({ size: segment.size, digest: segment.digest });
					if (!this.hasRecordingContent()) this.db.exec('ALTER TABLE items ADD COLUMN content TEXT');
					this.db.prepare("UPDATE items SET content = ? WHERE name = 'recorded' AND position = ?")
						.run(JSON.stringify(content), position);
				}
			}
			this.markChanged('recorded');
			return program;
		});
	}

	hasRecordingContent() {
		return Boolean(this.db.prepare("SELECT 1 FROM pragma_table_info('items') WHERE name = 'content'").get());
	}

	recordingContent(key) {
		if (!this.hasRecordingContent()) return;
		const [id, start, filename] = JSON.parse(key);
		const row = this.db.prepare(`SELECT content FROM items WHERE name = 'recorded' AND json_extract(value, '$.id') IN (?, ?)
			AND json_extract(value, '$.start') IS ? AND json_extract(value, '$.recorded') = ? AND content IS NOT NULL LIMIT 1`)
			.get(id, Number.isSafeInteger(start) ? id + '-' + start.toString(36) : id, start, filename);
		return row && JSON.parse(row.content);
	}

	markChanged(name) {
		this.db.prepare('UPDATE revisions SET revision = revision + 1, previous_modified = modified, modified = ? WHERE name = ?')
			.run(Date.now(), name);
	}

	revision(name) {
		return this.db.prepare('SELECT revision, modified, previous_modified FROM revisions WHERE name = ?').get(name);
	}

	// Initialize the cursor before exposing the watcher, so a separate process
	// can commit immediately after startup without losing its notification.
	watch(onChange, interval = 250) {
		const query = this.db.prepare('SELECT name, revision FROM revisions');
		const seen = new Map(query.all().map(row => [row.name, row.revision]));
		const timer = setInterval(() => {
			try {
				for (const { name, revision } of query.all()) {
					if (seen.get(name) === revision) continue;
					onChange(name);
					seen.set(name, revision);
				}
			} catch (error) { console.error(error); }
		}, interval);
		return { close() { clearInterval(timer); } };
	}
}

module.exports = { StateStore };

if (require.main === module) {
	const root = path.resolve(__dirname, '..');
	const store = new StateStore(root);
	try {
		store.transaction(() => {
			console.log('data/chinachu.sqlite');
			console.log('schedule: ' + store.db.prepare('SELECT count(*) AS count FROM channels').get().count);
			console.log('programs: ' + store.db.prepare('SELECT count(*) AS count FROM programs').get().count);
			const count = store.db.prepare('SELECT count(*) AS count FROM items WHERE name = ?');
			for (const name of Object.keys(legacyFiles)) {
				if (name !== 'schedule') console.log(name + ': ' + count.get(name).count);
			}
		}, false);
	} finally { store.close(); }
}
