# Analytics Onboarding Flow

## Overview

The onboarding flow is a multi-step process that guides new users through
setting up their analytics account. It consists of four main steps:

1. Account Creation
2. Website Registration
3. Script Installation
4. Installation Verification

## Technical Architecture

### Database Schema

#### Users Table (SQLite)

```sql
CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL
);
```

#### Websites Table (SQLite)

```sql
CREATE TABLE websites (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
```

#### Sessions Table (SQLite)

```sql
CREATE TABLE sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
```

### Backend API Endpoints

#### Authentication

- `POST /api/users` - Create new user account
- `POST /api/login` - User login
- `POST /api/logout` - User logout
- `POST /api/logout/all` - Logout from all sessions

#### Website Management

- `POST /api/websites` - Register a new website
- `GET /api/websites` - List user's websites

### Frontend Implementation

#### Route Structure

```typescript
type OnboardingStep = "account" | "website" | "script" | "verify";
```

#### Components Hierarchy

```
Onboarding/
├── CreateAccountStep/
├── WebsiteStep/
├── ScriptStep/
└── VerifyStep/
```

#### Data Flow

1. **Account Creation**

   ```typescript
   const signupSchema = z
     .object({
       email: z.string().email("Invalid email address"),
       password: z.string().min(6, "Password must be at least 6 characters"),
       confirmPassword: z
         .string()
         .min(6, "Password must be at least 6 characters"),
     })
     .refine((data) => data.password === data.confirmPassword, {
       message: "Passwords don't match",
       path: ["confirmPassword"],
     });
   ```

2. **Website Registration**
   ```typescript
   const websiteSchema = z.object({
     name: z.string().min(1, "Website name is required"),
     url: z.string().url("Please enter a valid URL"),
   });
   ```

### Authentication Flow

1. User submits signup form
2. Backend hashes password and creates user record
3. Session token is generated and stored
4. User is automatically logged in
5. Token is set in HTTP-only cookie

### Website Registration Flow

1. User submits website details
2. Backend validates and stores website info
3. Website is associated with user's account
4. Frontend proceeds to script installation step

### Script Installation

The tracking script is generated with the following structure:

```javascript
<script>
  (function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
  new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
  j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
  '/analytics.js'+dl;f.parentNode.insertBefore(j,f);
  })(window,document,'script','dataLayer','analytics');
</script>
```

### Verification Process

1. Frontend attempts to verify script installation
2. Backend checks for incoming analytics data
3. Success/failure status is returned
4. User can retry or skip verification

## Security Measures

### Authentication

- Passwords are hashed using bcrypt
- Session tokens are cryptographically secure
- HTTP-only cookies prevent XSS attacks
- CORS is properly configured

### API Security

- All sensitive routes require authentication
- Rate limiting is implemented
- Request size limits are enforced
- Input validation on both frontend and backend

## Error Handling

### Frontend

- Form validation with Zod schemas
- Loading states for all async operations
- Clear error messages for users
- Retry mechanisms for failed operations

### Backend

- Structured error responses
- Transaction rollback on failures
- Proper HTTP status codes
- Detailed error logging

## State Management

- React Query for server state
- React Hook Form for form state
- URL-based step tracking
- Local state for UI components

## Dependencies

- Frontend:

  - React
  - React Query
  - React Hook Form
  - Zod
  - Ky (HTTP client)
  - TanStack Router

- Backend:
  - Echo (Go web framework)
  - SQLite
  - sqlx
  - bcrypt

## Future Improvements

1. Add support for multiple websites
2. Implement domain verification
3. Add more detailed website configuration
4. Support for different tracking options
5. Enhanced error recovery mechanisms
