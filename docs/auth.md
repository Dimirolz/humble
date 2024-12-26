# Authentication System Documentation

## Overview

The authentication system implements a secure, cookie-based session management
with server-side session storage. It uses HTTP-only cookies for session tokens
and SQLite for persistent session storage.

## Technical Components

### 1. Database Schema

```sql
-- Users table
CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL
);

-- Sessions table
CREATE TABLE sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
```

### 2. Session Token Generation

- Uses cryptographically secure random tokens
- 32 bytes (256 bits) of entropy
- Base64URL encoded for safe transport

```go
func generateToken() (string, error) {
    b := make([]byte, 32)
    _, err := rand.Read(b)
    if err != nil {
        return "", err
    }
    return base64.URLEncoding.EncodeToString(b), nil
}
```

### 3. Cookie Configuration

- HTTP-only (not accessible via JavaScript)
- Secure flag enabled
- Strict same-site policy
- Path set to root ('/')

```go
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
```

### 4. CORS Configuration

```go
middleware.CORSWithConfig(middleware.CORSConfig{
    AllowOrigins:     []string{"http://localhost:3000"},
    AllowCredentials: true,
    AllowHeaders:     []string{echo.HeaderOrigin, echo.HeaderContentType, echo.HeaderAccept},
})
```

## Authentication Flow

### 1. User Registration

1. Client submits email and password
2. Server validates input
3. Password is hashed using bcrypt
4. Transaction begins
5. User is created in database
6. New session token is generated
7. Session is stored in database
8. Transaction commits
9. Session token is set in HTTP-only cookie
10. 201 Created response is sent

### 2. User Login

1. Client submits email and password
2. Server validates credentials
3. Password is verified using bcrypt
4. New session token is generated
5. Session is stored in database
6. Session token is set in HTTP-only cookie
7. 200 OK response is sent

### 3. Authentication Middleware

1. Extracts session token from cookie
2. Queries database for valid session
3. If session exists:
   - Sets user ID in request context
   - Allows request to proceed
4. If no session:
   - Returns 401 Unauthorized
   - Client redirects to login page

### 4. Logout

1. Client calls logout endpoint
2. Server deletes session from database
3. Server clears auth cookie
4. 200 OK response is sent

### 5. Logout All Devices

1. Client calls logout-all endpoint
2. Server gets user ID from current session
3. Server deletes all sessions for that user
4. Server clears auth cookie
5. 200 OK response is sent

## Frontend Implementation

### API Client Configuration

```typescript
export const kyInstance = ky.create({
  prefixUrl: import.meta.env.DEV ? "http://localhost:8080" : "/",
  credentials: "include", // Important for cookie handling
  hooks: {
    afterResponse: [
      async (_request, _options, response) => {
        if (response.status === 401) {
          window.location.href = "/login";
        }
        return response;
      },
    ],
  },
});
```

### Authentication State Management

- No client-side token storage
- Session state is managed entirely by cookies
- 401 responses trigger automatic redirect to login

## Security Features

1. **Password Security**

   - Passwords hashed using bcrypt
   - Never stored or transmitted in plain text

2. **Session Security**

   - Cryptographically secure random tokens
   - Server-side session validation
   - HTTP-only cookies prevent XSS attacks
   - Secure flag ensures HTTPS-only transmission
   - Same-site strict prevents CSRF attacks

3. **Database Security**

   - Foreign key constraints
   - Cascade deletion of sessions
   - Unique email constraint
   - Parameterized queries prevent SQL injection

4. **Transport Security**
   - CORS configured for specific origin
   - Credentials required for cross-origin requests
   - HTTPS required in production

## API Endpoints

### POST /api/users

- Creates new user account
- Requires email and password
- Returns 201 Created

### POST /api/login

- Authenticates user
- Requires email and password
- Returns 200 OK

### POST /api/logout

- Ends current session
- Returns 200 OK

### POST /api/logout/all

- Ends all user sessions
- Returns 200 OK

## Error Handling

- Invalid credentials: 401 Unauthorized
- Missing auth token: 401 Unauthorized
- Invalid session: 401 Unauthorized
- Database errors: 500 Internal Server Error
- Input validation: 400 Bad Request
