package handlers

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/Dimirolz/humble/utils"
	"github.com/golang-jwt/jwt/v5"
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

type CreateUserRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

func (h *AuthHandler) HandleCreateUser(w http.ResponseWriter, r *http.Request) {
	var userData CreateUserRequest
	if err := json.NewDecoder(r.Body).Decode(&userData); err != nil {
		http.Error(w, "error decoding request body", http.StatusNotFound)
		return
	}

	if userData.Email == "" {
		http.Error(w, "Email is required", http.StatusBadRequest)
		return
	}

	if userData.Password == "" {
		http.Error(w, "Password is required", http.StatusBadRequest)
		return
	}

	// Hash the password
	hashedPassword, err := bcrypt.GenerateFromPassword([]byte(userData.Password), bcrypt.DefaultCost)
	if err != nil {
		http.Error(w, "Error hashing password", http.StatusInternalServerError)
		return
	}

	start := time.Now()
	// Insert into SQLite DB
	stmt, err := h.db.PrepareContext(context.Background(), "INSERT INTO users(email, password) VALUES(?, ?)")
	if err != nil {
		http.Error(w, "Error preparing SQL statement", http.StatusInternalServerError)
		return
	}
	defer stmt.Close()

	result, err := stmt.ExecContext(context.Background(), userData.Email, hashedPassword)
	if err != nil {
		http.Error(w, "Error executing SQL statement", http.StatusInternalServerError)
		return
	}

	// Get the ID of the newly created user
	userID, err := result.LastInsertId()
	if err != nil {
		http.Error(w, "Error getting user ID", http.StatusInternalServerError)
		return
	}

	fmt.Println(time.Since(start), "sqlite users insert query")
	utils.PrintMemUsage()

	// Generate tokens
	accessToken, err := generateToken(int(userID), "access")
	if err != nil {
		http.Error(w, "Error generating access token", http.StatusInternalServerError)
		return
	}

	refreshToken, err := generateToken(int(userID), "refresh")
	if err != nil {
		http.Error(w, "Error generating refresh token", http.StatusInternalServerError)
		return
	}

	// Store refresh token in database
	_, err = h.db.Exec("UPDATE users SET refresh_token = ? WHERE id = ?", refreshToken, userID)
	if err != nil {
		http.Error(w, "Error storing refresh token", http.StatusInternalServerError)
		return
	}

	response := TokenResponse{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(response)
}

type LoginRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

type TokenResponse struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
}

