package handlers

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"net/http"
	"strings"

	"github.com/Dimirolz/humble/depot"
	"github.com/Dimirolz/humble/payloads"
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

func (h *AuthHandler) HandleCreateUser(c echo.Context) error {
	var userData payloads.CreateUserPayload
	if err := c.Bind(&userData); err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, "error decoding request body")
	}

	if userData.Email == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "Email is required")
	}

	if userData.Password == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "Password is required")
	}

	hashedPassword, err := bcrypt.GenerateFromPassword([]byte(userData.Password), bcrypt.DefaultCost)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error hashing password").SetInternal(err)
	}

	tx, err := h.db.BeginTx(context.Background(), nil)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error starting transaction").SetInternal(err)
	}
	defer tx.Rollback()

	// Insert user
	result, err := tx.ExecContext(context.Background(), "INSERT INTO users(email, password) VALUES(?, ?)", userData.Email, hashedPassword)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE constraint failed: users.email") {
			return echo.NewHTTPError(http.StatusBadRequest, "Email already exists").SetInternal(err)
		}
		return echo.NewHTTPError(http.StatusInternalServerError, "Error creating user").SetInternal(err)
	}

	userID, err := result.LastInsertId()
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error getting user ID").SetInternal(err)
	}

	// Generate and store session
	token, err := generateToken()
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error generating token").SetInternal(err)
	}

	_, err = tx.ExecContext(context.Background(), "INSERT INTO sessions(token, user_id) VALUES(?, ?)", token, userID)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error creating session").SetInternal(err)
	}

	if err := tx.Commit(); err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error committing transaction").SetInternal(err)
	}

	setAuthCookie(c, token)
	return c.NoContent(http.StatusCreated)
}

func (h *AuthHandler) HandleLogin(c echo.Context) error {
	var loginData payloads.LoginPayload
	if err := c.Bind(&loginData); err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, "Error decoding request body").SetInternal(err)
	}

	var storedPassword string
	var userID int
	err := h.db.QueryRow("SELECT id, password FROM users WHERE email = ?", loginData.Email).Scan(&userID, &storedPassword)
	if err != nil {
		if err == sql.ErrNoRows {
			return echo.NewHTTPError(http.StatusUnauthorized, "Invalid credentials")
		}
		return echo.NewHTTPError(http.StatusInternalServerError, "Error querying database").SetInternal(err)
	}

	if err := bcrypt.CompareHashAndPassword([]byte(storedPassword), []byte(loginData.Password)); err != nil {
		return echo.NewHTTPError(http.StatusUnauthorized, "Invalid credentials")
	}

	// Generate and store session
	token, err := generateToken()
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error generating token").SetInternal(err)
	}

	_, err = h.db.ExecContext(context.Background(), "INSERT INTO sessions(token, user_id) VALUES(?, ?)", token, userID)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error creating session").SetInternal(err)
	}

	setAuthCookie(c, token)
	return c.NoContent(http.StatusOK)
}

func (h *AuthHandler) HandleLogout(c echo.Context) error {
	cookie, err := c.Cookie("auth_token")
	if err == nil {
		// Delete session from database
		_, err = h.db.ExecContext(context.Background(), "DELETE FROM sessions WHERE token = ?", cookie.Value)
		if err != nil {
			return echo.NewHTTPError(http.StatusInternalServerError, "Error deleting session").SetInternal(err)
		}
	}

	clearAuthCookie(c)
	return c.NoContent(http.StatusOK)
}

func (h *AuthHandler) HandleLogoutAll(c echo.Context) error {
	cookie, err := c.Cookie("auth_token")
	if err != nil {
		return echo.NewHTTPError(http.StatusUnauthorized, "Missing auth token").SetInternal(err)
	}

	// Get user ID from session
	var userID int
	err = h.db.QueryRow("SELECT user_id FROM sessions WHERE token = ?", cookie.Value).Scan(&userID)
	if err != nil {
		return echo.NewHTTPError(http.StatusUnauthorized, "Invalid session").SetInternal(err)
	}

	// Delete all sessions for the user
	_, err = h.db.ExecContext(context.Background(), "DELETE FROM sessions WHERE user_id = ?", userID)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error deleting sessions").SetInternal(err)
	}

	clearAuthCookie(c)
	return c.NoContent(http.StatusOK)
}

func generateToken() (string, error) {
	b := make([]byte, 32)
	_, err := rand.Read(b)
	if err != nil {
		return "", err
	}
	return base64.URLEncoding.EncodeToString(b), nil
}

func setAuthCookie(c echo.Context, token string) {
	cookie := new(http.Cookie)
	cookie.Name = "auth_token"
	cookie.Value = token
	cookie.Path = "/"
	cookie.HttpOnly = true
	cookie.Secure = true
	cookie.SameSite = http.SameSiteStrictMode
	c.SetCookie(cookie)
}

func clearAuthCookie(c echo.Context) {
	cookie := new(http.Cookie)
	cookie.Name = "auth_token"
	cookie.Value = ""
	cookie.Path = "/"
	cookie.HttpOnly = true
	cookie.Secure = true
	cookie.MaxAge = -1
	c.SetCookie(cookie)
}

const userIDKey string = "user_id"

func AuthMiddleware(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c echo.Context) error {
		cookie, err := c.Cookie("auth_token")
		if err != nil {
			return echo.NewHTTPError(http.StatusUnauthorized, "Missing auth token").SetInternal(err)
		}

		// Get user ID from session
		var userID int
		err = c.Get("db").(*sqlx.DB).QueryRowContext(context.Background(),
			"SELECT user_id FROM sessions WHERE token = ?",
			cookie.Value,
		).Scan(&userID)

		if err != nil {
			if err == sql.ErrNoRows {
				return echo.NewHTTPError(http.StatusUnauthorized, "Invalid session")
			}
			return echo.NewHTTPError(http.StatusInternalServerError, "Error querying session").SetInternal(err)
		}

		c.Set(userIDKey, userID)
		return next(c)
	}
}
