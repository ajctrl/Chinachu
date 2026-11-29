'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const NFS_SUPER_MAGIC = 0x6969;
const nfsDeleteLock = '.chinachu-delete.lock';

function isNfs(fd, io) {
	return io.statfsSync('/proc/self/fd/' + fd).type === NFS_SUPER_MAGIC;
}

function validateFormat(name) {
	if (typeof name !== 'string' || !name || Buffer.byteLength(name) > 4096 ||
		/[\x00-\x1f\x7f]/.test(name) || path.posix.isAbsolute(name) || path.win32.isAbsolute(name) ||
		/^[a-z]:/i.test(name) || name.split(/[\\/]/).some(part => part === '..')) {
		throw new Error('録画ファイル名は保存先内の相対パスで指定してください。');
	}
	const extension = path.extname(name);
	if (Buffer.byteLength(extension) >= 255) throw new Error('録画ファイル名の拡張子が長すぎます。');
	for (const match of name.matchAll(/<episode:([0-9]+)>/g)) {
		if (Number(match[1]) > 64) throw new Error('話数の桁数が大きすぎます。');
	}
	return name;
}

function resolveRecordingPath(directory, name, io = fs) {
	validateFormat(name);
	const root = path.resolve(directory);
	const target = path.resolve(root, name);
	const relative = path.relative(root, target);
	if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
		throw new Error('録画ファイルの保存先が録画ディレクトリ外です。');
	}
	// Allow a configured root symlink, but never follow symlinks below that root.
	let current = root;
	for (const part of relative.split(path.sep)) {
		current = path.join(current, part);
		try {
			if (io.lstatSync(current).isSymbolicLink()) throw new Error('録画保存先にシンボリックリンクは使用できません。');
		} catch (error) { if (error.code !== 'ENOENT') throw error; }
	}
	return target;
}

