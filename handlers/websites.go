package handlers

import (
	"context"
	"net/http"

	"github.com/Dimirolz/humble/depot"
	"github.com/jmoiron/sqlx"
	"github.com/labstack/echo/v4"
)

type WebsiteHandler struct {
	db *sqlx.DB
}

func NewWebsiteHandler(dp *depot.Depot) *WebsiteHandler {
	return &WebsiteHandler{db: dp.DB()}
}

type CreateWebsitePayload struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

func (h *WebsiteHandler) HandleCreateWebsite(c echo.Context) error {
	var payload CreateWebsitePayload
	if err := c.Bind(&payload); err != nil {
		return echo.NewHTTPError(http.StatusBadRequest, "Invalid request payload")
	}

	if payload.Name == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "Website name is required")
	}

	if payload.URL == "" {
		return echo.NewHTTPError(http.StatusBadRequest, "Website URL is required")
	}

	// Get the user ID from the context (set by AuthMiddleware)
	userID := c.Get("user_id").(int)

	// Start a transaction
	tx, err := h.db.BeginTx(context.Background(), nil)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error starting transaction")
	}
	defer tx.Rollback()

	// Insert the website
	result, err := tx.ExecContext(context.Background(),
		"INSERT INTO websites (name, url, user_id) VALUES (?, ?, ?)",
		payload.Name, payload.URL, userID,
	)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error creating website")
	}

	websiteID, err := result.LastInsertId()
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error getting website ID")
	}

	if err := tx.Commit(); err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error committing transaction")
	}

	return c.JSON(http.StatusCreated, map[string]interface{}{
		"id":   websiteID,
		"name": payload.Name,
		"url":  payload.URL,
	})
}

func (h *WebsiteHandler) HandleGetWebsites(c echo.Context) error {
	userID := c.Get("user_id").(int)

	var websites []struct {
		ID   int64  `json:"id" db:"id"`
		Name string `json:"name" db:"name"`
		URL  string `json:"url" db:"url"`
	}

	err := h.db.SelectContext(context.Background(), &websites,
		"SELECT id, name, url FROM websites WHERE user_id = ?",
		userID,
	)
	if err != nil {
		return echo.NewHTTPError(http.StatusInternalServerError, "Error fetching websites")
	}

	return c.JSON(http.StatusOK, websites)
}
