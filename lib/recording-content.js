'use strict';

const { createHash } = require('node:crypto');
const { fingerprint } = require('../common/lib/recording-path');

// Hash only bytes acknowledged by the filesystem, including short writes and
// the successful prefix of a stream that later fails. Never reread the live file.
function trackRecordingWrites(fd, fs) {
	let before;
	try { before = fs.fstatSync(fd, { bigint: true }); }
	catch { /* Recording can continue without a checksum. */ }
	if (!before || before.birthtimeNs <= 0n) return { write: fs.write, writev: fs.writev, segment() {} };
	const hash = createHash('sha256');
	let size = 0;
	function add(buffer, offset, count) {
		hash.update(buffer.subarray(offset, offset + count));
		size += count;
	}
	return {
		write(fd, buffer, offset, length, position, done) {
			fs.write(fd, buffer, offset, length, position, (error, count, result) => {
				if (count) add(buffer, offset, count);
				done(error, count, result);
			});
		},
		writev(fd, buffers, position, done) {
			fs.writev(fd, buffers, position, (error, count, result) => {
				let left = count;
				for (const buffer of buffers) {
					if (!left) break;
					const length = Math.min(left, buffer.length);
					add(buffer, 0, length);
					left -= length;
				}
				done(error, count, result);
			});
		},
		segment() {
			const after = fs.fstatSync(fd, { bigint: true });
			if (after.nlink !== 1n || after.size !== before.size + BigInt(size)) return;
			return { before: fingerprint(before), after: fingerprint(after), size, digest: hash.digest('hex') };
		}
	};
}

module.exports = { trackRecordingWrites };
