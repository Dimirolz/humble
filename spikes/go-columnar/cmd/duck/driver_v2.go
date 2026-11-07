//go:build !duck18

package main

import duck "github.com/duckdb/duckdb-go/v2"

const driverName = "duckdb-go/v2"

var (
	newConnector = duck.NewConnector
	newAppender  = duck.NewAppenderFromConn
)

type uuidT = duck.UUID
