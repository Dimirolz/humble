package main

import (
	"encoding/json"
	"fmt"
	"net/http"
)

type Message struct {
	Hello string `json:"hello"`
}

func main() {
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
