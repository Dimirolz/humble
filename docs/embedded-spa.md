# Embedded React SPA in Go Binary

This document describes the technical implementation of embedding our React
Single Page Application (SPA) into the Go binary, creating a single deployable
artifact.

## Overview

The solution combines the compiled React frontend with the Go backend into a
single binary, eliminating the need for separate deployment of static files.
This is achieved using Go's `embed` package, which was introduced in Go 1.16.

## Implementation Details

### 1. Frontend Build

- Location: `/frontend/dist`
- Structure:
  ```
  frontend/dist/
  ├── index.html
  ├── static/
  ├── icons/
  └── fonts/
  ```

### 2. Embedding Files

We use Go's embed directive to include the frontend build in the binary:

```go
//go:embed frontend/dist
var embeddedFiles embed.FS
```

### 3. File System Setup

The embedded files are accessed through a virtual file system:

```go
fsys, err := fs.Sub(embeddedFiles, "frontend/dist")
if err != nil {
    e.Logger.Fatal(err)
}
```

### 4. Route Configuration

The server is configured to handle both API routes and serve static files:

#### API Routes

- All API endpoints are prefixed with `/api`
- Authentication routes: `/api/users`, `/api/login`, `/api/logout`
- Dashboard routes: Various endpoints for analytics data
- Protected routes use `AuthMiddleware`

#### Static File Serving

```go
staticHandler := echo.WrapHandler(http.FileServer(http.FS(fsys)))
e.GET("/static/*", staticHandler)
e.GET("/icons/*", staticHandler)
e.GET("/fonts/*", staticHandler)
```

#### SPA Route Handling

To support client-side routing, all non-API routes serve the index.html:

```go
e.GET("/*", func(c echo.Context) error {
    index, err := fsys.Open("index.html")
    if err != nil {
        return err
    }
    defer index.Close()
    return c.Stream(http.StatusOK, "text/html", index)
})
```

## Build Process

1. Build the React application:

   ```bash
   cd frontend
   npm run build
   ```

   This creates the optimized build in `frontend/dist`

2. Build the Go binary:
   ```bash
   go build -o humble
   ```
   This creates a single binary containing both backend and frontend

## Technical Flow

1. When the binary starts:

   - The embedded frontend files are loaded into memory
   - Echo server is initialized with middleware (CORS, timeout, etc.)
   - API routes are registered
   - Static file handlers are set up

2. Request handling:

   - API requests (`/api/*`): Processed by respective Go handlers
   - Static files (`/static/*`, `/icons/*`, `/fonts/*`): Served directly from
     embedded filesystem
   - All other routes: Serve `index.html` to support client-side routing

3. Client-side routing:
   - React Router handles client-side navigation
   - All non-API routes return index.html
   - React app bootstraps and handles routing on the client side

## Benefits

1. **Simplified Deployment**: Single binary contains everything needed to run
   the application
2. **Version Consistency**: Frontend and backend versions are always in sync
3. **Reduced Complexity**: No need for separate static file serving
   configuration
4. **Better Resource Management**: Static files are embedded at build time

## Considerations

1. **Binary Size**: The binary will be larger due to included frontend assets
2. **Build Process**: Frontend must be built before creating the Go binary
3. **Cache Control**: Static file caching needs to be handled appropriately
4. **Development Workflow**: Local development might still benefit from separate
   frontend server
