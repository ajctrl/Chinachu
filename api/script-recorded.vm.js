if (request.method === 'PUT') {
	cleanupHistory().then(({ kept }) => {
		response.head(200);
		response.end(JSON.stringify(kept, null, '  '));
	});
} else {
	response.head(200);
	response.end(JSON.stringify(data.recorded));
}
