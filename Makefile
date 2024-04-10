dev:
	 @CGO_ENABLED=1 LD_LIBRARY_PATH=/home/user/libduck CGO_LDFLAGS="-L/home/user/libduck" go run -tags=duckdb_use_lib main.go

share:
	ssh -R 80:localhost:8080 localhost.run
