(function () {
	if (request.method === 'DELETE') {
		return deleteRecording(request.param.id).then(() => {
			response.head(200);
			response.end('{}');
		});
	}
	const history = data.recorded;
	const index = history.findLastIndex(program => program.id === request.param.id);
	if (index < 0) return response.error(404);
	const program = history[index];
	program.isRemoved = !fs.existsSync(program.recorded);
	reportHistoryFlag(index, program.isRemoved);
	response.head(200);
	response.end(JSON.stringify(program, null, '  '));
})();
