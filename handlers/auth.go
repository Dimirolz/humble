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

	"github.com/Dimirolz/humble/depot"
	"github.com/Dimirolz/humble/payloads"
	"github.com/Dimirolz/humble/utils"
	"github.com/golang-jwt/jwt/v5"
	"github.com/jmoiron/sqlx"
	"github.com/labstack/echo/v4"
	"golang.org/x/crypto/bcrypt"
)

type AuthHandler struct {
	db *sqlx.DB
}

func NewAuthHandler(dp *depot.Depot) *AuthHandler {
	return &AuthHandler{db: dp.DB()}
}

func (h *AuthHandler) HandleUsers(c echo.Context) error {
	users := []string{}
	start := time.Now()
	rows, err := h.db.Query("SELECT username FROM users")
	fmt.Println(time.Since(start), "sqlite users select query")
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error querying database")
	}
	defer rows.Close()

	for rows.Next() {
		var username string
		if err := rows.Scan(&username); err != nil {
			return echo.NewHTTPError(http.StatusInternalServerError, "Error reading usernames")
		}
		users = append(users, username)
	}

	if err := rows.Err(); err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error iterating over rows")
	}

	response, err := json.Marshal(users)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error marshaling usernames")
	}

	return c.JSON(http.StatusOK, response)
}

func (h *AuthHandler) HandleCreateUser(c echo.Context) error {
	var userData payloads.CreateUserPayload
	if err := c.Bind(&userData); err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, "error decoding request body")
	}

	// TODO: add proper validation
	if userData.Email == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "Email is required")
	}

	if userData.Password == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "Password is required")
	}

	// Hash the password
	hashedPassword, err := bcrypt.GenerateFromPassword([]byte(userData.Password), bcrypt.DefaultCost)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error hashing password")
	}

	start := time.Now()
	// Insert into SQLite DB
	stmt, err := h.db.PrepareContext(context.Background(), "INSERT INTO users(email, password) VALUES(?, ?)")
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error preparing SQL statement")
	}
	defer stmt.Close()

	result, err := stmt.ExecContext(context.Background(), userData.Email, hashedPassword)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error executing SQL statement")
	}

	// Get the ID of the newly created user
	userID, err := result.LastInsertId()
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error getting user ID")
	}

	fmt.Println(time.Since(start), "sqlite users insert query")
	utils.PrintMemUsage()

	// Generate tokens
	accessToken, err := generateToken(int(userID), "access")
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error generating access token")
	}

	refreshToken, err := generateToken(int(userID), "refresh")
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error generating refresh token")
	}

	// Store refresh token in database
	_, err = h.db.Exec("UPDATE users SET refresh_token = ? WHERE id = ?", refreshToken, userID)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error storing refresh token")
	}

	response := TokenResponse{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
	}

	return c.JSON(http.StatusCreated, response)
}

type TokenResponse struct {
	AccessToken  string `json:"accessToken"`
	RefreshToken string `json:"refreshToken"`
}

func (h *AuthHandler) HandleLogin(c echo.Context) error {
	var loginData payloads.LoginPayload
	if err := c.Bind(&loginData); err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, "Error decoding request body")
	}

	// Fetch user from database
	var storedPassword string
	var userID int
	err := h.db.QueryRow("SELECT id, password FROM users WHERE email = ?", loginData.Email).Scan(&userID, &storedPassword)
	if err != nil {
		if err == sql.ErrNoRows {
			return echo.NewHTTPError(http.StatusNotFound, "Invalid credentials")
		}
		return echo.NewHTTPError(http.StatusInternalServerError, "Error querying database")
	}

	// Compare passwords
	if err := bcrypt.CompareHashAndPassword([]byte(storedPassword), []byte(loginData.Password)); err != nil {
		return echo.NewHTTPError(http.StatusNotFound, "Invalid credentials")
	}

	// Generate tokens
	accessToken, err := generateToken(userID, "access")
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error generating access token")
	}

	refreshToken, err := generateToken(userID, "refresh")
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error generating refresh token")
	}

	// Store refresh token in database
	_, err = h.db.Exec("UPDATE users SET refresh_token = ? WHERE id = ?", refreshToken, userID)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error storing refresh token")
	}

	response := TokenResponse{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *AuthHandler) HandleRefreshToken(c echo.Context) error {
	var tokenData payloads.RefreshTokenPayload
	if err := c.Bind(&tokenData); err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, "Error decoding request body")
	}

	// Validate refresh token
	claims, err := validateToken(tokenData.RefreshToken)
	if err != nil {
		return echo.NewHTTPError(http.StatusUnauthorized, "Invalid refresh token")
	}

	userID := claims["user_id"].(float64)

	// Check if refresh token exists in database
	var storedRefreshToken string
	err = h.db.QueryRow("SELECT refresh_token FROM users WHERE id = ?", userID).Scan(&storedRefreshToken)
	if err != nil || storedRefreshToken != tokenData.RefreshToken {
		return echo.NewHTTPError(http.StatusUnauthorized, "Invalid refresh token")
	}

	// Generate new tokens
	newAccessToken, err := generateToken(int(userID), "access")
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error generating access token")
	}

	newRefreshToken, err := generateToken(int(userID), "refresh")
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error generating refresh token")
	}

	// Update refresh token in database
	_, err = h.db.Exec("UPDATE users SET refresh_token = ? WHERE id = ?", newRefreshToken, userID)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error storing refresh token")
	}

	response := TokenResponse{
		AccessToken:  newAccessToken,
		RefreshToken: newRefreshToken,
	}

	return c.JSON(http.StatusOK, response)
}

func (h *AuthHandler) HandleLogout(c echo.Context) error {
	// Extract the user ID from the context (set by AuthMiddleware)
	userID, ok := c.Get(userIDKey).(float64)
	if !ok {
		return echo.NewHTTPError(http.StatusInternalServerError, "User ID not found in context")
	}

	// Remove the refresh token from the database
	_, err := h.db.Exec("UPDATE users SET refresh_token = NULL WHERE id = ?", int(userID))
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error invalidating refresh token")
	}

	return c.String(http.StatusOK, "Logged out successfully")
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

const userIDKey string = "user_id"

func AuthMiddleware(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c echo.Context) error {
		tokenString := c.Request().Header.Get("Authorization")
		splitToken := strings.Split(tokenString, " ")
		if len(splitToken) != 2 {
			return echo.NewHTTPError(http.StatusUnauthorized, "Invalid authorization header")
		}
		tokenString = splitToken[1]
		if tokenString == "" {
			return echo.NewHTTPError(http.StatusUnauthorized, "Missing authorization header")
		}

		claims, err := validateToken(tokenString)
		if err != nil {
			return echo.NewHTTPError(http.StatusUnauthorized, "Invalid token")
		}

		if claims["type"] != "access" {
			return echo.NewHTTPError(http.StatusUnauthorized, "Invalid token type")
		}

		c.Set(userIDKey, claims["user_id"])
		return next(c)
	}
}
