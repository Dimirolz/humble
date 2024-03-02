package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"

	_ "github.com/marcboeker/go-duckdb"
)

type Message struct {
	Hello string `json:"hello"`
}

func main() {
	// @TODO: stop here. Replace with real db. Need research for db structure
	db, err := sql.Open("duckdb", "")
	if err != nil {
		panic(err)
	}
	defer db.Close()

	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/hello", func(w http.ResponseWriter, r *http.Request) {
		msg := Message{Hello: "world"}
		jsonData, err := json.Marshal(msg)

		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(jsonData)
	})

	fmt.Println("Server is running on port 8080")
	http.ListenAndServe(":8080", mux)
}
