dev:
	 @echo "dummy file" > frontend/dist/dummy.txt
	 @CGO_ENABLED=1 LD_LIBRARY_PATH=/home/user/libduck CGO_LDFLAGS="-L/home/user/libduck" go run -tags=duckdb_use_lib *.go

build:
	go build -ldflags="-extldflags=-static" -buildvcs=false