package handlers

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/Dimirolz/humble/utils"
	"golang.org/x/crypto/bcrypt"
)

type AuthHandler struct {
	db *sql.DB
}

func NewAuthHandler(db *sql.DB) *AuthHandler {
	return &AuthHandler{db: db}
}

func (h *AuthHandler) HandleUsers(w http.ResponseWriter, r *http.Request) {
	users := []string{}
	start := time.Now()
	rows, err := h.db.Query("SELECT username FROM users")
	fmt.Println(time.Since(start), "sqlite users select query")
	if err != nil {
		http.Error(w, "Error querying database", http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	for rows.Next() {
		var username string
		if err := rows.Scan(&username); err != nil {
			http.Error(w, "Error reading usernames", http.StatusInternalServerError)
			return
		}
		users = append(users, username)
	}

	if err := rows.Err(); err != nil {
		http.Error(w, "Error iterating over rows", http.StatusInternalServerError)
		return
	}

	response, err := json.Marshal(users)
	if err != nil {
		http.Error(w, "Error marshaling usernames", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Write(response)
}

func (h *AuthHandler) HandleCreateUser(w http.ResponseWriter, r *http.Request) {
	var userData map[string]any
	if err := json.NewDecoder(r.Body).Decode(&userData); err != nil {
		http.Error(w, "error decoding request body", http.StatusNotFound)
		return
	}
	username, ok := userData["username"].(string)
	if !ok || username == "" {
		http.Error(w, "Username is required", http.StatusBadRequest)
		return
	}

	email, ok := userData["email"].(string)
	if !ok || email == "" {
		http.Error(w, "Email is required", http.StatusBadRequest)
		return
	}

	password, ok := userData["password"].(string)
	if !ok || password == "" {
		http.Error(w, "Password is required", http.StatusBadRequest)
		return
	}

	// Hash the password
	hashedPassword, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		http.Error(w, "Error hashing password", http.StatusInternalServerError)
		return
	}

	start := time.Now()
	// Insert into SQLite DB
	stmt, err := h.db.PrepareContext(context.Background(), "INSERT INTO users(username, email, password) VALUES(?, ?, ?)")
	if err != nil {
		http.Error(w, "Error preparing SQL statement", http.StatusInternalServerError)
		return
	}
	defer stmt.Close()

	_, err = stmt.ExecContext(context.Background(), username, email, hashedPassword)
	if err != nil {
		http.Error(w, "Error executing SQL statement", http.StatusInternalServerError)
		return
	}

	fmt.Println(time.Since(start), "sqlite users insert query")
	utils.PrintMemUsage()

	w.WriteHeader(http.StatusCreated)
	w.Write([]byte("User created successfully"))
}