// Node has no openat/unlinkat API. On Linux, /proc/self/fd pins each opened
// directory while the next single component is resolved with O_NOFOLLOW.
// The configured root (including an intentional root symlink) is trusted;
// directories below it must never be resolved again through their old names.
function withParent(directory, filename, create, action, io = fs, onMissing, expectedRoot, expectedParent) {
	if (!directory || typeof filename !== 'string') throw new Error('録画保存先が不正です。');
	const root = path.resolve(directory);
	const relative = path.relative(root, path.resolve(filename));
	validateFormat(relative);
	const parts = relative.split(path.sep);
	const name = parts.pop();
	const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
	if (process.platform !== 'linux' || !O_DIRECTORY || !O_NOFOLLOW) {
		throw new Error('安全な録画ファイル操作にはLinuxと/procが必要です。');
	}
	let parent = io.openSync(root, O_RDONLY | O_DIRECTORY);
	let location, target;
	try {
		const rootIdentity = directoryIdentity(parent, io);
		if (expectedRoot != null && expectedRoot !== rootIdentity) {
			throw Object.assign(new Error('録画先ディレクトリが変わっています。'), { status: 409 });
		}
		for (const part of parts) {
			const nextPath = '/proc/self/fd/' + parent + '/' + part;
			if (create) {
				try { io.mkdirSync(nextPath); }
				catch (error) { if (error.code !== 'EEXIST') throw error; }
			}
			const next = io.openSync(nextPath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
			io.closeSync(parent);
			parent = next;
		}
		const parentIdentity = parts.length ? directoryIdentity(parent, io) : rootIdentity;
		if (expectedParent != null && expectedParent !== parentIdentity) {
			throw Object.assign(new Error('録画ファイルの親ディレクトリが変わっています。'), { status: 409 });
		}
		location = { rootIdentity, parentIdentity };
		target = '/proc/self/fd/' + parent + '/' + name;
		if (name === nfsDeleteLock && isNfs(parent, io)) throw new Error('録画削除用のロックファイルは指定できません。');
		return action(target, parent, location);
	} catch (error) {
		if (onMissing && error.code === 'ENOENT' && error.path?.startsWith('/proc/self/fd/' + parent + '/')) {
			if (!target || error.path === target) return onMissing(location, error);
		}
		throw error;
	} finally { io.closeSync(parent); }
}

function directoryIdentity(fd, io) {
	try {
		const stat = io.statSync('/proc/self/fd/' + fd, { bigint: true });
		return stat.dev + ':' + stat.ino;
	} catch (cause) {
		throw Object.assign(new Error('録画ファイル操作に必要な/proc/self/fdを利用できません。', { cause }), { code: 'ENOTSUP' });
	}
}

// For requests saved before parentIdentity existed, the root identifies a direct child's parent.
function savedParentIdentity(directory, request) {
	return request.parentIdentity ?? (path.dirname(path.resolve(request.filename)) === path.resolve(directory) ? request.rootIdentity : null);
}

// util-linux flock locks the inherited open file description until its last fd closes.
function lockFile(fd, mode) {
	const result = spawnSync('flock', ['-n', '-E', '75', mode, '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
	if (result.error) throw result.error;
	if (result.status !== 0) throw Object.assign(new Error('録画ファイルをロックできません。'), {
		status: result.status === 75 ? 409 : 500
	});
}

function openRecordingFile(directory, filename, write = false, io = fs) {
	return withParent(directory, filename, write, target => {
		const c = fs.constants;
		const flags = (write ? c.O_WRONLY | c.O_CREAT | c.O_APPEND : c.O_RDONLY) | c.O_NOFOLLOW | c.O_NONBLOCK;
		const fd = io.openSync(target, flags, 0o666);
		try {
			// NFS exclusive locks require a writable fd. The writer holds it
			// until close, and a deleter probes with a shared lock on its read fd.
			if (write) lockFile(fd, isNfs(fd, io) ? '-x' : '-s');
			const stat = io.fstatSync(fd, { bigint: true });
			if (!stat.isFile() || stat.nlink !== 1n) throw new Error('録画ファイルはハードリンクのない通常ファイルである必要があります。');
			if (write) {
				const entry = io.lstatSync(target, { bigint: true });
				if (entry.dev !== stat.dev || entry.ino !== stat.ino) throw Object.assign(new Error('録画ファイルが変更されています。'), { status: 409 });
			}
			return fd;
		} catch (error) { io.closeSync(fd); throw error; }
	}, io);
}

function fingerprint(stat) {
	return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs, stat.birthtimeNs].join(':');
}

// Writer checksums cover the bytes. chmod or touch can change the timestamps
// between segments or before verification without changing the file contents.
function sameRecordingExtent(first, second) {
	if (!first || !second) return false;
	const [dev, ino, size, , , birth] = first.split(':');
	const [otherDev, otherIno, otherSize, , , otherBirth] = second.split(':');
	return Boolean(birth && birth !== '0' && birth === otherBirth && dev === otherDev && ino === otherIno && size === otherSize);
}

function matchesFingerprint(current, expected) {
	// Pending deletions from earlier versions stored only the first four fields.
	return current === expected || (typeof expected === 'string' && expected.split(':').length === 4 &&
		current.startsWith(expected + ':'));
}

function recordingTarget(directory, filename, io = fs, { expectedRoot, expectedParent, allowMissingParent = false } = {}) {
	return withParent(directory, filename, false, (target, parent, location) => ({
		...location, fingerprint: fingerprint(io.lstatSync(target, { bigint: true }))
	}), io, (location, error) => {
		if (location) return { ...location, fingerprint: null };
		// This handler only sees missing path components below an opened root.
		if (allowMissingParent && expectedParent == null) return null;
		throw error;
	}, expectedRoot, expectedParent);
}

function withIdleRecording(target, io, action) {
	const stat = io.lstatSync(target, { bigint: true });
	if (!stat.isFile()) return action(stat);
	const fd = io.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		lockFile(fd, isNfs(fd, io) ? '-s' : '-x');
		const locked = io.fstatSync(fd, { bigint: true });
		if (fingerprint(io.lstatSync(target, { bigint: true })) !== fingerprint(locked)) {
			throw Object.assign(new Error('録画ファイルが変更されています。'), { status: 409 });
		}
		return action(locked);
	} finally { io.closeSync(fd); }
}

// Hash the original byte range outside the database transaction. Both ends of
// the read must see the same file version, even when a writer still has it open.
async function recordingPrefix(directory, request, io = fs, writtenContent) {
	const [dev, ino, size, ctime, , birth] = request.fingerprint?.split(':') || [];
	const length = Number(size);
	if (!birth || birth === '0' || !Number.isSafeInteger(length) || (!writtenContent && length <= 0)) return null;
	let fd;
	try {
		fd = withParent(directory, request.filename, false, target => {
			if (!io.lstatSync(target).isFile()) return;
			return io.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		}, io, undefined, request.rootIdentity, savedParentIdentity(directory, request));
		if (fd === undefined) return null;
		const stat = io.fstatSync(fd, { bigint: true });
		const current = fingerprint(stat);
		if (!stat.isFile() || stat.nlink !== 1n || String(stat.dev) !== dev || String(stat.ino) !== ino ||
			String(stat.birthtimeNs) !== birth) return null;
		if (writtenContent) {
			// A truncation can start a new recording on the same inode.
			const originTime = writtenContent.origin.split(':')[3];
			if (!request.rootIdentity || !savedParentIdentity(directory, request) ||
				!sameRecordingExtent(current, writtenContent.fingerprint) ||
				(request.fingerprint !== writtenContent.origin && BigInt(ctime) <= BigInt(originTime))) return null;
		} else if (request.contentHash) {
			if (stat.size < BigInt(size)) return null;
		} else if (current !== request.fingerprint) return null;
		const buffer = Buffer.allocUnsafe(256 * 1024);
		let offset = 0;
		for (const part of writtenContent?.parts ?? [{ size: length }]) {
			const hash = createHash('sha256');
			const end = offset + part.size;
			while (offset < end) {
				const count = await new Promise((resolve, reject) => io.read(fd, buffer, 0, Math.min(buffer.length, end - offset), offset,
					(error, bytes) => error ? reject(error) : resolve(bytes)));
				if (!count || fingerprint(io.fstatSync(fd, { bigint: true })) !== current) return null;
				hash.update(buffer.subarray(0, count));
				offset += count;
			}
			const digest = hash.digest('hex');
			if (!writtenContent) return { token: request.token, fingerprint: current, digest };
			if (digest !== part.digest) return { token: request.token, fingerprint: current, writerVerified: false };
		}
		if (BigInt(offset) === stat.size) return { token: request.token, fingerprint: current, writerVerified: true };
		return null;
	} catch (error) {
		// An inaccessible or changing file provides no evidence for a retry.
		if (error.code || error.status) return null;
		throw error;
	} finally { if (fd !== undefined) io.closeSync(fd); }
}

// Only a fresh deletion decision may accept an append or a metadata change.
function recordingTargetForRetry(directory, request, io = fs, manual = false, proof) {
	const previous = request.fingerprint;
	const expectedParent = savedParentIdentity(directory, request);
	return withParent(directory, request.filename, false, (target, parent, location) => withIdleRecording(target, io, stat => {
		const current = fingerprint(stat);
		if (matchesFingerprint(current, previous)) return { fingerprint: previous, ...location };
		const [dev, ino, size, ctime, mtime, birth] = previous?.split(':') || [];
		// An inode can be reused. A zero birth time cannot identify the original file after a change.
		if (stat.isFile() && stat.birthtimeNs > 0n && dev === String(stat.dev) && ino === String(stat.ino)) {
			const sameBirth = birth === undefined ? stat.birthtimeNs <= BigInt(ctime) : String(stat.birthtimeNs) === birth;
			const unchangedContentTime = mtime === undefined ? stat.mtimeNs <= BigInt(ctime) : String(stat.mtimeNs) === mtime;
			const sameSizeAndMtime = stat.size === BigInt(size) && unchangedContentTime;
			if (sameBirth && (stat.size > BigInt(size) || sameSizeAndMtime)) {
				if (request.contentHash && !proof) {
					throw Object.assign(new Error('保留時の録画内容を確認できません。'), {
						status: 409, contentRequest: request, currentFingerprint: current
					});
				}
				if (!request.contentHash && stat.size > BigInt(size) && !proof) {
					throw Object.assign(new Error('追記した録画の内容を確認できません。'), {
						status: 409, writerRequest: request, currentFingerprint: current
					});
				}
				const verified = proof && proof.token === request.token && proof.fingerprint === current &&
					(request.contentHash ? proof.digest === request.contentHash : proof.writerVerified);
				// An explicit retry can also confirm an unreadable legacy file after chmod.
				if (verified || (manual && !request.contentHash && sameSizeAndMtime)) return { fingerprint: current, ...location };
			}
		}
		throw Object.assign(new Error('録画ファイルが置き換えられました。'), { status: 409 });
	}), io, (location, error) => {
		if (!location) throw error;
		if ((!request.rootIdentity || !expectedParent) && !manual) throw Object.assign(new Error('以前の削除要求の保存先を確認できません。'), { status: 409 });
		return { fingerprint: previous, ...location };
	}, request.rootIdentity, expectedParent);
}

function removeRecordingFile(directory, filename, io = fs, expected, expectedRoot, expectedParent, beforeUnlink) {
	return withParent(directory, filename, false, (target, parent) => {
		// Serialize path removal with other deleters, including the file-only API.
		const remove = () => withIdleRecording(target, io, stat => {
			if (expected !== undefined && !matchesFingerprint(fingerprint(stat), expected)) {
				throw Object.assign(new Error('録画ファイルが変更されています。'), { status: 409 });
			}
			beforeUnlink?.();
			io.unlinkSync(target);
			return true;
		});
		if (!isNfs(parent, io)) {
			lockFile(parent, '-x');
			return remove();
		}
		// Missing files need no directory write. Recheck existing entries under the lock.
		io.lstatSync(target);
		// Keep this inode across deletions so concurrent callers lock the same file.
		const c = fs.constants;
		const fd = io.openSync('/proc/self/fd/' + parent + '/' + nfsDeleteLock,
			c.O_RDWR | c.O_CREAT | c.O_NOFOLLOW | c.O_NONBLOCK, 0o666);
		try {
			const stat = io.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1) throw new Error('録画削除用のロックファイルが不正です。');
			lockFile(fd, '-x');
			return remove();
		} finally { io.closeSync(fd); }
	}, io, (location, error) => {
		if (expectedParent && !location) throw error;
		return false;
	}, expectedRoot, expectedParent);
}

module.exports = { validateFormat, resolveRecordingPath, openRecordingFile, removeRecordingFile, recordingTarget, recordingTargetForRetry, recordingPrefix, savedParentIdentity, fingerprint, sameRecordingExtent };
