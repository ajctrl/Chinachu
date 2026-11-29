/*!
 *  Chinachu Task Operator Service (chinachu-operator)
 *
 *  Copyright (c) 2016 Yuki KAN and Chinachu Project Contributors
 *  https://chinachu.moe/
**/
'use strict';

const CONFIG_FILE = __dirname + '/config.json';
// 標準モジュールのロード
const fs = require('fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const child_process = require('child_process');
const { log } = require('./lib/logger');
const { StateStore } = require('./lib/state-store');
const { RecordingDeletions } = require('./lib/recording-deletions');
const { trackRecordingWrites } = require('./lib/recording-content');
const { RecordingJournal } = require('./lib/recording-journal');
const { saveRecording, finishRecording, sameAiring, publishedAiringOf, currentReservation, reservationForRetry } = require('./lib/program-state');
const { createGotifyNotifier } = require('./lib/gotify-notifier');
const { configureMirakurunClient } = require('./lib/mirakurun-client');

// ディレクトリチェック
if (!fs.existsSync('./data/') || !fs.existsSync('./log/') || !fs.existsSync('./web/')) {
	console.error('必要なディレクトリが存在しないか、カレントワーキングディレクトリが不正です。');
	process.exit(1);
}

// 追加モジュールのロード
const { default: dateFormat } = require('dateformat');
const nodemailer = require("nodemailer");
const chinachu = require('chinachu-common');
const mirakurun = new (require("mirakurun").default)();

//
let reserves = [];
let recording = [];
const releasedAttempts = [];
let recordingSaveRetry = null;
const receivedUpdates = new WeakMap();
let recordingPublished = false;
let startupRecordingRevision;
let journal;
let deletions;
let pendingCompletions = [];
let pendingHooks = [];
let shuttingDown = false;

// 設定の読み込み
const pkg = require("./package.json");
const config = require(CONFIG_FILE);

// settings
const schedulerIntervalTime = 1000 * 60 * 10;// 最長10分毎
const notifyIntervalTime = 1000 * 60 * 60 * 3;// 3時間毎
const prepTime = 1000 * 15;// 15秒前
const recordingPriority = config.recordingPriority || 2;
const conflictedPriority = config.conflictedPriority || 1;
const storageLowSpaceThresholdMB = config.storageLowSpaceThresholdMB || 3000;// 3 GB
const storageLowSpaceAction = config.storageLowSpaceAction || "remove"; // "none" | "stop" | "remove"
const storageLowSpaceNotifyTo = config.storageLowSpaceNotifyTo;// e-mail address
const storageLowSpaceCommand = config.storageLowSpaceCommand || null;// command

// setuid
if (process.platform !== "win32") {
	if (process.getuid() === 0) {
		if (typeof config.gid === "string" || typeof config.gid === "number") {
			process.setgid(config.gid);
		} else {
			process.setgid('video');
		}
		if (typeof config.uid === "string" || typeof config.uid === "number") {
			process.setuid(config.uid);
		} else {
			console.error("[fatal] 'uid' required in config.");
			process.exit(1);
		}
	}
}

// Mirakurun Client
const mirakurunPath = config.mirakurunPath || config.schedulerMirakurunPath || "http+unix://%2Fvar%2Frun%2Fmirakurun.sock/";
configureMirakurunClient(mirakurun, mirakurunPath);

mirakurun.userAgent = `Chinachu/${pkg.version} (operator)`;
mirakurun.priority = recordingPriority;

console.info(mirakurun);

// sendmail
const transporter = nodemailer.createTransport({ sendmail: true });

let store;

// 例外処理
process.on('uncaughtException', (err) => {
	console.error('uncaughtException: ' + err.stack);
});

// 保存先ディレクトリが存在しない場合には作成
if (!fs.existsSync(config.recordedDir)) {
	log('MKDIR: ' + config.recordedDir);
	fs.mkdirSync(config.recordedDir, { recursive: true });
}

// Gotify
let gotifyNotifier;
if (config.operGotify && config.operGotifyUrl && config.operGotifyToken && config.operGotifyFormat) {
	gotifyNotifier = createGotifyNotifier({
		url: config.operGotifyUrl,
		token: config.operGotifyToken,
		title: config.operGotifyTitle,
		priority: config.operGotifyPriority,
		timeout: config.operGotifyTimeout
	});
}

function notifyGotify(message) {
	gotifyNotifier(message)
		.then(() => log('[Gotify] Sent: ' + message))
		.catch(err => log('[Gotify] Error: ' + err.message));
}

let clock = Date.now();
let scheduler = null;
let scheduled = 0;
let stChecked = 0;
let stNotified = 0;

// メインループ
function checkReserves() {
	if (shuttingDown) return;

	clock = Date.now();

	for (let i = 0, l = reserves.length; i < l; i++) {
		reservesChecker(reserves[i]);
	}
	settlePendingHooks();
}

// 裏ループ
function checkServices() {
	if (shuttingDown) return;

	if ((scheduler === null) && (clock - scheduled > schedulerIntervalTime)) {
		startScheduler();
		scheduled = clock;
	}

	if (clock - stChecked > 1000 * 20) {
		storageChecker();
		stChecked = clock;
	}
}

// 予約時間チェック
function reservesChecker(program) {

	// スキップする
	if (program.isSkip) {
		return;
	}

	// 予約時間超過
	if (clock >= program.end) {
		return;
	}

	// 予約準備時間内
	if (program.start - clock < prepTime) {
		if (recording.some(item => item.id === program.id && (item._abortController || item._stream))) return;
		const completions = pendingCompletions.filter(entry => entry.program.id === program.id);
		const index = releasedAttempts.findIndex(entry => sameAiring(receivedUpdates.get(entry.program) ?? entry.program, program));
		if (completions.length || index >= 0) {
			if (index >= 0 && !releasedAttempts[index].retryable) return;
			let retry;
			try {
				const stopRevision = completions.some(entry => !entry.liveProgram) ? 0 : startupRecordingRevision;
				retry = reservationForRetry(store, program, stopRevision, releasedAttempts[index]?.program, completions);
			} catch (error) {
				if ((error.errcode & 255) === 5) return; // Recheck on the next tick when SQLite allows reads.
				throw error;
			}
			if (!retry || retry.program.end <= clock || retry.program.start - clock >= prepTime) return;
			program = retry.program;
			const pending = retry.pending;
			// The retry now owns any stop arriving before we publish its live state.
			if (index >= 0) releasedAttempts.splice(index, 1);
			if (pending) {
				pending.successor = program;
				recording = recording.filter(item => item !== pending.liveProgram);
			}
		}
		prepRecord(program);
	}
}

function exitWhenDrained() {
	if (shuttingDown && recording.length === 0 && pendingCompletions.length === 0 && recordingSaveRetry === null) process.exit(0);
}

function shutdown() {
	if (shuttingDown) return;
	shuttingDown = true;
	if (scheduler) {
		scheduler.kill('SIGQUIT');
		log('KILL: SIGQUIT -> Scheduler (pid=' + scheduler.pid + ')');
	}

	let cancelledPreparation = false;
	for (let i = recording.length - 1; i >= 0; i--) {
		const { _abortController, _stream } = recording[i];
		if (!_abortController) continue; // Already closing its file or retrying its commit.
		_abortController.abort();
		if (_stream) {
			_stream.destroy();
		} else {
			releaseUnrecorded(recording[i]);
			cancelledPreparation = true;
		}
	}
	if (cancelledPreparation) persistRecording();
	else exitWhenDrained();
}

for (const signal of ['SIGQUIT', 'SIGTERM', 'SIGINT']) process.on(signal, shutdown);

// スケジューラーを開始
function startScheduler() {
	if (scheduler !== null) { return; }

	var output, finalize;

	scheduler = child_process.spawn('./chinachu', [ 'update' ]);
	log('SPAWN: ./chinachu update (pid=' + scheduler.pid + ')');

	// ログ用
	output = fs.createWriteStream('./log/scheduler', { flags: 'a' });
	log('STREAM: ./log/scheduler');

	finalize = function () {

		log('EXIT: node app-scheduler.js (pid=' + scheduler.pid + ')');

		try { output.end(); } catch (ee) {}

		scheduler = null;
	};

	scheduler.stdout.on('data', function (data) {
		try {
			output.write(data);
		} catch (e) {
			log('ERROR: Scheduler -> Abort (' + e + ')');
			finalize();
		}
	});

	scheduler.once('exit', finalize);
}

// 番組ログ用
function printProgram(program) {
	return `#${program.id} ${dateFormat(new Date(program.start), "isoDateTime")} [${program.channel.name}] ${program.title}`
}

// Retry against the current list so a delayed save cannot restore a finished recording.
function persistRecording() {
	if (recordingSaveRetry !== null) return;
	try {
		const recovering = pendingCompletions.filter(entry => !entry.liveProgram).map(entry => entry.publishedAiring ?? entry.program);
		const updatedReserves = saveRecording(store, recording, startupRecordingRevision, releasedAttempts.map(entry => entry.program), recovering, receivedUpdates);
		if (updatedReserves) reserves = updatedReserves;
		releasedAttempts.length = 0;
		recordingPublished = true;
		log('WRITE: recording');
	} catch (error) {
		log('ERROR: recording metadata save failed: ' + error.message);
		recordingSaveRetry = setTimeout(() => {
			recordingSaveRetry = null;
			persistRecording();
		}, 1000);
		return;
	}
	exitWhenDrained();
}

function releaseUnrecorded(program, retryable = false) {
	delete program._abortController;
	recording = recording.filter(item => item !== program);
	releasedAttempts.push({ program, retryable });
}

// 録画準備
function prepRecord(program) {

	if (clock > program.end) {
		return;
	}

	log('PREPARE: ' + printProgram(program));

	// set priority
	mirakurun.priority = program.priority = program.priority || (program.isConflict ? conflictedPriority : recordingPriority);

	const abortController = new AbortController();
	Object.defineProperty(program, "_abortController", {
		configurable: true,
		enumerable: false,
		value: abortController
	});

	// get stream
	mirakurun.getProgramStream({
		id: parseInt(program.id, 36),
		decode: true,
		priority: program.priority,
		signal: abortController.signal
	})
		.then(async stream => {
			if (abortController.signal.aborted) { stream.destroy(); return; }
			try { await doRecord(program, stream); }
			catch (error) { stream.destroy(); throw error; }
		})
		.catch(err => {

			if (shuttingDown || program._abortController !== abortController || program._stream) {
				return;
			}

			if (abortController.signal.aborted) {
				log('ABORT: ' + printProgram(program));
			} else if (err.req) {
				log("ERROR: " + printProgram(program), err.req.path, err.statusCode, err.statusMessage);
			} else {
				log("ERROR: " + printProgram(program), err);
			}

			// リトライ
			setTimeout(() => {
				if (shuttingDown || program._abortController !== abortController) return;
				releaseUnrecorded(program, !abortController.signal.aborted);
				persistRecording();
			}, 5000);
		});

	recording.push(program);
	persistRecording();
}

const mirakurunTuner = {
	name: `Mirakurun (${mirakurun.host ? mirakurun.host : "UnixSocket"})`,
	command: "*",
	isScrambling: false
};

function recordedName(program) {
	return chinachu.formatRecordedName({ ...program, tuner: mirakurunTuner }, program.recordedFormat || config.recordedFormat);
}

// 録画実行
async function doRecord(program, stream) {
	const abortController = program._abortController;
	let completedProgram, stopRequested;

	// 保存先パス
	const recPath = chinachu.resolveRecordingPath(config.recordedDir, recordedName(program));
	const { signal } = abortController;
	let writer, inputError;
	const rememberError = error => { inputError = error; };
	stream.on('error', rememberError);
	try {
		for (;;) {
			try {
				writer = journal.startWriting(recPath);
				break;
			} catch (error) {
				if ((error.errcode & 255) !== 5) throw error;
			}
			// Keep the original tuner connection under backpressure until its claim commits.
			stream.pause();
			await delay(100, undefined, { signal });
			signal.throwIfAborted();
			if (inputError || stream.destroyed) throw inputError ?? new Error('Tuner stream closed');
			if (Date.now() >= (receivedUpdates.get(program)?.end ?? program.end)) {
				throw new Error('Reservation ended while waiting for the recording journal');
			}
		}
	} finally {
		stream.removeListener('error', rememberError);
	}

	// 保存先を安全に開き、以降はパスを再解決しない。
	let recFd, recFile, closing, writes;
	try {
		log('RECORD: ' + printProgram(program));

		// dummy
		program.tuner = mirakurunTuner;
		program.command = `mirakurun type=${program.channel.type} url=${stream.req.path} priority=${program.priority}`;// dummy
		program.pid = -1;// dummy
		program.recorded = recPath;
		recFd = chinachu.openRecordingFile(config.recordedDir, recPath, true);
		writes = trackRecordingWrites(recFd, fs);
		recFile = fs.createWriteStream(null, { fd: recFd, autoClose: true,
			fs: { write: writes.write, writev: writes.writev, close: closeRecordingFile } });
	} catch (error) {
		try { if (recFd !== undefined) fs.closeSync(recFd); }
		finally { releaseUnusedWriter(writer); }
		throw error;
	}
	log('STREAM: ' + recPath);
	Object.defineProperty(program, "_stream", {
		configurable: true,
		enumerable: false,
		value: stream
	});
	stream.pipe(recFile);

	// 録画プロセス終了時処理
	stream.once('end', finalize);
	stream.once('close', finalize);
	stream.once('error', err => {
		if (!abortController.signal.aborted) {
			log('ERROR: ' + printProgram(program), err);
		}
		finalize();
	});

	// An input can end before buffered writes and the file descriptor have drained.
	recFile.once('error', err => log('ERROR: ' + recPath, err));
	recFile.once('close', () => {
		finalize();
		delete program._stream;
		const outcome = completionOutcome();
		if (!outcome) {
			if (closing) discardCompletion(closing.sequence);
			releaseUnrecorded(program, !stopRequested);
			persistRecording();
			return;
		}
		// A close error can change the result after the writes have drained.
		if (closing.outcome !== outcome) {
			closing.outcome = outcome;
			closing.revise = true;
		}
		pendingCompletions.push(closing);
		persistCompletion(closing);
	});

	// 状態更新
	persistRecording();

	// Gotify
	if (gotifyNotifier && config.operGotifyFormat.start) {
		notifyGotify(
			config.operGotifyFormat.start
				.replace('<id>', program.id)
				.replace('<type>', program.channel.type)
				.replace('<channel>', ((program.channel.type === 'CS') ? program.channel.sid : program.channel.channel))
				.replace('<title>',   program.title)
				.replace('<fullTitle>', program.fullTitle)
				.replace('<channelname>', program.channel.name)
				.replace('<date>', dateFormat(new Date(program.start), "mm/dd"))
				.replace('<starttime>', dateFormat(new Date(program.start), "h:MM"))
				.replace('<endtime>', dateFormat(new Date(program.end), "h:MM"))
		);
	}

	function completionOutcome() {
		// An empty tuner stream can end cleanly before delivering any recording.
		if (!recFile.bytesWritten && !stopRequested) return null;
		if (recFile.writableFinished && !recFile.errored) return 'finished';
		if (!recFile.bytesWritten) return null;
		return stopRequested ? 'stopped-after-write-failure' : 'write-failed';
	}

	// All writes have drained, but the fd still owns the writer lock. A deleter
	// taking that lock after close must already be able to see our durable claim.
	function closeRecordingFile(fd, callback) {
		finalize();
		const outcome = completionOutcome();
		if (outcome) {
			if (!closing) {
				closing = { program: completedProgram, liveProgram: program, outcome };
				try { closing.segment = writes.segment(); }
				catch (error) { log('WARNING: recording checksum unavailable: ' + error.message); }
			}
			const published = publishedAiringOf(program);
			if (published.start !== completedProgram.start || published.end !== completedProgram.end) {
				closing.publishedAiring = { id: published.id, start: published.start, end: published.end };
			}
			const ownedHooks = pendingHooks.filter(hook => hook.writer === program && hook.program.recorded === recPath);
			if (ownedHooks.length) closing.hookSequences = ownedHooks.map(hook => hook.sequence);
		}
		try {
			const sequence = journal.closeWriter(writer, closing);
			if (closing) closing.sequence = sequence;
		} catch (error) {
			log('ERROR: recording journal save failed: ' + error.message);
			setTimeout(() => closeRecordingFile(fd, callback), 1000);
			return;
		}
		fs.close(fd, callback);
	}

	// お片付け
	function finalize() {
		if (completedProgram) return;
		// Closing the input below also aborts it. Remember whether a stop came first.
		stopRequested = abortController.signal.aborted;
		delete program.pid;
		delete program._abortController;
		// A blocked live-state commit must not discard a schedule update at close.
		completedProgram = { ...program, ...receivedUpdates.get(program), recorded: recPath };

		stream.unpipe();
		if (!abortController.signal.aborted) {
			abortController.abort();
		}

		if (!recFile.destroyed) recFile.end();
	}
}

function releaseUnusedWriter(token) {
	try { journal.closeWriter(token); }
	catch (error) {
		log('ERROR: recording writer cleanup failed: ' + error.message);
		setTimeout(() => releaseUnusedWriter(token), 1000);
	}
}

function discardCompletion(sequence) {
	try { journal.discard(sequence); }
	catch (error) {
		log('ERROR: recording journal cleanup failed: ' + error.message);
		setTimeout(() => discardCompletion(sequence), 1000);
	}
}

function retryCompletion(entry) {
	entry.retryTimer ??= setTimeout(() => {
		entry.retryTimer = null;
		persistCompletion(entry);
	}, 1000);
}

function runRecordedCommand(program) {
	if (!config.recordedCommand) return;
	const child = child_process.spawn(config.recordedCommand, [program.recorded, JSON.stringify(program)]);
	log('SPAWN: ' + config.recordedCommand + ' (pid=' + child.pid + ')');
}

function matchesRecordingPath(reserve, filename) {
	try { return path.resolve(config.recordedDir, recordedName(reserve)) === filename; }
	catch { return false; } // An invalid recording path cannot append to this file.
}

function willAppend(reserve, filename) {
	if (!reserve || reserve.isSkip || reserve.end <= Date.now()) return false;
	return matchesRecordingPath(reserve, filename);
}

function isHookSuccessor(hook, program, reserve) {
	return sameAiring(program, hook.successor) || (reserve && sameAiring(program, reserve));
}

function ownsHookCompletion(hook, entry, reserve) {
	return entry.program.recorded === hook.program.recorded &&
		(entry.hookSequences?.includes(hook.sequence) || isHookSuccessor(hook, entry.program, reserve));
}

function nextHookOwner(entry, later, reservations) {
	const { program, successor } = entry;
	const reserve = currentReservation(store, program, reservations);
	const closed = later.find(next => next.program.recorded === program.recorded && next.outcome === 'finished' && (
		(successor && next.liveProgram === successor) ||
		sameAiring(next.publishedAiring ?? next.program, entry.publishedAiring ?? program) ||
		(reserve && sameAiring(next.program, reserve))
	));
	if (closed) return closed.program;
	if (successor?._stream) return successor.recorded === program.recorded ? successor : null;
	if (successor?._abortController && matchesRecordingPath(successor, program.recorded)) return successor;
	if (reserve && !sameAiring(program, reserve) && willAppend(reserve, program.recorded)) return reserve;
}

// A postponed reservation can still be waiting for its first tuner request.
// Its hook stays in the journal across shutdown, independently of the saved history.
function settlePendingHooks() {
	for (const hook of pendingHooks) {
		try {
			const ready = store.transaction(() => {
				const reserve = currentReservation(store, hook.program, store.read('reserves'));
				const writer = recording.find(item => (item === hook.writer || isHookSuccessor(hook, item, reserve)) &&
					(item._stream ? item.recorded === hook.program.recorded :
						item._abortController && matchesRecordingPath(item, hook.program.recorded)));
				if (writer) {
					// Cancellation can erase the schedule move while this attempt is still writing.
					hook.writer = writer;
					return false;
				}
				if (pendingCompletions.some(entry => ownsHookCompletion(hook, entry, reserve))) return false;
				if (willAppend(reserve, hook.program.recorded)) return false;
				journal.discard(hook.sequence);
				return true;
			}, false);
			if (!ready) continue;
			pendingHooks = pendingHooks.filter(item => item !== hook);
			runRecordedCommand(hook.program);
		} catch (error) { log('ERROR: recording hook recovery failed: ' + error.message); }
	}
}

function persistCompletion(entry) {
	if (!pendingCompletions.includes(entry)) return;
	const { program, liveProgram, outcome } = entry;
	let result, supersededHooks = [];
	try {
		// Keep history in journal order so the latest airing retains the unsuffixed ID.
		const airings = pendingCompletions.filter(pending => pending.program.id === program.id);
		for (const pending of airings) {
			if (pending.revise) {
				journal.revise(pending.sequence, pending.program, pending.outcome, pending.publishedAiring, pending.hookSequences, pending.segment);
				delete pending.revise;
			}
		}
		if (airings[0] !== entry) return retryCompletion(entry);
		const later = airings.slice(1);
		result = journal.finish(entry.sequence, () => {
			if (outcome === 'finished' && pendingHooks.length) {
				const reservations = store.read('reserves');
				supersededHooks = pendingHooks.filter(hook =>
					ownsHookCompletion(hook, entry, currentReservation(store, hook.program, reservations)));
				for (const hook of supersededHooks) journal.discard(hook.sequence);
			}
			// A resumed attempt owns the live row, stop request and reservation.
			const resumed = entry.successor || later.some(next =>
				(next.publishedAiring && sameAiring(next.publishedAiring, entry.publishedAiring ?? program)) ||
				(outcome !== 'finished' && sameAiring(next.program, program)));
			const saved = resumed ? { historyEntry: store.addToHistory(program, entry.segment) } :
				finishRecording(store, program, { retryWrite: outcome === 'write-failed', now: Date.now(), publishedAiring: entry.publishedAiring, segment: entry.segment });
			if (config.recordedCommand && outcome === 'finished') {
				const owner = nextHookOwner(entry, later, saved.reserves ?? store.read('reserves'));
				if (owner) saved.hookSuccessor = { id: owner.id, start: owner.start, end: owner.end };
			}
			return saved;
		});
	} catch (error) {
		log('ERROR: recording metadata save failed: ' + error.message);
	}
	if (!result) return retryCompletion(entry);
	pendingHooks = pendingHooks.filter(hook => !supersededHooks.includes(hook));
	if (result.hookSuccessor) pendingHooks.push({ sequence: entry.sequence, program, successor: result.hookSuccessor });
	if (result.reserves) reserves = result.reserves;
	const completedProgram = result.historyEntry;
	if (liveProgram) recording = recording.filter(item => item !== liveProgram);
	pendingCompletions = pendingCompletions.filter(pending => pending !== entry);
	log('WRITE: recorded, recording');
	if (outcome !== 'finished') {
		log('WRITE FAILED: ' + printProgram(completedProgram));
		exitWhenDrained();
		return;
	}

	// ポストプロセス
	if (!result.hookSuccessor) runRecordedCommand(completedProgram);

	// Gotify
	if (gotifyNotifier && config.operGotifyFormat.end) {
		notifyGotify(
			config.operGotifyFormat.end
				.replace('<id>', completedProgram.id)
				.replace('<type>', completedProgram.channel.type)
				.replace('<channel>', ((completedProgram.channel.type === 'CS') ? completedProgram.channel.sid : completedProgram.channel.channel))
				.replace('<title>', completedProgram.title)
				.replace('<fullTitle>', completedProgram.fullTitle)
				.replace('<channelname>', completedProgram.channel.name)
				.replace('<date>', dateFormat(new Date(completedProgram.start), "mm/dd"))
				.replace('<starttime>', dateFormat(new Date(completedProgram.start), "h:MM"))
				.replace('<endtime>', dateFormat(new Date(completedProgram.end), "h:MM"))
		);
	}

	log('FIN: ' + printProgram(completedProgram));
	exitWhenDrained();
}

// 録画中止
function stopRecording(request) {

	const program = recording.find(item => item === request || sameAiring(publishedAiringOf(item), request));

	if (program && program._abortController) {
		const preparing = !program._stream;
		program._abortController.abort();
		if (preparing) {
			releaseUnrecorded(program);
			persistRecording();
		}
	}
}

// ストレージチェック
function storageChecker() {

	return fs.statfs(config.recordedDir, async (err, info) => {
		if(err) {
			return;
		}

		const availableMB = stat => stat.bavail * stat.bsize / 1024 / 1024;
		const freeMB = availableMB(info);
		if (freeMB < storageLowSpaceThresholdMB) {
			stChecked = 0;// すぐに再チェックするため
			log(`ALERT: Storage Low Space! (${freeMB} MB < ${storageLowSpaceThresholdMB} MB)`);

			// 1. 指定コマンド実行
			if (storageLowSpaceCommand) {
				const command = child_process.spawn(storageLowSpaceCommand);
				log('SPAWN: ' + storageLowSpaceCommand + ' (pid=' + command.pid + ')');
			}

			// 2. アクション
			if (storageLowSpaceAction === "stop") {
				// 録画停止
				recording.forEach(stopRecording);
			} else if (storageLowSpaceAction === "remove") {
				// 削除
				try {
					await deletions.removeOldest(log, async () => {
						const current = await fs.promises.statfs(config.recordedDir);
						return availableMB(current) < storageLowSpaceThresholdMB;
					});
				} catch (error) { log('ERROR: automatic recording cleanup failed: ' + error.message); }
			}

			// 3. メール通知
			if (storageLowSpaceNotifyTo && clock - stNotified > notifyIntervalTime) {
				stNotified = clock;

				transporter.sendMail({
					from: "Chinachu <chinachu@localhost>",
					to: storageLowSpaceNotifyTo,
					subject: "[Chinachu] ALERT: Storage Low Space!",
					text: `Current Free Space is ${freeMB} MB.\nThreshold is ${storageLowSpaceThresholdMB} MB.`
				}, (err, info) => {
					if (err) {
						console.log(err);
					}
				});
			}
		}
	});
}

// Keep the verified reservation object that preparation will use, even if SQLite
// becomes unreadable before the tuner opens or a cancellation removes the move.
function readReservations() {
	reserves = store.read('reserves');
	for (const hook of pendingHooks) {
		if (!recording.includes(hook.writer)) hook.writer = currentReservation(store, hook.program, reserves);
	}
}

// データ更新監視
function onStateChange(name) {
	if (shuttingDown) return;
	if (name === 'reserves') {
		store.transaction(() => {
			readReservations();
			const attempts = recording.filter(program => program._abortController).concat(releasedAttempts.map(entry => entry.program));
			for (const program of attempts) {
				const reserve = currentReservation(store, receivedUpdates.get(program) ?? program, reserves);
				if (reserve) receivedUpdates.set(program, reserve);
			}
		}, false);
		if (recording.length > 0) persistRecording();
	} else if (name === 'recording' && recordingPublished) {
		store.read('recording').filter(program => program.abort).forEach(stopRecording);
	}
}

function startOperator() {
	try {
		store ??= new StateStore(__dirname);
		store.db.exec('PRAGMA busy_timeout = 0');
		journal ??= new RecordingJournal(store, __dirname);
		deletions ??= new RecordingDeletions(store, config.recordedDir);
		store.transaction(() => {
			startupRecordingRevision = store.revision('recording').revision;
			const queued = journal.pending();
			pendingCompletions = queued.filter(entry => entry.outcome !== 'pending-hook');
			pendingHooks = queued.filter(entry => entry.outcome === 'pending-hook');
			readReservations();
			store.watch(onStateChange);
		}, false);
	} catch (error) {
		if ((error.errcode & 255) !== 5) {
			console.error(error);
			process.exit(1);
			return;
		}
		log('Waiting to read reservations: ' + error.message);
		setTimeout(startOperator, 1000);
		return;
	}
	deletions.recover(log);
	setInterval(() => deletions.recover(log), 60000);
	for (const entry of pendingCompletions) persistCompletion(entry);
	settlePendingHooks();
	persistRecording();
	setInterval(checkReserves, 3000);
	setInterval(checkServices, 6000);
}

startOperator();