func (h *AuthHandler) HandleLogin(w http.ResponseWriter, r *http.Request) {
	var loginData LoginRequest
	if err := json.NewDecoder(r.Body).Decode(&loginData); err != nil {
		http.Error(w, "Error decoding request body", http.StatusBadRequest)
		return
	}

	// Fetch user from database
	var storedPassword string
	var userID int
	err := h.db.QueryRow("SELECT id, password FROM users WHERE email = ?", loginData.Email).Scan(&userID, &storedPassword)
	if err != nil {
		if err == sql.ErrNoRows {
			http.Error(w, "Invalid credentials", http.StatusNotFound)
		} else {
			http.Error(w, "Error querying database", http.StatusInternalServerError)
		}
		return
	}

	// Compare passwords
	if err := bcrypt.CompareHashAndPassword([]byte(storedPassword), []byte(loginData.Password)); err != nil {
		http.Error(w, "Invalid credentials", http.StatusNotFound)
		return
	}

	// Generate tokens
	accessToken, err := generateToken(userID, "access")
	if err != nil {
		http.Error(w, "Error generating access token", http.StatusInternalServerError)
		return
	}

	refreshToken, err := generateToken(userID, "refresh")
	if err != nil {
		http.Error(w, "Error generating refresh token", http.StatusInternalServerError)
		return
	}

	// Store refresh token in database
	_, err = h.db.Exec("UPDATE users SET refresh_token = ? WHERE id = ?", refreshToken, userID)
	if err != nil {
		http.Error(w, "Error storing refresh token", http.StatusInternalServerError)
		return
	}

	response := TokenResponse{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(response)
}

func (h *AuthHandler) HandleRefreshToken(w http.ResponseWriter, r *http.Request) {
	var tokenData struct {
		RefreshToken string `json:"refreshToken"`
	}
	if err := json.NewDecoder(r.Body).Decode(&tokenData); err != nil {
		http.Error(w, "Error decoding request body", http.StatusBadRequest)
		return
	}

	// Validate refresh token
	claims, err := validateToken(tokenData.RefreshToken)
	if err != nil {
		http.Error(w, "Invalid refresh token", http.StatusUnauthorized)
		return
	}

	userID := claims["user_id"].(float64)

	// Check if refresh token exists in database
	var storedRefreshToken string
	err = h.db.QueryRow("SELECT refresh_token FROM users WHERE id = ?", userID).Scan(&storedRefreshToken)
	if err != nil || storedRefreshToken != tokenData.RefreshToken {
		http.Error(w, "Invalid refresh token", http.StatusUnauthorized)
		return
	}

	// Generate new tokens
	newAccessToken, err := generateToken(int(userID), "access")
	if err != nil {
		http.Error(w, "Error generating access token", http.StatusInternalServerError)
		return
	}

	newRefreshToken, err := generateToken(int(userID), "refresh")
	if err != nil {
		http.Error(w, "Error generating refresh token", http.StatusInternalServerError)
		return
	}

	// Update refresh token in database
	_, err = h.db.Exec("UPDATE users SET refresh_token = ? WHERE id = ?", newRefreshToken, userID)
	if err != nil {
		http.Error(w, "Error storing refresh token", http.StatusInternalServerError)
		return
	}

	response := TokenResponse{
		AccessToken:  newAccessToken,
		RefreshToken: newRefreshToken,
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(response)
}

func (h *AuthHandler) HandleLogout(w http.ResponseWriter, r *http.Request) {
	// Extract the user ID from the context (set by AuthMiddleware)
	userID, ok := r.Context().Value("user_id").(float64)
	if !ok {
		http.Error(w, "User ID not found in context", http.StatusInternalServerError)
		return
	}

	// Remove the refresh token from the database
	_, err := h.db.Exec("UPDATE users SET refresh_token = NULL WHERE id = ?", int(userID))
	if err != nil {
		http.Error(w, "Error invalidating refresh token", http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusOK)
	w.Write([]byte("Logged out successfully"))
}

func generateToken(userID int, tokenType string) (string, error) {
	var expirationTime time.Time
	if tokenType == "access" {
		expirationTime = time.Now().Add(15 * time.Minute)
	} else {
		expirationTime = time.Now().Add(7 * 24 * time.Hour)
	}

	claims := jwt.MapClaims{
		"user_id": userID,
		"type":    tokenType,
		"exp":     expirationTime.Unix(),
	}

	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return token.SignedString([]byte(os.Getenv("JWT_SECRET")))
}

func validateToken(tokenString string) (jwt.MapClaims, error) {
	token, err := jwt.Parse(tokenString, func(token *jwt.Token) (interface{}, error) {
		if _, ok := token.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, fmt.Errorf("unexpected signing method: %v", token.Header["alg"])
		}
		return []byte(os.Getenv("JWT_SECRET")), nil
	})

	if err != nil {
		return nil, err
	}

	if claims, ok := token.Claims.(jwt.MapClaims); ok && token.Valid {
		return claims, nil
	}

	return nil, fmt.Errorf("invalid token")
}

type contextKey string

const userIDKey contextKey = "user_id"

func AuthMiddleware(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		tokenString := r.Header.Get("Authorization")
		splitToken := strings.Split(tokenString, " ")
		if len(splitToken) != 2 {
			http.Error(w, "Invalid authorization header", http.StatusUnauthorized)
			return
		}
		tokenString = splitToken[1]
		if tokenString == "" {
			http.Error(w, "Missing authorization header", http.StatusUnauthorized)
			return
		}

		claims, err := validateToken(tokenString)
		if err != nil {
			http.Error(w, "Invalid token", http.StatusUnauthorized)
			return
		}

		if claims["type"] != "access" {
			http.Error(w, "Invalid token type", http.StatusUnauthorized)
			return
		}

		// Add user ID to request context
		ctx := context.WithValue(r.Context(), userIDKey, claims["user_id"])
		next.ServeHTTP(w, r.WithContext(ctx))
	}
}
