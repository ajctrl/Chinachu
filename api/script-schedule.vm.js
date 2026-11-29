const result = store.transaction(() => {
	const { revision, modified, previous_modified } = store.revision('schedule');
	const tag = '"schedule-' + modified + '-' + revision + '"';
	const etag = 'W/' + tag;
	const lastModified = new Date(modified).toUTCString();
	const ifNoneMatch = request.headers['if-none-match'];
	// A date-only validator cannot distinguish two updates in the same second.
	const current = ifNoneMatch !== undefined
		? ifNoneMatch.trim() === '*' || (ifNoneMatch.match(/(?:W\/)?"[^"]*"/g) || []).some(value => value === tag || value === etag)
		: request.headers['if-modified-since'] === lastModified && new Date(previous_modified).toUTCString() !== lastModified;
	const needsSchedule = !current && (request.method === 'GET' || request.encoding === 'deflate');
	return { etag, lastModified, current, schedule: needsSchedule ? store.read('schedule') : null };
}, false);
response.setHeader('etag', result.etag);
response.setHeader('last-modified', result.lastModified);
if (result.current) {
	response.head(304);
	response.end();
} else if (request.encoding === 'deflate') {
	zlib.deflate(JSON.stringify(result.schedule), function (err, buffer) {
		if (err) return response.error(500);
		response.setHeader('content-encoding', 'deflate');
		response.setHeader('content-length', buffer.length);
		response.head(200);
		response.end(request.method === 'GET' ? buffer : undefined);
	});
} else {
	response.head(200);
	response.end(request.method === 'GET' ? JSON.stringify(result.schedule) : undefined);
}
