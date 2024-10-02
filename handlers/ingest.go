package handlers

import (
	"database/sql"
	"encoding/json"
	"net/http"

	"github.com/Dimirolz/humble/buffer"
	"github.com/Dimirolz/humble/models"
	"github.com/oschwald/geoip2-golang"
)

type IngestHandler struct {
	db      *sql.DB
	geoDB   *geoip2.Reader
	buffer  *buffer.Buffer
	cacheDB *sql.DB
}

func NewIngestHandler(db *sql.DB, geoDB *geoip2.Reader, buffer *buffer.Buffer, cacheDB *sql.DB) *IngestHandler {
	return &IngestHandler{db: db, geoDB: geoDB, buffer: buffer, cacheDB: cacheDB}
}

func (h *IngestHandler) HandleIngest(w http.ResponseWriter, r *http.Request) {
	// @NOTE: we should be carefull and do not read too much data - 8mb? MaxBytesReader?
	// @NOTE: we should wait some limited period of time while reading it - 15s? Context?
	// currently I will continue with this naive approach
	var bodyData map[string]any
	if err := json.NewDecoder(r.Body).Decode(&bodyData); err != nil {
		http.Error(w, "error decoding request body", http.StatusNotFound)
		return
	}

	request, err := models.NewRequest(r, bodyData)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	// TODO: add cacheDB = sqlite with indexes and WAL
	session, pageview, err := models.NewPageview(request, h.cacheDB, h.geoDB)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	h.buffer.AddData(pageview, session)

	// Steps:
	// 1. We ingest data from http.Request to a struct Request. Validate on the way +-
	// 2. We transform the Request to a struct Pageview. Validate on the way +-
	// 2.1. We update or create a session
	// 2.2. We put Session to the buffer
	// 3. We put Pageview to the buffer -
	w.Write([]byte("Hello, world!"))
}
