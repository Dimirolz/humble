package handlers

import (
	"encoding/json"
	"net/http"

	"github.com/Dimirolz/humble/buffer"
	"github.com/Dimirolz/humble/depot"
	"github.com/Dimirolz/humble/models"
	"github.com/Dimirolz/humble/payloads"
	"github.com/jmoiron/sqlx"
	"github.com/labstack/echo/v4"
	"github.com/oschwald/geoip2-golang"
)

type IngestHandler struct {
	db      *sqlx.DB
	geoDB   *geoip2.Reader
	buffer  *buffer.Buffer
	cacheDB *sqlx.DB
}

func NewIngestHandler(dp *depot.Depot, buffer *buffer.Buffer) *IngestHandler {
	return &IngestHandler{db: dp.DB(), geoDB: dp.Geo(), buffer: buffer, cacheDB: dp.Cache()}
}

func (h *IngestHandler) HandleIngest(c echo.Context) error {
	var bodyPayload payloads.BodyPayload
	err := json.NewDecoder(c.Request().Body).Decode(&bodyPayload)
	if err != nil {
		c.Logger().Error(err)
		return echo.NewHTTPError(http.StatusBadRequest, "Something went wrong parsing body")
	}

	request, err := models.NewRequest(c, bodyPayload)
	if err != nil {
		c.Logger().Error(err)
		return echo.NewHTTPError(http.StatusBadRequest, "Something went wrong creating request")
	}

	session, pageviewEvent, err := models.NewPageview(request, h.cacheDB, h.geoDB)
	if err != nil {
		// TODO: should we even handle this error? What is the best way?
		c.Logger().Error(err)
		return echo.NewHTTPError(http.StatusBadRequest, "Something went wrong creating pageview")
	}

	h.buffer.AddData(pageviewEvent, session)

	// Steps:
	// 1. We ingest data from http.Request to a struct Request. Validate on the way +-
	// 2. We transform the Request to a struct Pageview. Validate on the way +-
	// 2.1. We update or create a session
	// 2.2. We put Session to the buffer
	// 3. We put Pageview to the buffer -
	c.Response().Header().Set("Access-Control-Allow-Origin", "*")
	c.Response().Header().Set("Access-Control-Allow-Methods", "POST")
	c.Response().Header().Set("Access-Control-Allow-Headers", "Content-Type")
	return c.NoContent(http.StatusOK)
}
