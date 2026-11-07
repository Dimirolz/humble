//go:build duck18

package main

import duck "github.com/marcboeker/go-duckdb"

const driverName = "marcboeker/go-duckdb v1.8.3 (humble's pin)"

var (
	newConnector = duck.NewConnector
	newAppender  = duck.NewAppenderFromConn
)

type uuidT = duck.UUID
